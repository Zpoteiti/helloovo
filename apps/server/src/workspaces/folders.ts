import { isHomeFile, isSkillPath, FolderPathSchema, type FolderInfo } from "@helloovo/shared";
import { invalidateSkillsIndex } from "../skills/registry.js";
import { and, eq, inArray } from "drizzle-orm";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { deleteWorkspaceArchiveCache, invalidateWorkspaceArchive } from "../agent/workspace-archive-cache.js";
import { db } from "../db/index.js";
import { folderEntries, resourceShares, sharedFolders, workspaces } from "../db/schema.js";
import { AccessDeniedError, listAccessibleFoldersForUser, ResourceNotFoundError } from "../security/access.js";
import { sanitizeStorageKey, StoragePathError, workspaceStorage, type StoredObject, type WorkspaceStorage } from "../storage/index.js";
import { withWorkspaceMutation } from "../storage/quota.js";
import { getOrCreateDefaultWorkspace, isDefaultWorkspace } from "./default.js";
import { assertFolderAccess, FolderConflictError, folderTree, sameFileRoot, within } from "./folder-access.js";
import { withOwnerLocks } from "./folder-grants.js";

function folderPath(value: string) {
  const parsed = FolderPathSchema.safeParse(value);
  if (!parsed.success) throw new StoragePathError("Choose a regular folder relative to your personal files.");
  return parsed.data;
}

function requireOrdinary(path: string) {
  if (!isHomeFile(path)) throw new StoragePathError("That directory belongs to the computer environment.");
}

async function ownRoot(userId: string, workspaceId: string) {
  const [root] = await db.select().from(workspaces)
    .where(and(eq(workspaces.id, workspaceId), eq(workspaces.ownerUserId, userId))).limit(1);
  if (!root) throw new AccessDeniedError("Only the owner can create or move shared folders.");
  return root;
}

const describe = (id: string, workspaceId: string, path: string): FolderInfo =>
  ({ id, workspaceId, path, name: path.split("/").at(-1)! });

export async function listOwnedFolders(userId: string): Promise<FolderInfo[]> {
  const rows = await db.select({ id: sharedFolders.id, workspaceId: sharedFolders.workspaceId, path: sharedFolders.path })
    .from(sharedFolders).innerJoin(workspaces, eq(workspaces.id, sharedFolders.workspaceId))
    .where(eq(workspaces.ownerUserId, userId)).orderBy(sharedFolders.path);
  return rows.map((r) => describe(r.id, r.workspaceId, r.path));
}

export async function getOwnedFolder(userId: string, workspaceId: string, rawPath: string): Promise<FolderInfo | null> {
  const path = folderPath(rawPath);
  const root = await ownRoot(userId, workspaceId);
  if (isDefaultWorkspace(root)) requireOrdinary(path);
  const [row] = await db.select({ id: sharedFolders.id, workspaceId: sharedFolders.workspaceId, path: sharedFolders.path })
    .from(sharedFolders).where(and(eq(sharedFolders.workspaceId, root.id), eq(sharedFolders.path, path))).limit(1);
  return row ? describe(row.id, row.workspaceId, row.path) : null;
}

type Tree = Awaited<ReturnType<typeof folderTree>>;

export function checkFolderDestination(tree: Tree, path: string, createSource = false) {
  if (tree.entries.some((entry) => within(path, entry.path) || (!createSource && within(entry.path, path)))) {
    throw new FolderConflictError("An incoming shared folder overlaps this location.");
  }
  if (!createSource && tree.sources.some((item) => within(item.path, path))) {
    throw new FolderConflictError("A local folder already exists at this location.");
  }
}

async function checkStorageDestination(prefix: string, path: string, createSource = false) {
  const segments = path.split("/");
  const parents = segments.map((_, i) => prefix + "/" + segments.slice(0, i + 1).join("/"));
  if ((await Promise.all(parents.map((key) => workspaceStorage.exists(key)))).some(Boolean) ||
      (!createSource && (await workspaceStorage.list(prefix + "/" + path, { limit: 1 })).length)) {
    throw new FolderConflictError("A file or folder occupies this location.");
  }
}

/** Register a stable identity on the existing tree, including an empty folder. Never copy the files. */
export async function ensureFolder(userId: string, workspaceId: string, rawPath: string): Promise<FolderInfo> {
  const relative = folderPath(rawPath);
  const [shared] = workspaceId.startsWith("fld_") ? await listAccessibleFoldersForUser(userId, db, workspaceId) : [];
  if (workspaceId.startsWith("fld_") && !shared) throw new ResourceNotFoundError("Shared folder not found.");
  const owner = shared?.ownerUserId ?? userId;
  return withWorkspaceMutation(owner, async () => {
    let path = relative, sourceId = workspaceId;
    if (shared) {
      await assertFolderAccess(userId, { ...shared, workspaceId }, true);
      const [source] = await db.select().from(sharedFolders).where(eq(sharedFolders.id, workspaceId)).limit(1);
      if (!source) throw new ResourceNotFoundError("Shared folder not found.");
      path = folderPath(source.path + "/" + relative);
      sourceId = source.workspaceId;
    }
    const root = await ownRoot(owner, sourceId);
    if (isDefaultWorkspace(root)) requireOrdinary(path);
    const tree = await folderTree(root);
    checkFolderDestination(tree, path, true);
    const prior = tree.sources.find((r) => r.path === path);
    if (prior) return describe(prior.id, workspaceId, relative);
    await checkStorageDestination(root.storagePrefix, path, true);
    const [row] = await db.insert(sharedFolders).values({ workspaceId: sourceId, path }).returning();
    await invalidateWorkspaceArchive(root.storagePrefix);
    return describe(row!.id, workspaceId, relative);
  });
}

export async function setFolderEntry(userId: string, folderId: string, raw: string | null) {
  const path = raw === null ? null : folderPath(raw);
  if (path) requireOrdinary(path);
  const [prior] = await listAccessibleFoldersForUser(userId, db, folderId);
  if (!prior) throw new ResourceNotFoundError("Shared folder not found.");
  const changed = await withOwnerLocks([userId, prior.ownerUserId], async () => {
    const [current] = await listAccessibleFoldersForUser(userId, db, folderId);
    if (!current || !sameFileRoot(prior, current)) throw new AccessDeniedError("Folder access changed.");
    if (path === current.folder?.entryPath) return false;
    if (path !== null) {
      const root = await getOrCreateDefaultWorkspace(userId);
      const tree = await folderTree(root);
      tree.entries = tree.entries.filter((item) => item.id !== folderId);
      checkFolderDestination(tree, path);
      await checkStorageDestination(root.storagePrefix, path);
    }
    const updated = { path, version: crypto.randomUUID() };
    await db.insert(folderEntries).values({ folderId, userId, ...updated })
      .onConflictDoUpdate({ target: [folderEntries.folderId, folderEntries.userId], set: updated });
    return true;
  });
  if (changed) await evictSandboxesForWorkspace(folderId, { onlyUserIds: new Set([userId]) });
  return { ok: true as const, entryPath: path };
}

export async function deleteEmptyFolder(userId: string, workspaceId: string, rawPath: string) {
  const path = folderPath(rawPath);
  const { id, prefix } = await withWorkspaceMutation(userId, async () => {
    const root = await ownRoot(userId, workspaceId);
    if (isDefaultWorkspace(root)) requireOrdinary(path);
    const tree = await folderTree(root);
    const record = tree.sources.find((r) => r.path === path);
    if (!record) throw new ResourceNotFoundError("Folder not found.");
    const prefix = root.storagePrefix + "/" + path;
    if ([...tree.sources, ...tree.entries].some((r) => r.path.startsWith(path + "/")) ||
        (await workspaceStorage.list(prefix, { limit: 1 })).length) {
      throw new FolderConflictError("Only an empty folder can be deleted.");
    }
    await db.transaction(async (tx) => {
      await tx.delete(resourceShares).where(and(eq(resourceShares.resourceType, "folder"), eq(resourceShares.resourceId, record.id)));
      await tx.delete(sharedFolders).where(eq(sharedFolders.id, record.id));
    });
    return { id: record.id, prefix };
  });
  await evictSandboxesForWorkspace(id);
  await deleteWorkspaceArchiveCache(prefix, workspaceStorage);
  return { ok: true as const };
}

type ObjectId = Pick<StoredObject, "key" | "etag">;
async function removeBatch(storage: WorkspaceStorage, objects: ObjectId[]) {
  let failed = 0;
  for (let i = 0; i < objects.length; i += 16) {
    const results = await Promise.allSettled(objects.slice(i, i + 16).map((r) => storage.delete(r.key, r.etag)));
    failed += results.filter((r) => r.status === "rejected").length;
  }
  return failed;
}

/** Copy to an unoccupied location before changing any identities or touching originals. */
export async function moveObjects<T>(
  storage: WorkspaceStorage, objects: ObjectId[], from: string, to: string, commit: () => Promise<T>,
) {
  const copied: ObjectId[] = [];
  let result: T;
  try {
    for (let i = 0; i < objects.length; i += 16) {
      const settled = await Promise.allSettled(objects.slice(i, i + 16).map(async (obj) => {
        const key = to + obj.key.slice(from.length);
        if (!obj.key.startsWith(from + "/") || sanitizeStorageKey(obj.key) !== obj.key || Buffer.byteLength(key) > 1024) {
          throw new StoragePathError("File cannot be moved to the requested path.");
        }
        if (!storage.copy) throw new Error("Folder moves require object copy support.");
        const { etag } = await storage.copy(obj.key, key, obj.etag);
        copied.push({ key, etag });
      }));
      const failed = settled.find((r) => r.status === "rejected");
      if (failed) throw failed.reason;
    }
    result = await commit();
  } catch (error) {
    const remaining = await removeBatch(storage, copied);
    if (remaining) throw new FolderConflictError("Move failed. Some copies remain. All original files are intact.");
    throw error;
  }
  return { result, remaining: await removeBatch(storage, objects) };
}

export async function moveFolder(userId: string, workspaceId: string, rawPath: string, rawTo: string): Promise<FolderInfo> {
  return (await moveFolderTree(userId, workspaceId, rawPath, rawTo)).folder;
}

/** Both file_transfer and the file manager use one owner-locked rename. */
export async function moveFolderTree(userId: string, workspaceId: string, rawPath: string, rawTo: string) {
  const path = folderPath(rawPath), to = folderPath(rawTo);
  if (within(path, to) || within(to, path)) throw new FolderConflictError("Source and destination overlap.");
  const change = await withWorkspaceMutation(userId, async () => {
    const root = await ownRoot(userId, workspaceId);
    if (isDefaultWorkspace(root)) requireOrdinary(path);
    const tree = await folderTree(root);
    checkFolderDestination(tree, path, true);
    if (isDefaultWorkspace(root)) requireOrdinary(to);
    checkFolderDestination(tree, to);
    const moved = tree.sources.filter((r) => within(r.path, path));
    const aliases = tree.entries.filter((r) => within(r.path, path));
    const crossed = tree.sources.filter((r) => !within(r.path, path) && within(path, r.path) !== within(to, r.path));
    if (crossed.length) {
      const [grant] = await db.select({ id: resourceShares.id }).from(resourceShares)
        .where(and(eq(resourceShares.resourceType, "folder"), inArray(resourceShares.resourceId, crossed.map((r) => r.id)))).limit(1);
      if (grant) throw new FolderConflictError("Moving across a shared boundary would change access. Copy individual files explicitly.");
    }
    const source = root.storagePrefix + "/" + path, target = root.storagePrefix + "/" + to;
    if (await workspaceStorage.exists(source)) throw new FolderConflictError("The source is a file.");
    const objects = await workspaceStorage.list(source, { limit: Number.MAX_SAFE_INTEGER });
    if (!objects.length && !moved.length && !aliases.length) throw new ResourceNotFoundError("Folder not found.");
    await checkStorageDestination(root.storagePrefix, to);
    const patch = (old: string) => ({ path: folderPath(to + old.slice(path.length)), version: crypto.randomUUID() });
    const commit = () => db.transaction(async (tx) => {
      let id = moved.find((r) => r.path === path)?.id;
      for (const row of moved) await tx.update(sharedFolders).set({ ...patch(row.path), updatedAt: new Date() })
        .where(eq(sharedFolders.id, row.id));
      for (const row of aliases) await tx.update(folderEntries).set(patch(row.path))
        .where(and(eq(folderEntries.userId, userId), eq(folderEntries.folderId, row.id), eq(folderEntries.path, row.path)));
      if (!id) {
        const [created] = await tx.insert(sharedFolders).values({ workspaceId, path: to }).returning();
        id = created!.id;
      }
      return describe(id, workspaceId, to);
    });
    try {
      const outcome = await moveObjects(workspaceStorage, objects, source, target, commit);
      return { ...outcome, moved, aliases, prefix: root.storagePrefix,
        transferredFiles: objects.length, transferredBytes: objects.reduce((n, item) => n + item.size, 0) };
    } finally {
      await invalidateWorkspaceArchive(root.storagePrefix);
      if (isDefaultWorkspace(root) && (isSkillPath(path) || isSkillPath(to))) {
        await invalidateSkillsIndex(userId, workspaceStorage, root.storagePrefix);
      }
    }
  });
  // File edits and ordinary renames are refreshed by generation. Only a
  // changed grant or shortcut invalidates another computer's mount topology.
  for (const row of change.moved) {
    await evictSandboxesForWorkspace(row.id);
    await deleteWorkspaceArchiveCache(change.prefix + "/" + row.path, workspaceStorage);
  }
  for (const row of change.aliases) await evictSandboxesForWorkspace(row.id, { onlyUserIds: new Set([userId]) });
  if (change.remaining) throw new FolderConflictError("Folder moved. Some original files remain because they changed or could not be removed.");
  return { folder: change.result, transferredFiles: change.transferredFiles, transferredBytes: change.transferredBytes };
}
