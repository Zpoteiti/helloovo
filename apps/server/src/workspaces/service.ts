import { and, eq, inArray } from "drizzle-orm";
import type { ResourceRole, ResourceType, ShareTargetType } from "@helloovo/shared";
import { db } from "../db/index.js";
import { resourceShares, sharedFolders, workspaces, type Workspace } from "../db/schema.js";
import {
  AccessDeniedError,
  ResourceNotFoundError,
  assertResourceAccess,
  canManageResourceShares,
  listAccessibleWorkspacesForUser,
  listResourceSharesDetailed,
  replaceResourceSharesInTx,
  serviceFail,
  validateResourceShareTargets,
  type AccessibleWorkspaceInfo,
  type ServiceFailure,
} from "../security/access.js";
import { workspaceStorage, type WorkspaceStorage } from "../storage/index.js";
import { withWorkspaceMutation } from "../storage/quota.js";
import { resolveSandboxMountPlans } from "../agent/sandbox-sync.js";
import { deleteWorkspaceArchiveCache } from "../agent/workspace-archive-cache.js";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { getOrCreateDefaultWorkspace, isDefaultWorkspace } from "./default.js";
import { changeFolderGrants } from "./folder-grants.js";

const PURGE_DELETE_CONCURRENCY = 16;

export interface EnrichedWorkspace extends AccessibleWorkspaceInfo {
  mountPath: string | null;
  shareable: boolean;
  readOnly: boolean;
}

/**
 * List all accessible workspaces enriched with sandbox mount path and UI flags.
 * Reuses `listAccessibleWorkspacesForUser` so API routes and self-tools share one query.
 */
export async function listEnrichedWorkspaces(userId: string): Promise<EnrichedWorkspace[]> {
  await getOrCreateDefaultWorkspace(userId);
  const accessible = await listAccessibleWorkspacesForUser(userId);
  const plans = new Map(
    resolveSandboxMountPlans(accessible).map((plan) => [plan.workspaceId, plan.mountPath]),
  );
  return accessible.map((ws) => ({
    ...ws,
    // Shared recipients do not need the names of the source's private ancestors.
    storagePrefix: ws.folder ? "folders/" + ws.id : ws.storagePrefix,
    mountPath: plans.get(ws.id) ?? null,
    shareable: !ws.isDefault && !ws.folder,
    readOnly: !ws.writable,
  }));
}

/** Create a personal workspace owned by `userId` (share with orgs/groups/users via `resource_shares`). */
export async function createWorkspace(
  userId: string,
  input: { name: string },
): Promise<Workspace> {
  const id = crypto.randomUUID();
  const [created] = await db
    .insert(workspaces)
    .values({
      id,
      ownerUserId: userId,
      name: input.name,
      storagePrefix: `workspaces/${id}`,
    })
    .returning();
  return created!;
}

/**
 * Best-effort delete of all objects under `prefix` using bounded concurrency
 * and an attempted-key set so persistent delete errors cannot loop forever.
 */
export async function purgeStoragePrefix(
  prefix: string,
  storage: WorkspaceStorage = workspaceStorage,
  deleteLast?: string,
  deleteLastEtag?: string,
): Promise<{ deleted: number; failed: number }> {
  const attempted = new Set<string>();
  // Leave a package's entry point discoverable if deleting a page fails.
  let deferred = false;
  let deleted = 0;
  let failed = 0;
  for (;;) {
    const objects = await storage.list(prefix, { limit: 1000 });
    const batch = objects.filter((obj) => {
      if (obj.key !== deleteLast) return !attempted.has(obj.key);
      deferred = true;
      return false;
    });
    if (batch.length === 0) break;
    for (const obj of batch) attempted.add(obj.key);
    for (let i = 0; i < batch.length; i += PURGE_DELETE_CONCURRENCY) {
      const results = await Promise.allSettled(
        batch.slice(i, i + PURGE_DELETE_CONCURRENCY).map((obj) => storage.delete(obj.key)),
      );
      for (const r of results) {
        if (r.status === "fulfilled") deleted += 1;
        else failed += 1;
      }
    }
    if (objects.length < 1000) break;
  }
  if (deleteLast && deferred && !failed) {
    if (deleteLastEtag) await storage.delete(deleteLast, deleteLastEtag);
    else await storage.delete(deleteLast);
    deleted++;
  }
  if (failed > 0) {
    console.warn(`[workspaces] failed to delete ${failed} object(s) under ${prefix}`);
  }
  return { deleted, failed };
}

/** Permanently delete a non-default workspace (requires admin role). */
export async function deleteWorkspace(
  userId: string,
  workspaceId: string,
): Promise<{ deletedId: string }> {
  await assertResourceAccess(userId, "workspace", workspaceId, "admin");
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  if (!workspace) {
    throw new ResourceNotFoundError("Workspace not found");
  }
  if (isDefaultWorkspace(workspace)) {
    throw new AccessDeniedError("The Default workspace cannot be deleted");
  }
  const folders = await withWorkspaceMutation(workspace.ownerUserId, async () => {
    await assertResourceAccess(userId, "workspace", workspaceId, "admin");
    const [live] = await db.select().from(workspaces).where(eq(workspaces.id, workspaceId)).limit(1);
    if (!live || live.ownerUserId !== workspace.ownerUserId) throw new AccessDeniedError("Workspace ownership changed.");
    const children = await db.select().from(sharedFolders).where(eq(sharedFolders.workspaceId, workspaceId));
    const { failed } = await purgeStoragePrefix(workspace.storagePrefix, workspaceStorage);
    if (failed) throw new Error("Some workspace objects could not be deleted. Retry deletion.");
    await db.transaction(async (tx) => {
      if (children.length) await tx.delete(resourceShares).where(and(eq(resourceShares.resourceType, "folder"),
        inArray(resourceShares.resourceId, children.map((r) => r.id))));
      await tx.delete(resourceShares).where(and(eq(resourceShares.resourceType, "workspace"), eq(resourceShares.resourceId, workspaceId)));
      await tx.delete(workspaces).where(eq(workspaces.id, workspaceId));
    });
    return children;
  });
  await Promise.all([workspaceId, ...folders.map((r) => r.id)].map((id) => evictSandboxesForWorkspace(id)));
  await Promise.all(folders.map((r) => deleteWorkspaceArchiveCache(workspace.storagePrefix + "/" + r.path, workspaceStorage)));
  await deleteWorkspaceArchiveCache(workspace.storagePrefix, workspaceStorage);
  return { deletedId: workspaceId };
}

/** Replace shares for a workspace, device, or MCP server, evicting workspace sandboxes when applicable. */
export async function applyResourceShares(input: {
  actorUserId: string;
  resourceType: ResourceType;
  resourceId: string;
  shares: ReadonlyArray<{ targetType: ShareTargetType; targetId: string; role?: ResourceRole }>;
  onlyTarget?: { targetType: ShareTargetType; targetId: string };
  requireWorkspaceRow?: boolean;
  onlyIfUnshared?: boolean;
}): Promise<{ ok: true; shares: Awaited<ReturnType<typeof listResourceSharesDetailed>> } | ServiceFailure> {
  const allowed = await canManageResourceShares(input.actorUserId, input.resourceType, input.resourceId);
  if (!allowed.ok) return serviceFail(allowed.status, allowed.message);
  const { onlyTarget } = input;
  if (onlyTarget && input.shares.some((s) => s.targetId !== onlyTarget.targetId || s.targetType !== onlyTarget.targetType)) {
    return serviceFail(400, "A point edit can only change one sharing target.");
  }
  if (input.resourceType === "folder") {
    if (input.shares.some((s) => s.role && !["viewer", "editor"].includes(s.role))) {
      return serviceFail(400, "Folders allow viewer or editor access only.");
    }
    const ownerUserId = input.actorUserId;
    return changeFolderGrants({ folderId: input.resourceId, ownerUserId }, async (tx) => {
      const live = await canManageResourceShares(ownerUserId, "folder", input.resourceId, tx);
      if (!live.ok) return serviceFail(live.status, live.message);
      if (input.onlyIfUnshared && (await listResourceSharesDetailed("folder", input.resourceId, tx)).length) {
        return serviceFail(412, "Folder permissions changed. Refresh before saving.");
      }
      const targets = await validateResourceShareTargets(ownerUserId, [...input.shares], tx);
      if (!targets.ok) return serviceFail(403, targets.message);
      await replaceResourceSharesInTx(tx, {
        actorUserId: ownerUserId, ownerUserId, resourceType: "folder", resourceId: input.resourceId, shares: targets.deduped, onlyTarget,
      });
      return { ok: true as const, shares: await listResourceSharesDetailed("folder", input.resourceId, tx) };
    });
  }
  if (input.resourceType === "workspace") {
    const [ws] = await db.select().from(workspaces).where(eq(workspaces.id, input.resourceId)).limit(1);
    if (!ws && input.requireWorkspaceRow) return serviceFail(404, "Workspace not found");
    if (ws && isDefaultWorkspace(ws)) return serviceFail(400, "Default personal workspace cannot be shared");
  }
  const validation = await validateResourceShareTargets(input.actorUserId, [...input.shares]);
  if (!validation.ok) return serviceFail(403, validation.message);
  const defaultRole = input.resourceType === "device" ? "operator" : "viewer";
  const replace = () => db.transaction(async (tx) => {
    const live = await canManageResourceShares(input.actorUserId, input.resourceType, input.resourceId, tx);
    if (!live.ok || live.ownerUserId !== allowed.ownerUserId) throw new AccessDeniedError("Ownership changed.");
    await replaceResourceSharesInTx(tx, {
      actorUserId: input.actorUserId,
      ownerUserId: allowed.ownerUserId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      shares: validation.deduped,
      defaultRole,
      onlyTarget,
    });
  });
  if (input.resourceType === "workspace" && allowed.ownerUserId) await withWorkspaceMutation(allowed.ownerUserId, replace);
  else await replace();
  if (input.resourceType === "workspace") {
    await evictSandboxesForWorkspace(input.resourceId, {
      excludeUserIds: allowed.ownerUserId ? new Set([allowed.ownerUserId]) : undefined,
    });
  }
  return { ok: true, shares: await listResourceSharesDetailed(input.resourceType, input.resourceId) };
}
