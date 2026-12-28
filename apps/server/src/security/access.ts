import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { ModelCapability, ResourceRole, ResourceType } from "@helloovo/shared";
import { db, type Database } from "../db/index.js";
import {
  devices,
  mcpServers,
  members,
  orgGroupMembers,
  orgGroups,
  organizations,
  providerCredentials,
  resourceShares,
  users,
  workspaces,
} from "../db/schema.js";
import {
  isGlobalProviderCredential,
  isSystemFreeCredentialId,
  isSystemFreeModelEnabled,
} from "../models/system-free.js";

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
  ownerName?: string | null;
  orgName?: string | null;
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

  const ownerIdsToFetch = [
    ...new Set(
      rows
        .filter((r) => r.ownerUserId && r.ownerUserId !== userId && !r.orgId)
        .map((r) => r.ownerUserId!),
    ),
  ];
  const orgIdsToFetch = [
    ...new Set(rows.filter((r) => r.orgId).map((r) => r.orgId!)),
  ];
  const [ownerRows, orgRows] = await Promise.all([
    ownerIdsToFetch.length > 0
      ? database
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, ownerIdsToFetch))
      : Promise.resolve([]),
    orgIdsToFetch.length > 0
      ? database
          .select({ id: organizations.id, name: organizations.name })
          .from(organizations)
          .where(inArray(organizations.id, orgIdsToFetch))
      : Promise.resolve([]),
  ]);
  const ownerNames = new Map(ownerRows.map((u) => [u.id, u.name]));
  const orgNames = new Map(orgRows.map((o) => [o.id, o.name]));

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
      ownerName: row.ownerUserId ? (ownerNames.get(row.ownerUserId) ?? null) : null,
      orgName: row.orgId ? (orgNames.get(row.orgId) ?? null) : null,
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
 * Ownership/membership/share check for a model credential row.
 * Org-scoped credentials (`orgId != null`) always require active membership;
 * personal credentials also accept explicit `resource_shares` grants.
 * Global credentials (`userId == null && orgId == null`) are readable by all
 * authenticated users (with `system:ovo-free` gated by `isSystemFreeModelEnabled()`).
 */
export interface AccessibleProviderCredentials {
  personal: Array<typeof providerCredentials.$inferSelect>;
  orgs: Array<typeof providerCredentials.$inferSelect>;
  shared: Array<typeof providerCredentials.$inferSelect>;
  global: Array<typeof providerCredentials.$inferSelect>;
  sharedRoleMap: Map<string, ResourceRole>;
  all: Array<typeof providerCredentials.$inferSelect>;
  orgMemberships: Array<{ orgId: string; orgName: string }>;
  orgNameById: Map<string, string>;
  seenIds: Set<string>;
}

/**
 * Single source of truth for loading provider credentials visible to a user
 * across Personal, joined Organizations, optional explicit shares, and Global.
 */
export async function listAccessibleProviderCredentials(
  userId: string,
  options: {
    capability?: ModelCapability;
    includeShared?: boolean;
    includeGlobal?: boolean;
    database?: Database;
  } = {},
): Promise<AccessibleProviderCredentials> {
  const database = options.database ?? db;
  const includeShared = options.includeShared !== false;
  const includeGlobal = options.includeGlobal !== false;
  const capCond = options.capability
    ? [eq(providerCredentials.capability, options.capability)]
    : [];

  const personal = await database
    .select()
    .from(providerCredentials)
    .where(and(eq(providerCredentials.userId, userId), ...capCond))
    .orderBy(desc(providerCredentials.createdAt));

  const orgMemberships = await database
    .select({
      orgId: organizations.id,
      orgName: organizations.name,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.organizationId))
    .where(eq(members.userId, userId));
  const orgNameById = new Map(orgMemberships.map((m) => [m.orgId, m.orgName]));
  const orgIds = orgMemberships.map((m) => m.orgId);

  const orgs =
    orgIds.length > 0
      ? await database
          .select()
          .from(providerCredentials)
          .where(and(inArray(providerCredentials.orgId, orgIds), ...capCond))
          .orderBy(desc(providerCredentials.createdAt))
      : [];

  const seenIds = new Set<string>([
    ...personal.map((r) => r.id),
    ...orgs.map((r) => r.id),
  ]);

  let shared: Array<typeof providerCredentials.$inferSelect> = [];
  let sharedRoleMap = new Map<string, ResourceRole>();
  if (includeShared) {
    sharedRoleMap = await listSharedResourceIds(
      userId,
      "provider_credential",
      database,
    );
    const sharedIds = [...sharedRoleMap.keys()].filter((id) => !seenIds.has(id));
    if (sharedIds.length > 0) {
      shared = await database
        .select()
        .from(providerCredentials)
        .where(and(inArray(providerCredentials.id, sharedIds), ...capCond))
        .orderBy(desc(providerCredentials.createdAt));
      for (const row of shared) seenIds.add(row.id);
    }
  }

  let global: Array<typeof providerCredentials.$inferSelect> = [];
  if (includeGlobal) {
    const rawGlobal = await database
      .select()
      .from(providerCredentials)
      .where(
        and(
          isNull(providerCredentials.userId),
          isNull(providerCredentials.orgId),
          ...capCond,
        ),
      )
      .orderBy(desc(providerCredentials.createdAt));
    global = rawGlobal.filter((row) => {
      if (seenIds.has(row.id)) return false;
      if (isSystemFreeCredentialId(row.id) && !isSystemFreeModelEnabled()) {
        return false;
      }
      return true;
    });
    for (const row of global) seenIds.add(row.id);
  }

  return {
    personal,
    orgs,
    shared,
    global,
    sharedRoleMap,
    all: [...personal, ...orgs, ...shared, ...global],
    orgMemberships,
    orgNameById,
    seenIds,
  };
}

export async function canAccessModelCredential(
  userId: string,
  credential: { id?: string; userId: string | null; orgId: string | null },
  database: Database = db,
): Promise<boolean> {
  if (isGlobalProviderCredential(credential)) {
    if (isSystemFreeCredentialId(credential.id)) {
      return isSystemFreeModelEnabled();
    }
    return true;
  }
  if (credential.orgId) {
    return requireOrgMember(userId, credential.orgId, database);
  }
  if (credential.userId && credential.userId === userId) return true;
  if (credential.id && credential.userId) {
    const role = await resolveResourceRole(
      userId,
      "provider_credential",
      credential.id,
      database,
    );
    return role !== null;
  }
  return false;
}

export async function listSharedResourceIds(
  userId: string,
  resourceType: ResourceType,
  database: Database = db,
): Promise<Map<string, ResourceRole>> {
  const accessCtx = await loadAccessContext(userId, database);
  const targetConditions = [
    and(eq(resourceShares.targetType, "user"), eq(resourceShares.targetId, userId)),
  ];
  if (accessCtx.orgIds.length > 0) {
    targetConditions.push(
      and(eq(resourceShares.targetType, "org"), inArray(resourceShares.targetId, accessCtx.orgIds)),
    );
  }
  if (accessCtx.groupIds.length > 0) {
    targetConditions.push(
      and(eq(resourceShares.targetType, "org_group"), inArray(resourceShares.targetId, accessCtx.groupIds)),
    );
  }
  const rows = await database
    .select({ resourceId: resourceShares.resourceId, role: resourceShares.role })
    .from(resourceShares)
    .where(and(eq(resourceShares.resourceType, resourceType), or(...targetConditions)));
  const roles = new Map<string, ResourceRole>();
  for (const row of rows) {
    const picked = pickHighestRole([roles.get(row.resourceId), row.role]);
    if (picked) roles.set(row.resourceId, picked);
  }
  return roles;
}

export interface ShareEntryInput {
  targetType: "user" | "org" | "org_group";
  targetId: string;
  role?: ResourceRole;
}

export async function canManageResourceShares(
  userId: string,
  resourceType: ResourceType,
  resourceId: string,
  database: Database = db,
): Promise<{ ok: true; ownerUserId: string | null; orgId: string | null } | { ok: false; status: 403 | 404; message: string }> {
  const ownership = await findResourceOwnership(database, resourceType, resourceId);
  if (!ownership) return { ok: false, status: 404, message: `${resourceType} not found` };
  if (ownership.ownerUserId && ownership.ownerUserId === userId) {
    return { ok: true, ownerUserId: ownership.ownerUserId, orgId: ownership.orgId };
  }
  if (ownership.orgId && (await requireOrgAdminRole(userId, ownership.orgId, database))) {
    return { ok: true, ownerUserId: ownership.ownerUserId, orgId: ownership.orgId };
  }
  return { ok: false, status: 403, message: "Only the resource owner or org admin may manage sharing" };
}

export async function validateResourceShareTargets(
  userId: string,
  shares: ShareEntryInput[],
  database: Database = db,
): Promise<{ ok: true; deduped: ShareEntryInput[] } | { ok: false; message: string }> {
  const deduped = [
    ...new Map(shares.map((share) => [`${share.targetType}:${share.targetId}`, share])).values(),
  ];
  let callerOrgIds: Set<string> | null = null;
  for (const share of deduped) {
    if (share.targetType === "org") {
      const [org] = await database
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, share.targetId))
        .limit(1);
      if (!org || !(await requireOrgMember(userId, share.targetId, database))) {
        return { ok: false, message: `Invalid or inaccessible organization share target: ${share.targetId}` };
      }
    } else if (share.targetType === "org_group") {
      const [group] = await database
        .select({ id: orgGroups.id, orgId: orgGroups.orgId })
        .from(orgGroups)
        .where(eq(orgGroups.id, share.targetId))
        .limit(1);
      if (!group || !(await requireOrgMember(userId, group.orgId, database))) {
        return { ok: false, message: `Invalid or inaccessible group share target: ${share.targetId}` };
      }
    } else {
      if (!callerOrgIds) {
        const rows = await database
          .select({ orgId: members.organizationId })
          .from(members)
          .where(eq(members.userId, userId));
        callerOrgIds = new Set(rows.map((r) => r.orgId));
      }
      const [sharedMember] =
        callerOrgIds.size > 0
          ? await database
              .select({ userId: members.userId })
              .from(members)
              .where(
                and(
                  eq(members.userId, share.targetId),
                  inArray(members.organizationId, [...callerOrgIds]),
                ),
              )
              .limit(1)
          : [];
      if (!sharedMember) {
        return { ok: false, message: `Invalid or inaccessible user share target: ${share.targetId}` };
      }
    }
  }
  return { ok: true, deduped };
}

export async function replaceResourceSharesInTx(
  tx: Pick<Database, "delete" | "insert">,
  input: {
    actorUserId: string;
    ownerUserId: string | null;
    resourceType: ResourceType;
    resourceId: string;
    shares: ShareEntryInput[];
    defaultRole?: ResourceRole;
  },
): Promise<void> {
  await tx
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, input.resourceType),
        eq(resourceShares.resourceId, input.resourceId),
      ),
    );
  for (const share of input.shares) {
    await tx.insert(resourceShares).values({
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      ownerUserId: input.ownerUserId,
      targetType: share.targetType,
      targetId: share.targetId,
      role: share.role ?? input.defaultRole ?? "viewer",
      createdByUserId: input.actorUserId,
    });
  }
}

export async function listResourceSharesDetailed(
  resourceType: ResourceType,
  resourceId: string,
  database: Database = db,
) {
  const rows = await database
    .select()
    .from(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, resourceType),
        eq(resourceShares.resourceId, resourceId),
      ),
    );
  const orgIds = rows.filter((r) => r.targetType === "org").map((r) => r.targetId);
  const groupIds = rows.filter((r) => r.targetType === "org_group").map((r) => r.targetId);
  const userIds = rows.filter((r) => r.targetType === "user").map((r) => r.targetId);

  const orgMap = new Map<string, string>();
  if (orgIds.length > 0) {
    const orgRows = await database
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(inArray(organizations.id, orgIds));
    for (const o of orgRows) orgMap.set(o.id, o.name);
  }
  const groupMap = new Map<string, string>();
  if (groupIds.length > 0) {
    const groupRows = await database
      .select({ id: orgGroups.id, name: orgGroups.name })
      .from(orgGroups)
      .where(inArray(orgGroups.id, groupIds));
    for (const g of groupRows) groupMap.set(g.id, g.name);
  }
  const userMap = new Map<string, string>();
  if (userIds.length > 0) {
    const userRows = await database
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(inArray(users.id, userIds));
    for (const u of userRows) userMap.set(u.id, u.name?.trim() || u.email);
  }

  return rows.map((row) => ({
    id: row.id,
    targetType: row.targetType,
    targetId: row.targetId,
    role: row.role,
    targetLabel:
      row.targetType === "org"
        ? (orgMap.get(row.targetId) ?? row.targetId)
        : row.targetType === "org_group"
          ? (groupMap.get(row.targetId) ?? row.targetId)
          : (userMap.get(row.targetId) ?? row.targetId),
    createdAt: row.createdAt,
  }));
}
