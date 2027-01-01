import {
  parseCloudPath, isPlatformArtifact, isHomeFile, SKILLS_DIR,
  DirectoryAfterSchema, ErrorCodes, FolderEntrySchema, FolderSourceSchema, MoveFolderSchema, detectImageMime, isBinaryBuffer,
} from "@helloovo/shared";
import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.js";
import { folderEntries, sharedFolders, workspaces } from "../db/schema.js";
import {
  assertResourceAccess,
  listAccessibleFoldersForUser,
  listAccessibleWorkspacesForUser,
} from "../security/access.js";
import {
  resolveOrgPeerTransferTarget,
  transferResourceSharesOwnerInTx,
} from "../security/ownership-transfer.js";
import { sanitizeStorageKey, workspaceStorage } from "../storage/index.js";
import { defaultWorkspacePrefix, isDefaultWorkspace } from "../workspaces/default.js";
import { assertFolderAccess, assertFolderWrite, folderChildren, folderTree, resolveFolderEntry, type FileRoot } from "../workspaces/folder-access.js";
import { deleteEmptyFolder, ensureFolder, getOwnedFolder, moveFolder, setFolderEntry } from "../workspaces/folders.js";
import { withOwnerLocks } from "../workspaces/folder-grants.js";
import {
  createWorkspace,
  deleteWorkspace,
  listEnrichedWorkspaces,
} from "../workspaces/service.js";
import {
  invalidateSkillsIndex,
  shouldInvalidateSkillsForPath,
} from "../skills/registry.js";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { invalidateWorkspaceArchive } from "../agent/workspace-archive-cache.js";
import { assertWorkspaceQuota, withWorkspaceMutation } from "../storage/quota.js";
import { ApiHttpError, handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const workspaceRoutes = new Hono();
workspaceRoutes.onError((error, c) => handleRouteError(c, error));

const createWorkspaceSchema = z
  .object({
    name: z.string().min(1).max(120),
  })
  .strict();

const transferWorkspaceSchema = z
  .object({
    targetUserId: z.string().trim().min(1),
  })
  .strict();

const presignFileSchema = z.object({
  path: z.string().min(1).max(2048),
  confirmed: z.boolean().optional(),
});

/** Lifetime of a user-confirmed workspace file download URL (5 minutes). */
export const WORKSPACE_PRESIGN_TTL_SECONDS = 300;

/**
 * Resolve a workspace-relative file path to a storage key and prove the key
 * stays inside the workspace's own storage prefix (blocks IDOR / path traversal).
 */
export function resolveWorkspacePresignKey(
  storagePrefix: string,
  rawPath: string, home = true,
): { key: string; relativePath: string } {
  const normalizedRel = typeof rawPath === "string" && parseCloudPath(rawPath, home);
  if (!normalizedRel || normalizedRel.startsWith("/")) {
    throw new ApiHttpError(400, "invalid_workspace_path", "Choose a file inside your home.");
  }
  const prefix = sanitizeStorageKey(storagePrefix);
  const key = sanitizeStorageKey(`${prefix}/${normalizedRel}`);
  const requiredPrefix = `${prefix}/`;
  if (!key.startsWith(requiredPrefix) || key.length === requiredPrefix.length) {
    throw new ApiHttpError(403, "workspace_path_escape", "path escapes the workspace storage prefix");
  }
  return { key, relativePath: key.slice(requiredPrefix.length) };
}

const BINARY_MIME_BY_EXT: Record<string, string> = {
  pdf: "application/pdf",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xlsm: "application/vnd.ms-excel.sheet.macroEnabled.12",
  xls: "application/vnd.ms-excel",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  doc: "application/msword",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ppt: "application/vnd.ms-powerpoint",
  zip: "application/zip",
  tar: "application/x-tar",
  gz: "application/gzip",
};
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

async function readBoundedBody(request: Request, maxBytes: number): Promise<Buffer> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ApiHttpError(413, "payload_too_large", `Upload exceeds ${maxBytes} bytes limit`);
  }
  const reader = request.body?.getReader();
  if (!reader) return Buffer.alloc(0);
  const chunks: Buffer[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new ApiHttpError(413, "payload_too_large", `Upload exceeds ${maxBytes} bytes limit`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function loadWorkspaceOrThrow(id: string) {
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  if (!workspace) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Workspace not found");
  }
  return workspace;
}

/** Direct mount IDs and personal entry paths resolve to the same authorized file root. */
async function fileTarget(userId: string, id: string, path: string, write = false, list = false) {
  let root: FileRoot & { id: string };
  if (id.startsWith("fld_")) {
    const [mount] = await listAccessibleFoldersForUser(userId, db, id);
    if (!mount) throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Shared folder not found.");
    root = mount;
  } else {
    await assertResourceAccess(userId, "workspace", id, write ? "editor" : "viewer");
    root = await loadWorkspaceOrThrow(id);
  }
  const home = isDefaultWorkspace(root);
  const requested = list && parseCloudPath(path, home) === "" ? "" :
    resolveWorkspacePresignKey(root.storagePrefix, path, home).relativePath;
  let relativePath = requested;
  if (isPlatformArtifact(requested)) {
    if (write || list || !isDefaultWorkspace(root) || !/^\.(?:screenshots|offload)\/[^/]+$/.test(requested)) {
      throw new ApiHttpError(400, "invalid_workspace_path", "Reserved for assistant output.");
    }
  } else if (requested && isDefaultWorkspace(root)) {
    const directory = requested === ".ovo" || requested === SKILLS_DIR;
    if ((!list || !directory) && !isHomeFile(requested)) {
      throw new ApiHttpError(400, "invalid_workspace_path", "This path belongs to the assistant or private environment.");
    }
    const entry = resolveFolderEntry(await listAccessibleFoldersForUser(userId), requested);
    if (entry) { root = entry.mount; relativePath = entry.relPath; }
  }
  if (!list && !relativePath) throw new ApiHttpError(400, "invalid_workspace_path", "Choose a file inside this folder.");
  const workspace = { ...root, workspaceId: root.id };
  if (write && root.folder) await assertFolderAccess(userId, workspace, true);
  const publicPrefix = root.folder ? "folders/" + root.id : root.storagePrefix;
  const key = root.storagePrefix + "/" + relativePath;
  return { workspace, requested, relativePath, key, publicKey: publicPrefix + "/" + relativePath };
}

workspaceRoutes.get("/api/workspaces", async (c) => {
  const user = await requireUser(c);
  return c.json({ workspaces: await listEnrichedWorkspaces(user.id) });
});

workspaceRoutes.post("/api/workspaces", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, createWorkspaceSchema);
  return c.json(await createWorkspace(user.id, body), 201);
});

workspaceRoutes.get("/api/workspaces/:id/folders", async (c) => {
  const user = await requireUser(c);
  c.header("Cache-Control", "private, no-store");
  return c.json({ folder: await getOwnedFolder(user.id, c.req.param("id"), c.req.query("path") ?? "") });
});

workspaceRoutes.post("/api/workspaces/:id/folders", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, FolderSourceSchema);
  return c.json(await ensureFolder(user.id, c.req.param("id"), body.path));
});

workspaceRoutes.patch("/api/workspaces/:id/folders", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, MoveFolderSchema);
  return c.json(await moveFolder(user.id, c.req.param("id"), body.path, body.to));
});

workspaceRoutes.delete("/api/workspaces/:id/folders", async (c) => {
  const user = await requireUser(c);
  return c.json(await deleteEmptyFolder(user.id, c.req.param("id"), c.req.query("path") ?? ""));
});

workspaceRoutes.put("/api/folders/:id/entry", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, FolderEntrySchema);
  return c.json(await setFolderEntry(user.id, c.req.param("id"), body.path));
});

workspaceRoutes.get("/api/workspaces/:id/files", async (c) => {
  const user = await requireUser(c);
  const path = (c.req.query("path") ?? "").trim();
  const { workspace, requested, relativePath, key, publicKey } = await fileTarget(user.id, c.req.param("id"), path, false, true);
  const query = c.req.query("q")?.trim().toLowerCase();
  const after = c.req.query("after");
  if (after !== undefined && !DirectoryAfterSchema.safeParse(after).success) {
    throw new ApiHttpError(400, "invalid_cursor", "Invalid directory cursor.");
  }
  const compact = c.req.query("compact") === "1";
  const limit = compact ? 999 : 500;
  const prefix = relativePath ? key : workspace.storagePrefix;
  // A recipient's search must not match private ancestor names in the object prefix.
  const [objects, tree] = await Promise.all([
    workspaceStorage.list(prefix, { query, limit: limit + 1, directory: { after, hideOffload: !relativePath } }),
    folderTree(workspace),
  ]);
  const entries = new Map<string, {
    name: string; path: string; type: "file" | "folder"; size: number; folderId?: string;
    updatedAt?: Date; lastModified?: Date; key?: string; etag?: string;
  }>();
  const child = (name: string) => requested ? requested + "/" + name : name;
  const personal = isDefaultWorkspace(workspace);
  if (personal && (!relativePath || relativePath === ".ovo")) {
    const name = relativePath ? "skills" : ".ovo";
    if (!query || name.includes(query)) entries.set(name, { name, path: child(name), type: "folder", size: 0 });
  }
  for (const object of objects) {
    if (!object.key.startsWith(prefix + "/")) continue;
    const remainder = object.key.slice(prefix.length + 1);
    if (!remainder || (!relativePath && isPlatformArtifact(remainder))) continue;
    if (query && !remainder.toLowerCase().includes(query)) continue;
    const name = remainder.split("/")[0];
    if (!name || entries.has(name) || (personal && !isHomeFile(child(name)))) continue;
    const file = name === remainder;
    entries.set(name, {
      name, path: child(name), type: file ? "file" : "folder", size: file ? object.size : 0,
      updatedAt: object.lastModified, lastModified: object.lastModified,
      ...(file && { key: (relativePath ? publicKey + "/" : publicKey) + name, etag: object.etag }),
    });

  }
  for (const item of folderChildren(tree, relativePath, isDefaultWorkspace(workspace))) {
    if (query && !item.name.toLowerCase().includes(query)) continue;
    if (item.folderId || !entries.has(item.name)) entries.set(item.name, { ...item, path: child(item.name) });
  }
  if (workspace.ownerUserId !== user.id) await assertFolderAccess(user.id, workspace);
  const cursor = (item: { name: string; type: string }) => item.name + (item.type === "folder" ? "/" : "");
  const start = after && Buffer.from(after);
  const sorted = [...entries.values()].map(item => ({ item, order: Buffer.from(cursor(item)) }))
    .filter(({ order }) => !start || order.compare(start) > 0)
    .sort((a, b) => a.order.compare(b.order));
  const files = sorted.slice(0, limit).map(({ item }) => item);
  const nextAfter = sorted.length > limit ? cursor(files.at(-1)!) : null;
  c.header("Cache-Control", "private, no-store");
  if (compact) {
    const visible = files.map(({ key: _key, lastModified: _modified, ...item }) => item);
    return c.json({ path: requested, entries: visible, nextAfter });
  }
  return c.json({ path: requested, entries: files, files, nextAfter });
});

const SAFE_INLINE_MIME: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  png: "image/png",
  webp: "image/webp",
  gif: "image/gif",
  pdf: "application/pdf",
};

function sendWorkspaceRawBody(c: Context, relPath: string, data: Uint8Array) {
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  const forceDownload = c.req.query("download") === "1";
  const inlineMime = SAFE_INLINE_MIME[ext];
  const mimeType = inlineMime ?? BINARY_MIME_BY_EXT[ext] ?? "application/octet-stream";
  const filename = (relPath.split("/").pop() ?? "file").replace(/[^A-Za-z0-9._-]/g, "_");
  c.header("Content-Type", mimeType);
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "private, no-store");
  if (!inlineMime || forceDownload) {
    c.header("Content-Disposition", `attachment; filename="${filename}"`);
  }
  return c.body(new Uint8Array(data));
}

workspaceRoutes.get("/api/attachments/raw", async (c) => {
  const user = await requireUser(c);
  const key = (c.req.query("key") ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!key || key.split("/").includes("..") || key.includes("\0")) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid attachment key");
  }
  const accessible = await listAccessibleWorkspacesForUser(user.id);
  const matched = accessible.find((ws) => key.startsWith((ws.folder ? "folders/" + ws.id : ws.storagePrefix) + "/"));
  if (!matched) throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Access denied");
  const relative = key.slice((matched.folder ? "folders/" + matched.id : matched.storagePrefix).length + 1);
  const data = await workspaceStorage.read(matched.storagePrefix + "/" + relative);
  if (matched.ownerUserId !== user.id) await assertFolderAccess(user.id, { ...matched, workspaceId: matched.id });
  if (!data) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  return sendWorkspaceRawBody(c, relative, data);
});

async function readFile(c: Context, id: string) {
  const user = await requireUser(c);
  const { workspace, requested, key } = await fileTarget(user.id, id, c.req.query("path") ?? "");
  const object = workspaceStorage.readWithMeta ? await workspaceStorage.readWithMeta(key) : { data: await workspaceStorage.read(key), etag: undefined };
  if (workspace.ownerUserId !== user.id) await assertFolderAccess(user.id, workspace);
  if (!object?.data) throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  c.header("Cache-Control", "private, no-store");
  if (object.etag) c.header("ETag", '"' + object.etag + '"');
  return { relativePath: requested, data: object.data, etag: object.etag };
}

workspaceRoutes.get("/api/workspaces/:id/files/raw", async (c) => {
  const { relativePath, data } = await readFile(c, c.req.param("id"));
  return sendWorkspaceRawBody(c, relativePath, data);
});

workspaceRoutes.get("/api/workspaces/:id/files/content", async (c) => {
  const { relativePath, data, etag } = await readFile(c, c.req.param("id"));
  const ext = relativePath.split(".").pop()?.toLowerCase() ?? "";
  const imageMime = detectImageMime(relativePath, data);
  const knownBinaryMime = BINARY_MIME_BY_EXT[ext];
  if (imageMime || knownBinaryMime || isBinaryBuffer(data)) {
    return c.json({
      path: relativePath,
      size: data.byteLength, etag,
      mimeType: imageMime ?? knownBinaryMime ?? "application/octet-stream",
      binary: true,
      content: "",
    });
  }
  return c.json({
    path: relativePath,
    size: data.byteLength, etag,
    content: data.toString("utf8"),
  });
});

workspaceRoutes.post("/api/workspaces/:id/files/presign", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const body = await parseJsonBody(c, presignFileSchema);
  const { workspace, key, relativePath } = await fileTarget(user.id, id, body.path);
  if (workspace.folder) throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "A shared folder cannot issue download links.");
  if (body.confirmed !== true) {
    return c.json(
      {
        error: {
          code: "confirmation_required",
          message: "Sharing a workspace file requires explicit user confirmation (confirmed: true)",
        },
      },
      403,
    );
  }
  if (typeof workspaceStorage.presignGet !== "function") {
    return c.json(
      {
        error: {
          code: "presign_not_supported",
          message: "The configured workspace storage does not support presigned GET URLs",
        },
      },
      501,
    );
  }
  if (!(await workspaceStorage.exists(key))) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  const url = await workspaceStorage.presignGet(key, WORKSPACE_PRESIGN_TTL_SECONDS);
  return c.json({
    url,
    path: relativePath,
    storageKey: key,
    expiresInSeconds: WORKSPACE_PRESIGN_TTL_SECONDS,
    expiresAt: new Date(Date.now() + WORKSPACE_PRESIGN_TTL_SECONDS * 1000).toISOString(),
  });
});

export function filePrecondition(match?: string, absent?: string, deleting = false) {
  if (match === undefined && absent === undefined) return undefined;
  if (match === undefined && absent === "*" && !deleting) return null;
  if (!absent && match && /^(?:"[a-zA-Z0-9._:+/-]+"|[a-zA-Z0-9._:+/-]+)$/.test(match)) {
    return match.replace(/^"|"$/g, "");
  }
  throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Use one strong ETag in If-Match or If-None-Match: * for a new file.");
}

async function mutateFile(c: Context, id: string, deleting: boolean) {
  const user = await requireUser(c);
  const { workspace, key, requested, relativePath, publicKey } = await fileTarget(user.id, id, c.req.query("path") ?? "", true);
  const expected = filePrecondition(c.req.header("if-match"), c.req.header("if-none-match"), deleting);
  const contentType = c.req.header("content-type") ?? "application/octet-stream";
  const buffer = deleting ? null : await readBoundedBody(c.req.raw, MAX_UPLOAD_BYTES);
  const etag = await withWorkspaceMutation(workspace.ownerUserId, async usage => {
    await assertFolderWrite(user.id, workspace, relativePath);
    const conflict = new ApiHttpError(412, "precondition_failed", "This file changed. Refresh to see the current version.");
    if (expected !== undefined && workspaceStorage.head) {
      const current = await workspaceStorage.head(key);
      if (expected === null ? current !== null : expected !== current?.etag) throw conflict;
    }
    let written: string | undefined;
    try {
      if (buffer) {
        await assertWorkspaceQuota({
          ownerUserId: workspace.ownerUserId, storage: workspaceStorage, newBytes: buffer.byteLength, existingKey: key, usage,
        });
        if (workspaceStorage.writeWithMeta) {
          written = (await workspaceStorage.writeWithMeta(key, buffer, contentType, expected)).etag;
        } else await workspaceStorage.write(key, buffer, contentType);
      } else await workspaceStorage.delete(key, expected ?? undefined);
    } catch (error) {
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (status === 412 || status === 409) throw conflict;
      throw error;
    }
    await invalidateWorkspaceArchive(workspace.storagePrefix);
    const base = defaultWorkspacePrefix(workspace.ownerUserId);
    if (key.startsWith(base + "/") && shouldInvalidateSkillsForPath(key.slice(base.length + 1))) {
      await invalidateSkillsIndex(workspace.ownerUserId, workspaceStorage, base);
    }
    return written;
  });
  if (etag) c.header("ETag", '"' + etag + '"');
  return c.json(buffer ? { ok: true, path: requested, storageKey: publicKey, size: buffer.byteLength, etag } : { ok: true });
}

workspaceRoutes.put("/api/workspaces/:id/files/content", (c) => mutateFile(c, c.req.param("id"), false));
workspaceRoutes.delete("/api/workspaces/:id/files", (c) => mutateFile(c, c.req.param("id"), true));

workspaceRoutes.delete("/api/workspaces/:id", async (c) => {
  const user = await requireUser(c);
  await deleteWorkspace(user.id, c.req.param("id"));
  return c.json({ ok: true });
});

workspaceRoutes.post("/api/workspaces/:id/transfer", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const body = await parseJsonBody(c, transferWorkspaceSchema);
  if (body.targetUserId === user.id) {
    throw new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      "Cannot transfer ownership to yourself",
    );
  }
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.id, id), eq(workspaces.ownerUserId, user.id)))
    .limit(1);
  if (!workspace) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Workspace not found");
  }
  if (isDefaultWorkspace(workspace)) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "The Default workspace cannot be transferred",
    );
  }
  const target = await resolveOrgPeerTransferTarget(user.id, body.targetUserId);
  const { updated, folders } = await withOwnerLocks([user.id, target.id], async () => {
    const objects = await workspaceStorage.list(workspace.storagePrefix, { limit: Number.MAX_SAFE_INTEGER });
    await assertWorkspaceQuota({
      ownerUserId: target.id, storage: workspaceStorage, newBytes: objects.reduce((sum, obj) => sum + obj.size, 0),
    });
    return db.transaction(async (tx) => {
      const [updated] = await tx.update(workspaces).set({ ownerUserId: target.id, updatedAt: new Date() })
        .where(and(eq(workspaces.id, id), eq(workspaces.ownerUserId, user.id))).returning();
      if (!updated) throw new ApiHttpError(409, ErrorCodes.CONFLICT, "Workspace was already transferred");
      await transferResourceSharesOwnerInTx(tx, "workspace", id, target.id);
      const folders = await tx.select({ id: sharedFolders.id }).from(sharedFolders).where(eq(sharedFolders.workspaceId, id));
      for (const folder of folders) {
        await transferResourceSharesOwnerInTx(tx, "folder", folder.id, target.id);
        await tx.delete(folderEntries).where(and(eq(folderEntries.folderId, folder.id), eq(folderEntries.userId, target.id)));
        await tx.update(sharedFolders).set({ version: crypto.randomUUID() }).where(eq(sharedFolders.id, folder.id));
      }
      return { updated, folders };
    });
  });
  await evictSandboxesForWorkspace(id);
  await Promise.all(folders.map((folder) => evictSandboxesForWorkspace(folder.id)));
  return c.json({
    ...updated,
    ownerName: target.name || target.email,
    isDefault: false,
    shareable: true,
  });
});
