import { Hono, type Context } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes, detectImageMime, isBinaryBuffer } from "@helloovo/shared";
import { db } from "../db/index.js";
import { workspaces } from "../db/schema.js";
import {
  assertResourceAccess,
  listAccessibleWorkspacesForUser,
} from "../security/access.js";
import {
  resolveOrgPeerTransferTarget,
  transferResourceSharesOwnerInTx,
} from "../security/ownership-transfer.js";
import { sanitizeStorageKey, workspaceStorage } from "../storage/index.js";
import { isDefaultWorkspace } from "../workspaces/default.js";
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
import { assertWorkspaceQuota } from "../storage/quota.js";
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
  rawPath: string,
): { key: string; relativePath: string } {
  const raw = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!raw || raw.includes("\0")) {
    throw new ApiHttpError(400, "invalid_workspace_path", "path is required");
  }
  const normalizedRel = raw.replace(/\\/g, "/").replace(/^\/+/, "");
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
    throw Object.assign(new Error(`Upload exceeds ${maxBytes} bytes limit`), {
      status: 413,
      code: "payload_too_large",
    });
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
      throw Object.assign(new Error(`Upload exceeds ${maxBytes} bytes limit`), {
        status: 413,
        code: "payload_too_large",
      });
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

workspaceRoutes.get("/api/workspaces", async (c) => {
  const user = await requireUser(c);
  return c.json({ workspaces: await listEnrichedWorkspaces(user.id) });
});

workspaceRoutes.post("/api/workspaces", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, createWorkspaceSchema);
  return c.json(await createWorkspace(user.id, body), 201);
});

workspaceRoutes.get("/api/workspaces/:id/files", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "viewer");
  const workspace = await loadWorkspaceOrThrow(id);
  const rawPath = (c.req.query("path") ?? "").trim();
  const subPath = rawPath
    ? resolveWorkspacePresignKey(workspace.storagePrefix, rawPath).relativePath.replace(/\/+$/, "")
    : "";
  const query = c.req.query("q")?.trim().toLowerCase() || undefined;
  const prefix = subPath
    ? `${workspace.storagePrefix}/${subPath}`
    : workspace.storagePrefix;
  const objects = await workspaceStorage.list(prefix, { query, limit: 500 });
  const rootPrefix = `${workspace.storagePrefix}/`;
  const folderPrefix = subPath ? `${subPath}/` : "";
  const entryMap = new Map<
    string,
    {
      name: string;
      path: string;
      type: "file" | "folder";
      size: number;
      updatedAt?: Date;
      lastModified?: Date;
      key?: string;
    }
  >();
  for (const object of objects) {
    const rel = object.key.startsWith(rootPrefix)
      ? object.key.slice(rootPrefix.length)
      : object.key;
    if (!rel || (folderPrefix && !rel.startsWith(folderPrefix))) continue;
    // Hide internal offload spill files from the root listing unless browsing them explicitly.
    if (!subPath && rel.startsWith(".offload/")) continue;
    const remainder = folderPrefix ? rel.slice(folderPrefix.length) : rel;
    if (!remainder) continue;
    const slashIdx = remainder.indexOf("/");
    if (slashIdx !== -1) {
      const folderName = remainder.slice(0, slashIdx);
      if (!folderName) continue;
      const folderPath = subPath ? `${subPath}/${folderName}` : folderName;
      if (!entryMap.has(folderPath)) {
        entryMap.set(folderPath, {
          name: folderName,
          path: folderPath,
          type: "folder",
          size: 0,
          updatedAt: object.lastModified,
          lastModified: object.lastModified,
        });
      }
    } else {
      entryMap.set(rel, {
        name: remainder,
        path: rel,
        key: object.key,
        type: "file",
        size: object.size,
        updatedAt: object.lastModified,
        lastModified: object.lastModified,
      });
    }
  }
  const entries = Array.from(entryMap.values());
  return c.json({ path: subPath, entries, files: entries });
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
  c.header("Cache-Control", "private, max-age=86400");
  if (!inlineMime || forceDownload) {
    c.header("Content-Disposition", `attachment; filename="${filename}"`);
  }
  return c.body(new Uint8Array(data));
}

workspaceRoutes.get("/api/attachments/raw", async (c) => {
  const user = await requireUser(c);
  const key = (c.req.query("key") ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!key || key.includes("..") || key.includes("\0")) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid attachment key");
  }
  const accessible = await listAccessibleWorkspacesForUser(user.id);
  const matched = accessible.find((ws) => key.startsWith(`${ws.storagePrefix}/`));
  if (!matched) {
    throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Access denied");
  }
  const data = await workspaceStorage.read(key);
  if (!data) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  return sendWorkspaceRawBody(c, key.slice(matched.storagePrefix.length + 1), data);
});

workspaceRoutes.get("/api/workspaces/:id/files/raw", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "viewer");
  const workspace = await loadWorkspaceOrThrow(id);
  const { key, relativePath } = resolveWorkspacePresignKey(
    workspace.storagePrefix,
    c.req.query("path") ?? "",
  );
  const data = await workspaceStorage.read(key);
  if (!data) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  return sendWorkspaceRawBody(c, relativePath, data);
});

workspaceRoutes.get("/api/workspaces/:id/files/content", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "viewer");
  const workspace = await loadWorkspaceOrThrow(id);
  const { key, relativePath } = resolveWorkspacePresignKey(
    workspace.storagePrefix,
    c.req.query("path") ?? "",
  );
  const data = await workspaceStorage.read(key);
  if (!data) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  const ext = relativePath.split(".").pop()?.toLowerCase() ?? "";
  const imageMime = detectImageMime(relativePath, data);
  const knownBinaryMime = BINARY_MIME_BY_EXT[ext];
  if (imageMime || knownBinaryMime || isBinaryBuffer(data)) {
    return c.json({
      path: relativePath,
      size: data.byteLength,
      mimeType: imageMime ?? knownBinaryMime ?? "application/octet-stream",
      binary: true,
      content: "",
    });
  }
  return c.json({
    path: relativePath,
    size: data.byteLength,
    content: data.toString("utf8"),
  });
});

workspaceRoutes.post("/api/workspaces/:id/files/presign", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const body = await parseJsonBody(c, presignFileSchema);
  await assertResourceAccess(user.id, "workspace", id, "viewer");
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
  const workspace = await loadWorkspaceOrThrow(id);
  const { key, relativePath } = resolveWorkspacePresignKey(workspace.storagePrefix, body.path);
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

workspaceRoutes.put("/api/workspaces/:id/files/content", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "editor");
  const workspace = await loadWorkspaceOrThrow(id);
  const { key, relativePath } = resolveWorkspacePresignKey(
    workspace.storagePrefix,
    c.req.query("path") ?? "",
  );
  const contentType = c.req.header("content-type") ?? "application/octet-stream";
  const buffer = await readBoundedBody(c.req.raw, MAX_UPLOAD_BYTES);
  await assertWorkspaceQuota({
    ownerUserId: workspace.ownerUserId,
    storage: workspaceStorage,
    newBytes: buffer.byteLength,
    existingKey: key,
  });
  await workspaceStorage.write(key, buffer, contentType);
  await invalidateWorkspaceArchive(workspace.storagePrefix).catch(() => undefined);
  if (isDefaultWorkspace(workspace) && shouldInvalidateSkillsForPath(relativePath)) {
    await invalidateSkillsIndex(user.id, workspaceStorage, workspace.storagePrefix);
  }
  await evictSandboxesForWorkspace(id);
  return c.json({ ok: true, path: relativePath, storageKey: key, size: buffer.byteLength });
});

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
  const objects = await workspaceStorage.list(workspace.storagePrefix, {
    limit: Number.MAX_SAFE_INTEGER,
  });
  const wsBytes = objects.reduce((sum, obj) => sum + obj.size, 0);
  await assertWorkspaceQuota({
    ownerUserId: target.id,
    storage: workspaceStorage,
    newBytes: wsBytes,
  });
  const updated = await db.transaction(async (tx) => {
    const [row] = await tx
      .update(workspaces)
      .set({ ownerUserId: target.id, updatedAt: new Date() })
      .where(and(eq(workspaces.id, id), eq(workspaces.ownerUserId, user.id)))
      .returning();
    if (!row) return undefined;
    await transferResourceSharesOwnerInTx(tx, "workspace", id, target.id);
    return row;
  });
  if (!updated) {
    throw new ApiHttpError(409, ErrorCodes.CONFLICT, "Workspace was already transferred");
  }
  await evictSandboxesForWorkspace(id);
  return c.json({
    ...updated,
    ownerName: target.name || target.email,
    isDefault: false,
    shareable: true,
  });
});

workspaceRoutes.delete("/api/workspaces/:id/files", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "editor");
  const workspace = await loadWorkspaceOrThrow(id);
  const { key, relativePath } = resolveWorkspacePresignKey(
    workspace.storagePrefix,
    c.req.query("path") ?? "",
  );
  await workspaceStorage.delete(key);
  await invalidateWorkspaceArchive(workspace.storagePrefix).catch(() => undefined);
  if (isDefaultWorkspace(workspace) && shouldInvalidateSkillsForPath(relativePath)) {
    await invalidateSkillsIndex(user.id, workspaceStorage, workspace.storagePrefix);
  }
  await evictSandboxesForWorkspace(id);
  return c.json({ ok: true });
});
