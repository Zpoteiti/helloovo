import { and, eq } from "drizzle-orm";
import type { ResourceRole, ResourceType, ShareTargetType } from "@helloovo/shared";
import { db } from "../db/index.js";
import { resourceShares, workspaces, type Workspace } from "../db/schema.js";
import {
  AccessDeniedError,
  ResourceNotFoundError,
  assertResourceAccess,
  canManageResourceShares,
  listAccessibleWorkspacesForUser,
  listResourceSharesDetailed,
  replaceResourceSharesInTx,
  validateResourceShareTargets,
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

/** Replace shares for a workspace, device, or MCP server, evicting workspace sandboxes when applicable. */
export async function applyResourceShares(input: {
  actorUserId: string;
  resourceType: ResourceType;
  resourceId: string;
  shares: ReadonlyArray<{
    targetType: ShareTargetType;
    targetId: string;
    role?: ResourceRole;
  }>;
  requireWorkspaceRow?: boolean;
}): Promise<
  | {
      ok: true;
      shares: Awaited<ReturnType<typeof listResourceSharesDetailed>>;
    }
  | {
      ok: false;
      status: 400 | 403 | 404;
      code: "validation_error" | "forbidden" | "not_found";
      message: string;
    }
> {
  const allowed = await canManageResourceShares(
    input.actorUserId,
    input.resourceType,
    input.resourceId,
  );
  if (!allowed.ok) {
    return {
      ok: false,
      status: allowed.status,
      code: allowed.status === 404 ? "not_found" : "forbidden",
      message: allowed.message,
    };
  }
  if (input.resourceType === "workspace") {
    const [ws] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, input.resourceId))
      .limit(1);
    if (!ws && input.requireWorkspaceRow) {
      return { ok: false, status: 404, code: "not_found", message: "Workspace not found" };
    }
    if (ws && isDefaultWorkspace(ws)) {
      return {
        ok: false,
        status: 400,
        code: "validation_error",
        message: "Default personal workspace cannot be shared",
      };
    }
  }
  const validation = await validateResourceShareTargets(input.actorUserId, [...input.shares]);
  if (!validation.ok) {
    return { ok: false, status: 403, code: "forbidden", message: validation.message };
  }
  const defaultRole = input.resourceType === "device" ? "operator" : "viewer";
  await db.transaction(async (tx) => {
    await replaceResourceSharesInTx(tx, {
      actorUserId: input.actorUserId,
      ownerUserId: allowed.ownerUserId,
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      shares: validation.deduped,
      defaultRole,
    });
  });
  if (input.resourceType === "workspace") {
    await evictSandboxesForWorkspace(input.resourceId, {
      excludeUserIds: allowed.ownerUserId ? new Set([allowed.ownerUserId]) : undefined,
    });
  }
  const shares = await listResourceSharesDetailed(input.resourceType, input.resourceId);
  return { ok: true, shares };
}
