import { and, eq, inArray, or } from "drizzle-orm";
import type { ResourceRole, ResourceType } from "@helloovo/shared";
import { db, type Database } from "../db/index.js";
import {
  devices,
  mcpServers,
  members,
  orgGroupMembers,
  providerCredentials,
  resourceShares,
  workspaces,
} from "../db/schema.js";

export class AccessDeniedError extends Error {
  readonly code = "forbidden";
  readonly status = 403;
  constructor(message = "Access denied") {
    super(message);
    this.name = "AccessDeniedError";
  }
}

export class ResourceNotFoundError extends Error {
  readonly code = "not_found";
  readonly status = 404;
  constructor(message = "Resource not found") {
    super(message);
    this.name = "ResourceNotFoundError";
  }
}

const ROLE_RANK: Record<ResourceRole, number> = {
  viewer: 1,
  editor: 2,
  operator: 3,
  admin: 4,
};

export function roleAtLeast(actual: ResourceRole, required: ResourceRole): boolean {
  return ROLE_RANK[actual] >= ROLE_RANK[required];
}

export function pickHighestRole(
  roles: Array<ResourceRole | null | undefined>,
): ResourceRole | null {
  let best: ResourceRole | null = null;
  for (const role of roles) {
    if (!role) continue;
    if (!best || ROLE_RANK[role] > ROLE_RANK[best]) best = role;
  }
  return best;
}
export interface ResourceAccessContext {
  userId: string;
  orgIds: string[];
  groupIds: string[];
}

export async function loadAccessContext(
  userId: string,
  database: Database = db,
): Promise<ResourceAccessContext> {
  const memberRows = await database
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  const orgIds = memberRows.map((row) => row.orgId);
  const groupRows = await database
    .select({ groupId: orgGroupMembers.groupId })
    .from(orgGroupMembers)
    .where(eq(orgGroupMembers.userId, userId));
  return {
    userId,
    orgIds,
    groupIds: groupRows.map((row) => row.groupId),
  };
}

interface ResourceOwnership {
  ownerUserId: string | null;
  orgId: string | null;
}

async function findResourceOwnership(
  database: Database,
  resourceType: ResourceType,
  resourceId: string,
): Promise<ResourceOwnership | null> {
  switch (resourceType) {
    case "device": {
      const [row] = await database
        .select({ ownerUserId: devices.ownerUserId })
        .from(devices)
        .where(eq(devices.id, resourceId))
        .limit(1);
      return row ? { ownerUserId: row.ownerUserId, orgId: null } : null;
    }
    case "provider_credential": {
      const [row] = await database
        .select({
          userId: providerCredentials.userId,
          orgId: providerCredentials.orgId,
        })
        .from(providerCredentials)
        .where(eq(providerCredentials.id, resourceId))
        .limit(1);
      return row ? { ownerUserId: row.userId, orgId: row.orgId } : null;
    }
    case "workspace": {
      const [row] = await database
        .select({
          ownerUserId: workspaces.ownerUserId,
          orgId: workspaces.orgId,
        })
        .from(workspaces)
        .where(eq(workspaces.id, resourceId))
        .limit(1);
      return row ? { ownerUserId: row.ownerUserId, orgId: row.orgId } : null;
    }
    case "mcp_server": {
      const [row] = await database
        .select({
          ownerUserId: mcpServers.ownerUserId,
          orgId: mcpServers.orgId,
        })
        .from(mcpServers)
        .where(eq(mcpServers.id, resourceId))
        .limit(1);
      return row ? { ownerUserId: row.ownerUserId, orgId: row.orgId } : null;
    }
  }
}

/**
 * Resolve the caller's effective role for a resource across Me + ALL joined
 * organizations (there is no org switcher). Org membership grants access to
 * org-owned resources; shares may target user, whole org, or org group.
 */
export async function resolveResourceRole(
  userId: string,
  resourceType: ResourceType,
  resourceId: string,
  database: Database = db,
  ctx?: ResourceAccessContext,
): Promise<ResourceRole | null> {
  const accessCtx = ctx ?? (await loadAccessContext(userId, database));
  const ownership = await findResourceOwnership(
    database,
    resourceType,
    resourceId,
  );
  if (!ownership) return null;

  const roles: Array<ResourceRole | null> = [];
  if (ownership.ownerUserId === userId) roles.push("admin");
  if (ownership.orgId && accessCtx.orgIds.includes(ownership.orgId)) {
    roles.push("editor");
  }

  const targetConditions = [
    and(
      eq(resourceShares.targetType, "user"),
      eq(resourceShares.targetId, userId),
    ),
  ];
  if (accessCtx.orgIds.length > 0) {
    targetConditions.push(
      and(
        eq(resourceShares.targetType, "org"),
        inArray(resourceShares.targetId, accessCtx.orgIds),
      ),
    );
  }
  if (accessCtx.groupIds.length > 0) {
    targetConditions.push(
      and(
        eq(resourceShares.targetType, "org_group"),
        inArray(resourceShares.targetId, accessCtx.groupIds),
      ),
    );
  }

  const shareRows = await database
    .select({ role: resourceShares.role })
    .from(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, resourceType),
        eq(resourceShares.resourceId, resourceId),
        or(...targetConditions),
      ),
    );
  for (const row of shareRows) roles.push(row.role);

  return pickHighestRole(roles);
}

export async function assertResourceAccess(
  userId: string,
  resourceType: ResourceType,
  resourceId: string,
  requiredRole: ResourceRole = "viewer",
  database: Database = db,
): Promise<ResourceRole> {
  const accessCtx = await loadAccessContext(userId, database);
  const ownership = await findResourceOwnership(
    database,
    resourceType,
    resourceId,
  );
  if (!ownership) throw new ResourceNotFoundError();
  const role = await resolveResourceRole(
    userId,
    resourceType,
    resourceId,
    database,
    accessCtx,
  );
  if (!role) throw new ResourceNotFoundError();
  if (!roleAtLeast(role, requiredRole)) {
    throw new AccessDeniedError(
      `Requires ${requiredRole} access to ${resourceType}`,
    );
  }
  return role;
}

export async function listAccessibleDeviceIds(
  userId: string,
  database: Database = db,
): Promise<Set<string>> {
  const accessCtx = await loadAccessContext(userId, database);
  const owned = await database
    .select({ id: devices.id })
    .from(devices)
    .where(eq(devices.ownerUserId, userId));
  const ids = new Set(owned.map((row) => row.id));

  const targetConditions = [
    and(
      eq(resourceShares.targetType, "user"),
      eq(resourceShares.targetId, userId),
    ),
  ];
  if (accessCtx.orgIds.length > 0) {
    targetConditions.push(
      and(
        eq(resourceShares.targetType, "org"),
        inArray(resourceShares.targetId, accessCtx.orgIds),
      ),
    );
  }
  if (accessCtx.groupIds.length > 0) {
    targetConditions.push(
      and(
        eq(resourceShares.targetType, "org_group"),
        inArray(resourceShares.targetId, accessCtx.groupIds),
      ),
    );
  }

  const shared = await database
    .select({ resourceId: resourceShares.resourceId })
    .from(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, "device"),
        or(...targetConditions),
      ),
    );
  for (const row of shared) ids.add(row.resourceId);
  return ids;
}

export interface AccessibleWorkspaceInfo {
  id: string;
  name: string;
  storagePrefix: string;
  ownerUserId: string | null;
  orgId: string | null;
  role: ResourceRole;
  writable: boolean;
  isDefault: boolean;
}

/**
 * List all workspaces accessible to the user across Personal, ALL joined orgs,
 * and user/org/org_group shares, with their highest effective role and whether
 * the user may write back to storage.
 */
export async function listAccessibleWorkspacesForUser(
  userId: string,
  database: Database = db,
): Promise<AccessibleWorkspaceInfo[]> {
  const accessCtx = await loadAccessContext(userId, database);
  const targetConditions = [
    and(
      eq(resourceShares.targetType, "user"),
      eq(resourceShares.targetId, userId),
    ),
  ];
  if (accessCtx.orgIds.length > 0) {
    targetConditions.push(
      and(
        eq(resourceShares.targetType, "org"),
        inArray(resourceShares.targetId, accessCtx.orgIds),
      ),
    );
  }
  if (accessCtx.groupIds.length > 0) {
    targetConditions.push(
      and(
        eq(resourceShares.targetType, "org_group"),
        inArray(resourceShares.targetId, accessCtx.groupIds),
      ),
    );
  }
  const shareRows = await database
    .select({
      resourceId: resourceShares.resourceId,
      role: resourceShares.role,
    })
    .from(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, "workspace"),
        or(...targetConditions),
      ),
    );
  const sharedRoleMap = new Map<string, ResourceRole[]>();
  for (const row of shareRows) {
    const list = sharedRoleMap.get(row.resourceId) ?? [];
    list.push(row.role);
    sharedRoleMap.set(row.resourceId, list);
  }
  const sharedIds = [...sharedRoleMap.keys()];
  const wsConds = [eq(workspaces.ownerUserId, userId)];
  if (accessCtx.orgIds.length > 0) wsConds.push(inArray(workspaces.orgId, accessCtx.orgIds));
  if (sharedIds.length > 0) wsConds.push(inArray(workspaces.id, sharedIds));
  const rows = await database
    .select()
    .from(workspaces)
    .where(wsConds.length === 1 ? wsConds[0] : or(...wsConds));

  const defaultPrefix = `users/${userId}/workspace`;
  const result: AccessibleWorkspaceInfo[] = [];
  for (const row of rows) {
    const roles: Array<ResourceRole | null> = [...(sharedRoleMap.get(row.id) ?? [])];
    if (row.ownerUserId === userId) roles.push("admin");
    if (row.orgId && accessCtx.orgIds.includes(row.orgId)) roles.push("editor");
    const role = pickHighestRole(roles);
    if (!role) continue;
    const isDefault =
      row.orgId === null &&
      row.ownerUserId === userId &&
      row.storagePrefix === defaultPrefix;
    result.push({
      id: row.id,
      name: row.name,
      storagePrefix: row.storagePrefix,
      ownerUserId: row.ownerUserId,
      orgId: row.orgId,
      role,
      writable: roleAtLeast(role, "editor"),
      isDefault,
    });
  }
  return result.sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });
}

export async function getOrgRole(
  userId: string,
  orgId: string,
  database: Database = db,
): Promise<string | null> {
  const [row] = await database
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
    .limit(1);
  return row?.role ?? null;
}

export async function requireOrgMember(
  userId: string,
  orgId: string,
  database: Database = db,
): Promise<boolean> {
  return Boolean(await getOrgRole(userId, orgId, database));
}

export async function requireOrgAdminRole(
  userId: string,
  orgId: string,
  database: Database = db,
): Promise<boolean> {
  const role = await getOrgRole(userId, orgId, database);
  return role === "owner" || role === "admin";
}

/**
 * Pure ownership/membership check for a model credential row.
 * Org-scoped credentials (`orgId != null`) always require active membership,
 * and credentials missing both `userId` and `orgId` fail closed.
 */
export async function canAccessModelCredential(
  userId: string,
  credential: { userId: string | null; orgId: string | null },
  database: Database = db,
): Promise<boolean> {
  if (credential.orgId) {
    return requireOrgMember(userId, credential.orgId, database);
  }
  return Boolean(credential.userId && credential.userId === userId);
}
