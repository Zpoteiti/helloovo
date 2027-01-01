import { isHomeFile } from "@helloovo/shared";
import { and, eq } from "drizzle-orm";
import type { FolderMount } from "@helloovo/shared";
import { db } from "../db/index.js";
import { sharedFolders, workspaces } from "../db/schema.js";
import { AccessDeniedError, assertResourceAccess, listAccessibleFoldersForUser } from "../security/access.js";
import { sanitizeStorageKey } from "../storage/index.js";
import { defaultWorkspacePrefix } from "./default.js";

export class FolderConflictError extends Error {
  readonly code = "conflict";
}

export const within = (path: string, root: string) => path === root || path.startsWith(root + "/");

export function resolveFolderEntry<T extends { folder?: FolderMount; storagePrefix?: string }>(
  mounts: readonly T[], relativePath: string,
): { mount: T; relPath: string } | undefined {
  if (!relativePath) return;
  const path = sanitizeStorageKey(relativePath);
  for (const mount of mounts) {
    const entry = mount.folder?.entryPath;
    if (entry && within(path, entry)) return { mount, relPath: path.slice(entry.length + 1) };
  }
}

export interface FileRoot {
  ownerUserId: string;
  storagePrefix: string;
  workspaceId?: string;
  folder?: FolderMount;
}

export function sameFileRoot(old: FileRoot, current: FileRoot) {
  return current.ownerUserId === old.ownerUserId && current.storagePrefix === old.storagePrefix &&
    old.folder?.version === current.folder?.version && old.folder?.entryPath === current.folder?.entryPath;
}

export async function assertFolderAccess(userId: string, root: FileRoot, write = false) {
  const id = root.workspaceId;
  if (!id && !root.folder) return;
  if (id?.startsWith("fld_") || root.folder) {
    const [live] = id ? await listAccessibleFoldersForUser(userId, db, id) : [];
    if (!live || !sameFileRoot(root, live) || (write && !live.writable)) {
      throw new AccessDeniedError("Shared folder access changed. Refresh your files.");
    }
  } else if (id && (root.ownerUserId !== userId || root.storagePrefix !== defaultWorkspacePrefix(userId))) {
    await assertResourceAccess(userId, "workspace", id, write ? "editor" : "viewer");
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
    if (!workspace || !sameFileRoot(root, workspace)) throw new AccessDeniedError("Workspace ownership changed.");
  }
}

/** Only the personal root displays the owner's incoming entries. Shared views never follow them. */
export async function folderTree(root: FileRoot) {
  const base = root.folder
    ? root.storagePrefix.split("/").slice(0, root.storagePrefix.startsWith("users/") ? 3 : 2).join("/")
    : root.storagePrefix;
  const parent = root.storagePrefix.slice(base.length + 1);
  const [sources, received] = await Promise.all([
    db.select({ id: sharedFolders.id, path: sharedFolders.path }).from(sharedFolders)
      .innerJoin(workspaces, eq(workspaces.id, sharedFolders.workspaceId))
      .where(and(eq(workspaces.storagePrefix, base), eq(workspaces.ownerUserId, root.ownerUserId))),
    base === defaultWorkspacePrefix(root.ownerUserId) ? listAccessibleFoldersForUser(root.ownerUserId) : [],
  ]);
  const relative = (path: string) => !parent ? path : within(path, parent) ? path.slice(parent.length + 1) : "";
  const entries = received.flatMap((row) => {
    const path = relative(row.folder?.entryPath ?? "");
    return path ? [{ id: row.id, path }] : [];
  });
  return {
    entries, sources: sources.map((r) => ({ ...r, path: relative(r.path) })).filter((r) => r.path),
  };
}

/** Include empty directories and virtual parents without copying foreign objects into the owner's tree. */
export function folderChildren(
  tree: Awaited<ReturnType<typeof folderTree>>, subPath: string, showEntries: boolean,
) {
  const result = new Map<string, { name: string; path: string; type: "folder"; size: number; folderId?: string }>();
  const prefix = subPath ? subPath + "/" : "";
  const add = (path: string, folderId?: string) => {
    if (!path.startsWith(prefix)) return;
    const name = path.slice(prefix.length).split("/")[0];
    if (!name) return;
    const key = prefix + name;
    if (!result.has(key) || (folderId && key === path)) {
      result.set(key, { name, path: key, type: "folder", size: 0, ...(folderId && key === path && { folderId }) });
    }
  };
  for (const source of tree.sources) add(source.path);
  if (showEntries) for (const entry of tree.entries) add(entry.path, entry.id);
  return [...result.values()];
}

export function assertNoFolderOverlap(tree: Awaited<ReturnType<typeof folderTree>>, paths: readonly string[]) {
  const directories = new Set<string>();
  const entries = new Set(tree.entries.map((r) => r.path));
  const segments = function* (path: string) {
    let prefix = "";
    for (const name of path.split("/")) yield prefix = prefix ? prefix + "/" + name : name;
  };
  for (const { path } of [...tree.entries, ...tree.sources]) for (const part of segments(path)) directories.add(part);
  for (const path of paths) {
    const clean = sanitizeStorageKey(path);
    if (directories.has(clean) || [...segments(clean)].some((part) => entries.has(part))) {
      throw new FolderConflictError("A directory or shared entry occupies this path.");
    }
  }
}

/** Call under the source owner's mutation lock. One authorization check for the entire batch. */
export async function assertFolderWrite(userId: string, root: FileRoot, relativePath: string | readonly string[]) {
  await assertFolderAccess(userId, root, true);
  const paths = typeof relativePath === "string" ? [relativePath] : relativePath;
  if (root.storagePrefix === defaultWorkspacePrefix(root.ownerUserId) && paths.some(name => !isHomeFile(sanitizeStorageKey(name)))) {
    throw new FolderConflictError("Choose a regular file in your home directory.");
  }
  assertNoFolderOverlap(await folderTree(root), paths);
}
