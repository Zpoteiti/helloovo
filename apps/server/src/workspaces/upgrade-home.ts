import { ENVIRONMENT_ROOTS, SKILLS_DIR, SKILLS_INDEX_REL } from "@helloovo/shared";
import { and, eq, sql } from "drizzle-orm";
import { warmRecordsKey } from "../agent/compute-usage.js";
import { evictSandboxesForUser } from "../agent/sandbox-registry.js";
import { deleteWorkspaceArchiveCache } from "../agent/workspace-archive-cache.js";
import { db, pool } from "../db/index.js";
import { folderEntries, sharedFolders } from "../db/schema.js";
import { getRedisClient } from "../infra/redis.js";
import { sanitizeStorageKey, workspaceStorage, type WorkspaceStorage } from "../storage/index.js";
import { withWorkspaceMutation } from "../storage/quota.js";
import { defaultWorkspacePrefix } from "./default.js";

const reserved = new Set<string>([...ENVIRONMENT_ROOTS, ".ovo"]);

// An old user-created .ovo is ordinary data, never a trusted installed package.
// Keep private-environment names from the old file tree accessible without
// replacing the real environment or granting access to the user's entire home.
export function upgradedPath(path: string, recovery: string, stage: "prepare" | "skills"): string {
  const top = path.split("/", 1)[0]!;
  if (stage === "prepare" && reserved.has(top)) {
    return recovery + "/" + (top === ".ovo" ? "ovo" + path.slice(top.length) : path);
  }
  if (stage === "skills" && (path === "skills" || path.startsWith("skills/"))) {
    return SKILLS_DIR + path.slice("skills".length);
  }
  return path;
}

type Upgrade = { workspace_id: string; owner: string; recovery: string; prepared: boolean };

export async function moveHomeFiles(storage: WorkspaceStorage, prefix: string, recovery: string,
  stage: "prepare" | "skills", verify: () => Promise<void>) {
  const base = prefix + "/";
  const list = await storage.list(stage === "skills" ? base + "skills" : prefix, { limit: Number.MAX_SAFE_INTEGER });
  async function move({ key, size, etag, contentType }: (typeof list)[number]) {
    if (!key.startsWith(base)) throw new Error("Invalid home migration prefix");
    const old = key.slice(base.length);
    const next = upgradedPath(old, recovery, stage);
    if (old === next || old === "skills") return;
    const target = base + next;
    if (sanitizeStorageKey(target) !== target || sanitizeStorageKey(key) !== key || Buffer.byteLength(target) > 1024) {
      throw new Error("Home migration needs a regular object key within the storage limit.");
    }
    if (!storage.readWithMeta || !storage.writeWithMeta || !etag) throw new Error("Home migration needs versioned objects");
    await verify();
    const source = await storage.readWithMeta(key);
    if (!source || source.etag !== etag || source.data.length !== size) throw new Error("Source changed during home migration");
    // The destination is write-once. On restart a previous attempt may already
    // have verified the copy but not yet removed the original.
    if (!await storage.exists(target)) {
      const mime = source.contentType ?? contentType ?? (await storage.head?.(key))?.contentType;
      await storage.writeWithMeta(target, source.data, mime, null);
    }
    const written = await storage.read(target);
    if (!written || !source.data.equals(written)) throw new Error("Home migration collision. Both objects were retained.");
    await verify();
    await storage.delete(key, etag);
  }
  // A package can contain hundreds of small files. Bound both parallel I/O and
  // the buffers held for verification. An oversized object runs on its own.
  // Finish all in-flight operations before releasing either migration lease.
  for (let start = 0; start < list.length;) {
    let end = start, bytes = 0;
    while (end < list.length && end - start < 12) {
      const size = list[end]!.size;
      if (end > start && bytes + size > 8 * 1024 * 1024) break;
      bytes += size;
      end++;
    }
    const results = await Promise.allSettled(list.slice(start, end).map(move));
    const failure = results.find(r => r.status === "rejected");
    if (failure) throw failure.reason;
    start = end;
  }
}

async function upgrade(row: Upgrade, storage: WorkspaceStorage, verify: () => Promise<void>) {
  const { workspace_id: id, owner, recovery } = row;
  const prefix = defaultWorkspacePrefix(owner);
  // A failed write during preparation must never be mistaken for a second
  // run of the skills phase. The barrier is committed before the first rename.
  if (!row.prepared) {
    await moveHomeFiles(storage, prefix, recovery, "prepare", verify);
    await pool.query("UPDATE drizzle.pending_cloud_homes SET prepared = true WHERE workspace_id = $1", [id]);
  }
  await moveHomeFiles(storage, prefix, recovery, "skills", verify);
  await storage.delete(prefix + "/" + SKILLS_INDEX_REL);
  await deleteWorkspaceArchiveCache(prefix, storage);
  const remap = (path: string) => upgradedPath(upgradedPath(path, recovery, "prepare"), recovery, "skills");
  const sources = await db.select().from(sharedFolders).where(eq(sharedFolders.workspaceId, id));
  const entries = await db.select().from(folderEntries).where(eq(folderEntries.userId, owner));
  for (const item of sources) {
    if (remap(item.path) !== item.path) await deleteWorkspaceArchiveCache(prefix + "/" + item.path, storage);
  }
  await verify();
  await db.transaction(async tx => {
    for (const source of sources) {
      const path = remap(source.path);
      if (path !== source.path) await tx.update(sharedFolders).set({ path, version: crypto.randomUUID(), updatedAt: new Date() })
        .where(eq(sharedFolders.id, source.id));
    }
    for (const entry of entries) {
      if (!entry.path || entry.path === "skills") continue;
      const path = remap(entry.path);
      if (path !== entry.path) await tx.update(folderEntries).set({ path, version: crypto.randomUUID() })
        .where(and(eq(folderEntries.userId, owner), eq(folderEntries.folderId, entry.folderId)));
    }
    await tx.execute(sql`DELETE FROM drizzle.pending_cloud_homes WHERE workspace_id = ${id}`);
  });
}

/** Called under the same Redis lease as schema migrations, before accepting requests. */
export async function upgradeCloudHomes(verify: () => Promise<void>, storage = workspaceStorage) {
  const { rows } = await pool.query<Upgrade>(
    `SELECT p.*, w.owner_user_id AS owner FROM drizzle.pending_cloud_homes p JOIN workspaces w ON w.id = p.workspace_id`,
  );
  if (!rows.length) return;
  const redis = getRedisClient();
  const old = await redis.hgetall(warmRecordsKey);
  for (const id of Object.keys(old)) {
    const leases = await redis.hgetall("ovo:sandbox:leases:" + id);
    if (Object.values(leases).some(expiry => !Number.isFinite(Number(expiry)) || Number(expiry) > Date.now()) ||
        await redis.exists("ovo:sandbox:teardown:" + id)) {
      throw new Error("Finish active cloud sessions on the previous version before upgrading cloud homes.");
    }
  }
  const cachedOwners = new Set(Object.values(old).map(record => JSON.parse(record).userId));
  for (const row of rows) {
    await verify();
    if (cachedOwners.has(row.owner)) await evictSandboxesForUser(row.owner);
    await withWorkspaceMutation(row.owner, () => upgrade(row, storage, verify));
  }
  console.log("[home] migrated " + rows.length + " personal file trees");
}
