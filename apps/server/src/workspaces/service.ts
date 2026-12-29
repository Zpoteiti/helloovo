import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { members, resourceShares, workspaces, type Workspace } from "../db/schema.js";
import {
  AccessDeniedError,
  ResourceNotFoundError,
  assertResourceAccess,
  listAccessibleWorkspacesForUser,
  type AccessibleWorkspaceInfo,
} from "../security/access.js";
import { workspaceStorage, type WorkspaceStorage } from "../storage/index.js";
import { resolveSandboxMountPlans } from "../agent/sandbox-sync.js";
import { deleteWorkspaceArchiveCache } from "../agent/workspace-archive-cache.js";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { getOrCreateDefaultWorkspace, isDefaultWorkspace } from "./default.js";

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
    mountPath: plans.get(ws.id) ?? null,
    shareable: !ws.isDefault,
    readOnly: !ws.writable,
  }));
}

/** Create a personal or org workspace (caller must belong to `orgId` if provided). */
export async function createWorkspace(
  userId: string,
  input: { name: string; orgId?: string },
): Promise<Workspace> {
  if (input.orgId) {
    const [member] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, input.orgId)))
      .limit(1);
    if (!member) {
      throw new AccessDeniedError("Not a member of that organization");
    }
  }
  const id = crypto.randomUUID();
  const [created] = await db
    .insert(workspaces)
    .values({
      id,
      ownerUserId: input.orgId ? null : userId,
      orgId: input.orgId ?? null,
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
): Promise<{ deleted: number; failed: number }> {
  const attempted = new Set<string>();
  let deleted = 0;
  let failed = 0;
  for (;;) {
    const objects = await storage.list(prefix, { limit: 1000 });
    const batch = objects.filter((obj) => !attempted.has(obj.key));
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
  await purgeStoragePrefix(workspace.storagePrefix, workspaceStorage);
  await deleteWorkspaceArchiveCache(workspace.storagePrefix, workspaceStorage).catch(
    () => undefined,
  );
  await db
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, "workspace"),
        eq(resourceShares.resourceId, workspaceId),
      ),
    );
  await db.delete(workspaces).where(eq(workspaces.id, workspaceId));
  await evictSandboxesForWorkspace(workspaceId);
  return { deletedId: workspaceId };
}
