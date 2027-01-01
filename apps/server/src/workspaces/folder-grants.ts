import { and, eq, inArray, or, sql } from "drizzle-orm";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { db, type DbSession } from "../db/index.js";
import { folderEntries, members, orgGroupMembers, orgGroups, resourceShares } from "../db/schema.js";
import { withRedisLock } from "../infra/redis.js";
import { withWorkspaceMutation } from "../storage/quota.js";

export function withOwnerLocks<T>(owners: readonly string[], work: () => Promise<T>): Promise<T> {
  const ids = [...new Set(owners)].sort();
  const run = (i: number): Promise<T> => i < ids.length ? withWorkspaceMutation(ids[i]!, () => run(i + 1)) : work();
  return run(0);
}

type Levels = Map<string, Map<string, number>>;
type Change = { folderId: string; ownerUserId: string } | { orgId: string; userId: string };

async function affected(change: Change) {
  if ("folderId" in change) return [change];
  const groupIds = db.select({ id: orgGroups.id }).from(orgGroups).where(eq(orgGroups.orgId, change.orgId));
  return db.select({ folderId: resourceShares.resourceId, ownerUserId: resourceShares.ownerUserId })
    .from(resourceShares).where(and(eq(resourceShares.resourceType, "folder"), or(
      eq(resourceShares.ownerUserId, change.userId),
      and(eq(resourceShares.targetType, "user"), eq(resourceShares.targetId, change.userId)),
      and(eq(resourceShares.targetType, "org"), eq(resourceShares.targetId, change.orgId)),
      and(eq(resourceShares.targetType, "org_group"), inArray(resourceShares.targetId, groupIds)),
    )));
}

/** One query for all recipients. Collapse direct + organization + group grants before diffing. */
async function effectiveLevels(tx: DbSession, ids: string[]): Promise<Levels> {
  const rows = await tx.select({
    folder: resourceShares.resourceId, role: resourceShares.role, ownerId: resourceShares.ownerUserId,
    kind: resourceShares.targetType, target: resourceShares.targetId, member: members.userId,
  }).from(resourceShares)
    .leftJoin(orgGroups, and(eq(resourceShares.targetType, "org_group"), eq(resourceShares.targetId, orgGroups.id)))
    .leftJoin(orgGroupMembers, eq(orgGroupMembers.groupId, orgGroups.id))
    .leftJoin(members, or(
      and(eq(resourceShares.targetType, "org"), eq(members.organizationId, resourceShares.targetId)),
      and(eq(members.organizationId, orgGroups.orgId), eq(members.userId, orgGroupMembers.userId)),
    ))
    .where(and(eq(resourceShares.resourceType, "folder"), inArray(resourceShares.resourceId, ids)));
  const levels: Levels = new Map();
  for (const row of rows) {
    const userId = row.kind === "user" ? row.target : row.member;
    if (!userId || userId === row.ownerId) continue;
    const users = levels.get(row.folder) ?? new Map<string, number>();
    users.set(userId, Math.max(users.get(userId) ?? 0, row.role === "editor" ? 2 : 1));
    levels.set(row.folder, users);
  }
  return levels;
}

export function revokedLevels(before: Levels, after: Levels) {
  const losses: Array<{ userId: string; folderId: string; removeEntry: boolean }> = [];
  for (const [folderId, users] of before) {
    for (const [userId, last] of users) {
      const next = after.get(folderId)?.get(userId) ?? 0;
      if (next < last) losses.push({ userId, folderId, removeEntry: next === 0 });
    }
  }
  return losses;
}

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Serialize grant edits with membership removal and the same owner locks used at file commit. */
export async function changeFolderGrants<T>(change: Change, apply: (tx: Transaction) => Promise<T>): Promise<T> {
  const { result, losses } = await withRedisLock("ovo:folders:grants", async () => {
    const sources = await affected(change);
    const ids = [...new Set(sources.map((s) => s.folderId))];
    return withOwnerLocks(sources.flatMap((r) => r.ownerUserId ? [r.ownerUserId] : []), () =>
      db.transaction(async (tx) => {
        const before = ids.length ? await effectiveLevels(tx, ids) : new Map();
        const result = await apply(tx);
        const losses = ids.length ? revokedLevels(before, await effectiveLevels(tx, ids)) : [];
        for (const remove of [true, false]) {
          const changes = losses.filter((r) => r.removeEntry === remove).map(({ userId, folderId }) => ({
            folderId, userId, version: crypto.randomUUID(),
          }));
          if (changes.length) await tx.insert(folderEntries).values(changes).onConflictDoUpdate({
            target: [folderEntries.folderId, folderEntries.userId],
            set: { version: sql`excluded.version`, ...(remove && { path: null }) },
          });
        }
        return { result, losses };
      }),
    );
  }, { renew: true });
  const revoked = new Map<string, Set<string>>();
  for (const { userId, folderId } of losses) {
    const ids = revoked.get(folderId) ?? new Set<string>();
    revoked.set(folderId, ids.add(userId));
  }
  await Promise.all([...revoked].map(([id, onlyUserIds]) => evictSandboxesForWorkspace(id, { onlyUserIds })));
  return result;
}
