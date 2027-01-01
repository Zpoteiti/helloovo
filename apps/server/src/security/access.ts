import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { FolderMount, ModelCapability, ResourceRole, ResourceType } from "@helloovo/shared";
import { db, type DbSession as Database } from "../db/index.js";
import {
  devices,
  folderEntries,
  mcpServers,
  members,
  orgGroupMembers,
  orgGroups,
  organizations,
  providerCredentials,
  resourceShares,
  sharedFolders,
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

async function listGroupIds(userId: string, database: Database) {
  const groups = await database
    .select({ id: orgGroupMembers.groupId })
    .from(orgGroupMembers)
    .where(eq(orgGroupMembers.userId, userId));
  return groups.map((row) => row.id);
}

export async function loadAccessContext(
  userId: string,
  database: Database = db,
): Promise<ResourceAccessContext> {
  const memberRows = await database.select({ orgId: members.organizationId })
    .from(members).where(eq(members.userId, userId));
  const groupIds = await listGroupIds(userId, database);
  return {
    userId,
    orgIds: memberRows.map((row) => row.orgId),
    groupIds,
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
        })
        .from(workspaces)
        .where(eq(workspaces.id, resourceId))
        .limit(1);
      return row ? { ownerUserId: row.ownerUserId, orgId: null } : null;
    }
    case "folder": {
      const [row] = await database.select({ ownerUserId: workspaces.ownerUserId })
        .from(sharedFolders).innerJoin(workspaces, eq(sharedFolders.workspaceId, workspaces.id))
        .where(eq(sharedFolders.id, resourceId)).limit(1);
      return row ? { ownerUserId: row.ownerUserId, orgId: null } : null;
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

function shareTargetFilter(userId: string, { orgIds, groupIds }: ResourceAccessContext) {
  return or(
    and(eq(resourceShares.targetType, "user"), eq(resourceShares.targetId, userId)),
    orgIds.length ? and(eq(resourceShares.targetType, "org"), inArray(resourceShares.targetId, orgIds)) : undefined,
    groupIds.length ? and(eq(resourceShares.targetType, "org_group"), inArray(resourceShares.targetId, groupIds)) : undefined,
  );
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
  const ownership = await findResourceOwnership(
    database,
    resourceType,
    resourceId,
  );
  if (!ownership) return null;

  if (ownership.ownerUserId === userId) return "admin";

  const accessCtx = ctx ?? (await loadAccessContext(userId, database));
  const roles: Array<ResourceRole | null> = [];
  if (ownership.orgId && accessCtx.orgIds.includes(ownership.orgId)) {
    roles.push("editor");
  }

  const shareRows = await database
    .select({ role: resourceShares.role })
    .from(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, resourceType),
        eq(resourceShares.resourceId, resourceId),
        shareTargetFilter(userId, accessCtx),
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
  const role = await resolveResourceRole(userId, resourceType, resourceId, database);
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
  const [owned, shared] = await Promise.all([
    database.select({ id: devices.id }).from(devices).where(eq(devices.ownerUserId, userId)),
    listSharedResourceIds(userId, "device", database),
  ]);
  return new Set([...owned.map((row) => row.id), ...shared.keys()]);
}

export interface AccessibleWorkspaceInfo {
  id: string;
  name: string;
  storagePrefix: string;
  ownerUserId: string;
  ownerName?: string | null;
  role: ResourceRole;
  writable: boolean;
  isDefault: boolean;
  folder?: FolderMount;
}

/** Resolve grants, current membership, source identity and epoch in one database snapshot. */
export async function listAccessibleFoldersForUser(
  userId: string, database: Database = db, folderId?: string,
): Promise<AccessibleWorkspaceInfo[]> {
  const orgs = database.select({ id: members.organizationId }).from(members).where(eq(members.userId, userId));
  const groups = database.select({ id: orgGroupMembers.groupId }).from(orgGroupMembers)
    .innerJoin(orgGroups, eq(orgGroups.id, orgGroupMembers.groupId))
    .where(and(eq(orgGroupMembers.userId, userId), inArray(orgGroups.orgId, orgs)));
  const rows = await database.select({
    id: sharedFolders.id, path: sharedFolders.path, version: sharedFolders.version,
    ownerUserId: workspaces.ownerUserId, ownerName: users.name, storagePrefix: workspaces.storagePrefix,
    role: resourceShares.role, entry: folderEntries.path, epoch: folderEntries.version,
  }).from(sharedFolders)
    .innerJoin(workspaces, eq(workspaces.id, sharedFolders.workspaceId))
    .innerJoin(users, eq(users.id, workspaces.ownerUserId))
    .innerJoin(resourceShares, and(eq(resourceShares.resourceType, "folder"),
      eq(resourceShares.resourceId, sharedFolders.id), eq(resourceShares.ownerUserId, workspaces.ownerUserId)))
    .leftJoin(folderEntries, and(eq(folderEntries.folderId, sharedFolders.id), eq(folderEntries.userId, userId)))
    .where(and(folderId ? eq(sharedFolders.id, folderId) : undefined, or(
      and(eq(resourceShares.targetType, "user"), eq(resourceShares.targetId, userId)),
      and(eq(resourceShares.targetType, "org"), inArray(resourceShares.targetId, orgs)),
      and(eq(resourceShares.targetType, "org_group"), inArray(resourceShares.targetId, groups)),
    )));
  const result = new Map<string, AccessibleWorkspaceInfo>();
  for (const row of rows) {
    // The owner uses the original path, even when a recipient organization includes them.
    if (row.ownerUserId === userId || result.get(row.id)?.writable) continue;
    const writable = row.role === "editor";
    result.set(row.id, {
      id: row.id, name: row.path.split("/").at(-1)!, ownerUserId: row.ownerUserId, ownerName: row.ownerName,
      storagePrefix: row.storagePrefix + "/" + row.path, role: writable ? "editor" : "viewer", writable, isDefault: false,
      folder: { entryPath: row.entry, version: row.version + "." + (row.epoch ?? "initial") },
    });
  }
  return [...result.values()];
}

/**
 * List all workspaces accessible to the user (owned + shared via user/org/org_group
 * `resource_shares`), with their highest effective role and whether the user may write.
 */
export async function listAccessibleWorkspacesForUser(
  userId: string,
  database: Database = db,
): Promise<AccessibleWorkspaceInfo[]> {
  const [sharedRoleMap, folders] = await Promise.all([
    listSharedResourceIds(userId, "workspace", database), listAccessibleFoldersForUser(userId, database),
  ]);
  const sharedIds = [...sharedRoleMap.keys()];
  const wsConds = [eq(workspaces.ownerUserId, userId)];
  if (sharedIds.length > 0) wsConds.push(inArray(workspaces.id, sharedIds));
  const rows = await database
    .select()
    .from(workspaces)
    .where(wsConds.length === 1 ? wsConds[0] : or(...wsConds));

  const ownerIdsToFetch = [
    ...new Set(
      rows
        .filter((r) => r.ownerUserId !== userId)
        .map((r) => r.ownerUserId),
    ),
  ];
  const ownerRows =
    ownerIdsToFetch.length > 0
      ? await database
          .select({ id: users.id, name: users.name })
          .from(users)
          .where(inArray(users.id, ownerIdsToFetch))
      : [];
  const ownerNames = new Map(ownerRows.map((u) => [u.id, u.name]));

  const defaultPrefix = `users/${userId}/workspace`;
  const result: AccessibleWorkspaceInfo[] = folders;
  for (const row of rows) {
    const role = row.ownerUserId === userId ? "admin" : sharedRoleMap.get(row.id);
    if (!role) continue;
    const isDefault =
      row.ownerUserId === userId && row.storagePrefix === defaultPrefix;
    result.push({
      id: row.id,
      name: row.name,
      storagePrefix: row.storagePrefix,
      ownerUserId: row.ownerUserId,
      ownerName: ownerNames.get(row.ownerUserId) ?? null,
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
  return isOrgAdminRole(await getOrgRole(userId, orgId, database));
}

export function isOrgAdminRole(role: string | null): boolean {
  return role === "owner" || role === "admin";
}

export type ServiceFailure = {
  ok: false;
  status: 400 | 403 | 404 | 412;
  code: "validation_error" | "forbidden" | "not_found" | "conflict";
  message: string;
};

export function serviceFail(
  status: ServiceFailure["status"],
  message: string,
): ServiceFailure {
  const code = status === 412 ? "conflict" : status === 404 ? "not_found" : status === 403 ? "forbidden" : "validation_error";
  return { ok: false, status, code, message };
}

export async function checkOwnerOrOrgAdmin(
  userId: string,
  ownerUserId: string | null,
  orgId: string | null,
  forbiddenMessage?: string,
): Promise<ServiceFailure | null> {
  if (ownerUserId === userId) return null;
  if (!orgId) return serviceFail(403, forbiddenMessage ?? "Forbidden");
  if (!(await requireOrgAdminRole(userId, orgId))) {
    return serviceFail(403, forbiddenMessage ?? "Organization admin required");
  }
  return null;
}

/**
 * Ownership/membership/share check for a model credential row.
 * Org-scoped credentials (`orgId != null`) always require active membership;
 * personal credentials also accept explicit `resource_shares` grants.
 * Global credentials (`userId == null && orgId == null`) are readable by all
 * authenticated users (with `system:ovo-free:*` gated by `isSystemFreeModelEnabled(id)`).
 */
export interface AccessibleProviderCredentials {
  personal: Array<typeof providerCredentials.$inferSelect>;
  orgs: Array<typeof providerCredentials.$inferSelect>;
  shared: Array<typeof providerCredentials.$inferSelect>;
  global: Array<typeof providerCredentials.$inferSelect>;
  sharedRoleMap: Map<string, ResourceRole>;
  all: Array<typeof providerCredentials.$inferSelect>;
  orgMemberships: Array<{ orgId: string; orgName: string; role: string }>;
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
  const orgMemberships = await database
    .select({ orgId: organizations.id, orgName: organizations.name, role: members.role })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.organizationId))
    .where(eq(members.userId, userId));
  const groupIds = includeShared ? await listGroupIds(userId, database) : [];
  const orgNameById = new Map(orgMemberships.map((m) => [m.orgId, m.orgName]));
  const orgIds = [...orgNameById.keys()];
  const sharedRoleMap = includeShared
    ? await listSharedResourceIds({ userId, orgIds, groupIds }, "provider_credential", database)
    : new Map<string, ResourceRole>();
  const visible = await database
    .select()
    .from(providerCredentials)
    .where(and(
      options.capability ? eq(providerCredentials.capability, options.capability) : undefined,
      or(
        eq(providerCredentials.userId, userId),
        orgIds.length ? inArray(providerCredentials.orgId, orgIds) : undefined,
        sharedRoleMap.size ? inArray(providerCredentials.id, [...sharedRoleMap.keys()]) : undefined,
        includeGlobal ? and(isNull(providerCredentials.userId), isNull(providerCredentials.orgId)) : undefined,
      ),
    ))
    .orderBy(desc(providerCredentials.createdAt), providerCredentials.id);

  const personal: typeof visible = [];
  const orgs: typeof visible = [];
  const shared: typeof visible = [];
  const global: typeof visible = [];
  for (const row of visible) {
    if (row.userId === userId) personal.push(row);
    else if (row.orgId && orgNameById.has(row.orgId)) orgs.push(row);
    else if (row.userId && !row.orgId && sharedRoleMap.has(row.id)) shared.push(row);
    else if (includeGlobal && isGlobalProviderCredential(row) &&
        (!isSystemFreeCredentialId(row.id) || isSystemFreeModelEnabled(row.id))) global.push(row);
  }
  const all = [...personal, ...orgs, ...shared, ...global];
  return {
    personal,
    orgs,
    shared,
    global,
    sharedRoleMap,
    all,
    orgMemberships,
    orgNameById,
    seenIds: new Set(all.map((row) => row.id)),
  };
}

export async function canAccessModelCredential(
  userId: string,
  credential: { id?: string; userId: string | null; orgId: string | null },
  database: Database = db,
): Promise<boolean> {
  if (isGlobalProviderCredential(credential)) {
    if (isSystemFreeCredentialId(credential.id)) {
      return isSystemFreeModelEnabled(credential.id);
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
  user: string | ResourceAccessContext,
  resourceType: ResourceType,
  database: Database = db,
): Promise<Map<string, ResourceRole>> {
  const accessCtx = typeof user === "string" ? await loadAccessContext(user, database) : user;
  const rows = await database
    .select({ resourceId: resourceShares.resourceId, role: resourceShares.role })
    .from(resourceShares)
    .where(and(eq(resourceShares.resourceType, resourceType), shareTargetFilter(accessCtx.userId, accessCtx)));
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
    /** A point edit never replaces the grants of other recipients. */
    onlyTarget?: Pick<ShareEntryInput, "targetType" | "targetId">;
  },
): Promise<void> {
  await tx
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, input.resourceType),
        eq(resourceShares.resourceId, input.resourceId),
        input.onlyTarget && eq(resourceShares.targetType, input.onlyTarget.targetType),
        input.onlyTarget && eq(resourceShares.targetId, input.onlyTarget.targetId),
      ),
    );
  if (input.shares.length) {
    await tx.insert(resourceShares).values(input.shares.map((share) => ({
      resourceType: input.resourceType,
      resourceId: input.resourceId,
      ownerUserId: input.ownerUserId,
      targetType: share.targetType,
      targetId: share.targetId,
      role: share.role ?? input.defaultRole ?? "viewer",
      createdByUserId: input.actorUserId,
    })));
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
