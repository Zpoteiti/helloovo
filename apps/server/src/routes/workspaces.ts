import { Hono, type Context } from "hono";
import { and, eq, inArray, or } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes, detectImageMime, isBinaryBuffer } from "@helloovo/shared";
import { db } from "../db/index.js";
import { members, resourceShares, workspaces } from "../db/schema.js";
import {
  assertResourceAccess,
  listAccessibleWorkspacesForUser,
  loadAccessContext,
} from "../security/access.js";
import { sanitizeStorageKey, workspaceStorage } from "../storage/index.js";
import {
  getOrCreateDefaultWorkspace,
  isDefaultWorkspace,
} from "../workspaces/default.js";
import {
  invalidateSkillsIndex,
  shouldInvalidateSkillsForPath,
} from "../skills/registry.js";
import { evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import {
  deleteWorkspaceArchiveCache,
  invalidateWorkspaceArchive,
} from "../agent/workspace-archive-cache.js";
import { assertWorkspaceQuota } from "../storage/quota.js";
import { ApiHttpError, handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const workspaceRoutes = new Hono();
workspaceRoutes.onError((error, c) => handleRouteError(c, error));

const createWorkspaceSchema = z.object({
  name: z.string().min(1).max(120),
  orgId: z.string().min(1).optional(),
});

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

function workspacePrefix(row: typeof workspaces.$inferSelect): string {
  return row.storagePrefix;
}

workspaceRoutes.get("/api/workspaces", async (c) => {
  const user = await requireUser(c);
  await getOrCreateDefaultWorkspace(user.id);
  const ctx = await loadAccessContext(user.id);
  const targetConditions = [
    and(eq(resourceShares.targetType, "user"), eq(resourceShares.targetId, user.id)),
  ];
  if (ctx.orgIds.length > 0) {
    targetConditions.push(
      and(eq(resourceShares.targetType, "org"), inArray(resourceShares.targetId, ctx.orgIds)),
    );
  }
  if (ctx.groupIds.length > 0) {
    targetConditions.push(
      and(eq(resourceShares.targetType, "org_group"), inArray(resourceShares.targetId, ctx.groupIds)),
    );
  }
  const shares = await db
    .select({ resourceId: resourceShares.resourceId })
    .from(resourceShares)
    .where(and(eq(resourceShares.resourceType, "workspace"), or(...targetConditions)));
  const sharedIds = shares.map((row) => row.resourceId);
  const conditions = [eq(workspaces.ownerUserId, user.id)];
  if (ctx.orgIds.length > 0) conditions.push(inArray(workspaces.orgId, ctx.orgIds));
  if (sharedIds.length > 0) conditions.push(inArray(workspaces.id, sharedIds));
  const rows = await db
    .select()
    .from(workspaces)
    .where(conditions.length === 1 ? conditions[0] : or(...conditions));
  const enriched = rows
    .map((row) => {
      const isDefault = isDefaultWorkspace(row);
      return {
        ...row,
        isDefault,
        shareable: !isDefault,
      };
    })
    .sort((a, b) => {
      if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
      return a.createdAt.getTime() - b.createdAt.getTime();
    });
  return c.json({ workspaces: enriched });
});

workspaceRoutes.post("/api/workspaces", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, createWorkspaceSchema);
  if (body.orgId) {
    const [member] = await db
      .select({ id: members.id })
      .from(members)
      .where(and(eq(members.userId, user.id), eq(members.organizationId, body.orgId)))
      .limit(1);
    if (!member) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Not a member of that organization");
    }
  }
  const id = crypto.randomUUID();
  const [created] = await db
    .insert(workspaces)
    .values({
      id,
      ownerUserId: body.orgId ? null : user.id,
      orgId: body.orgId ?? null,
      name: body.name,
      storagePrefix: `workspaces/${id}`,
    })
    .returning();
  return c.json(created, 201);
});

workspaceRoutes.get("/api/workspaces/:id/files", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "viewer");
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  if (!workspace) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Workspace not found");
  }
  const subPath = (c.req.query("path") ?? "").replace(/^\/+|\/+$/g, "");
  const query = c.req.query("q")?.trim().toLowerCase() || undefined;
  const prefix = subPath
    ? `${workspacePrefix(workspace)}/${subPath}`
    : workspacePrefix(workspace);
  const objects = await workspaceStorage.list(prefix, { query, limit: 500 });
  const rootPrefix = `${workspacePrefix(workspace)}/`;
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

function sendWorkspaceRawBody(
  c: Context,
  relPath: string,
  data: Uint8Array,
) {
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
  const relPath = key.slice(matched.storagePrefix.length + 1);
  return sendWorkspaceRawBody(c, relPath, data);
});

workspaceRoutes.get("/api/workspaces/:id/files/raw", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "viewer");
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  const relPath = (c.req.query("path") ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!workspace || !relPath || relPath.includes("..") || relPath.includes("\0")) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid path");
  }
  const key = `${workspace.storagePrefix}/${relPath}`;
  const data = await workspaceStorage.read(key);
  if (!data) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  return sendWorkspaceRawBody(c, relPath, data);
});

workspaceRoutes.get("/api/workspaces/:id/files/content", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "viewer");
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  const relPath = (c.req.query("path") ?? "").replace(/\\/g, "/").replace(/^\/+/, "");
  if (!workspace || !relPath || relPath.includes("..") || relPath.includes("\0")) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "path is required");
  }
  const key = `${workspace.storagePrefix}/${relPath}`;
  const data = await workspaceStorage.read(key);
  if (!data) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "File not found");
  }
  const ext = relPath.split(".").pop()?.toLowerCase() ?? "";
  const imageMime = detectImageMime(relPath, data);
  const knownBinaryMime = BINARY_MIME_BY_EXT[ext];
  if (imageMime || knownBinaryMime || isBinaryBuffer(data)) {
    return c.json({
      path: relPath,
      size: data.byteLength,
      mimeType: imageMime ?? knownBinaryMime ?? "application/octet-stream",
      binary: true,
      content: "",
    });
  }
  return c.json({
    path: relPath,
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
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  if (!workspace) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Workspace not found");
  }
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
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  const relPath = (c.req.query("path") ?? "").replace(/^\/+/, "");
  if (!workspace || !relPath) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "path is required");
  }
  const contentType = c.req.header("content-type") ?? "application/octet-stream";
  const buffer = await readBoundedBody(c.req.raw, MAX_UPLOAD_BYTES);
  const key = `${workspace.storagePrefix}/${relPath}`;
  if (workspace.ownerUserId) {
    await assertWorkspaceQuota({
      ownerUserId: workspace.ownerUserId,
      storage: workspaceStorage,
      newBytes: buffer.byteLength,
      existingKey: key,
    });
  }
  await workspaceStorage.write(key, buffer, contentType);
  await invalidateWorkspaceArchive(workspace.storagePrefix).catch(() => undefined);
  if (isDefaultWorkspace(workspace) && shouldInvalidateSkillsForPath(relPath)) {
    await invalidateSkillsIndex(user.id, workspaceStorage, workspace.storagePrefix);
  }
  await evictSandboxesForWorkspace(id);
  return c.json({ ok: true, path: relPath, storageKey: key, size: buffer.byteLength });
});

workspaceRoutes.delete("/api/workspaces/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "admin");
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  if (!workspace) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Workspace not found");
  }
  if (isDefaultWorkspace(workspace)) {
    return c.json(
      { error: { code: ErrorCodes.FORBIDDEN, message: "The Default workspace cannot be deleted" } },
      403,
    );
  }
  // Remove all objects under this workspace prefix best-effort before deleting DB record.
  for (;;) {
    const objects = await workspaceStorage.list(workspace.storagePrefix, { limit: 1000 });
    if (objects.length === 0) break;
    for (const obj of objects) {
      await workspaceStorage.delete(obj.key).catch(() => undefined);
    }
    if (objects.length < 1000) break;
  }
  await deleteWorkspaceArchiveCache(workspace.storagePrefix, workspaceStorage).catch(() => undefined);
  await db
    .delete(resourceShares)
    .where(
      and(
        eq(resourceShares.resourceType, "workspace"),
        eq(resourceShares.resourceId, id),
      ),
    );
  await db.delete(workspaces).where(eq(workspaces.id, id));
  await evictSandboxesForWorkspace(id);
  return c.json({ ok: true });
});

workspaceRoutes.delete("/api/workspaces/:id/files", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  await assertResourceAccess(user.id, "workspace", id, "editor");
  const [workspace] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, id))
    .limit(1);
  const relPath = (c.req.query("path") ?? "").replace(/^\/+/, "");
  if (!workspace || !relPath) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "path is required");
  }
  await workspaceStorage.delete(`${workspace.storagePrefix}/${relPath}`);
  await invalidateWorkspaceArchive(workspace.storagePrefix).catch(() => undefined);
  if (isDefaultWorkspace(workspace) && shouldInvalidateSkillsForPath(relPath)) {
    await invalidateSkillsIndex(user.id, workspaceStorage, workspace.storagePrefix);
  }
  await evictSandboxesForWorkspace(id);
  return c.json({ ok: true });
});
