import { CLOUD_HOME, parseCloudPath, isHomeFile, SKILLS_DIR } from "@helloovo/shared";
import { isUtf8 } from "node:buffer";
import { getRedisClient } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import { assertWorkspaceQuota, withWorkspaceMutation } from "../storage/quota.js";
import { sanitizeStorageKey } from "../storage/index.js";
import { assertFolderWrite, resolveFolderEntry, type FileRoot } from "../workspaces/folder-access.js";
import { applySmartEdit } from "./edit-format.js";
import type { ToolContext } from "./tools.js";
import { invalidateWorkspaceArchive } from "./workspace-archive-cache.js";

export function normalizeCloudWorkspacePath(rawPath: string): string {
  const path = parseCloudPath(rawPath);
  if (path === null || path.startsWith("/")) throw new Error("Choose a path inside your home.");
  return path;
}

export interface ResolvedCloudWorkspace extends FileRoot {
  mountPath: string;
  isDefault: boolean;
  writable: boolean;
  relPath: string;
  displayPath: string;
}

const invalidPath = { ok: false as const, code: "invalid_path", message: "Invalid workspace path" };

export function resolveCloudWorkspaceTarget(
  ctx: Pick<ToolContext, "workspaceId" | "workspacePrefix" | "userId" | "mountedWorkspaces">,
  rawPath: string,
) {
  const mounts = ctx.mountedWorkspaces ?? [];
  const expanded = parseCloudPath(rawPath);
  if (expanded === null) return invalidPath;
  const absolute = expanded.startsWith("/");
  const mount = absolute
    ? mounts.find(m => !m.isDefault && (expanded === m.mountPath || expanded.startsWith(m.mountPath + "/")))
    : mounts.find(m => m.isDefault);
  if (absolute && !mount) {
    const paths = mounts.map(m => m.mountPath + (m.writable ? " (rw)" : " (ro)")).join(", ");
    return { ok: false as const, code: "workspace_not_found",
      message: "Choose the home directory or an authorized folder. Available paths: " + (paths || CLOUD_HOME) };
  }
  const root = mount ?? {
    workspaceId: ctx.workspaceId, ownerUserId: ctx.userId, isDefault: true,
    storagePrefix: ctx.workspacePrefix, mountPath: CLOUD_HOME, writable: true,
  };
  const rel = absolute ? expanded.slice(root.mountPath.length + 1) : expanded;
  if (root.isDefault && rel && rel !== ".ovo" && rel !== SKILLS_DIR && !isHomeFile(rel)) return invalidPath;
  const entry = root.isDefault && resolveFolderEntry(mounts, rel);
  const target: ResolvedCloudWorkspace = {
    ...(entry ? entry.mount : root),
    relPath: entry ? entry.relPath : rel,
    displayPath: root.isDefault ? rel : root.mountPath + (rel ? "/" + rel : ""),
  };
  return { ok: true as const, target };
}

export function targetKey(target: ResolvedCloudWorkspace, relative = target.relPath): string {
  return target.storagePrefix + "/" + sanitizeStorageKey(relative);
}

function revisionKey(ctx: Pick<ToolContext, "runId" | "userId">, key: string) {
  return "ovo:files:read:" + sha256Hex(JSON.stringify([ctx.userId, ctx.runId, key]));
}

export async function rememberRead(ctx: ToolContext, key: string, data: Buffer | string,
  correction?: { key: string; path: string }) {
  const redis = getRedisClient();
  if (correction) await redis.set(revisionKey(ctx, correction.key), "use:" + correction.path, "EX", 86400);
  await redis.set(revisionKey(ctx, key), sha256Hex(data), "EX", 86400);
}

function fail(code: string, message: string) {
  return { ok: false as const, error: { code, message } };
}

export async function changeTextFile(
  ctx: ToolContext, filePath: string,
  mutation: { content: string } | { oldText: string; newText: string; replaceAll: boolean },
) {
  const resolved = resolveCloudWorkspaceTarget(ctx, filePath);
  if (!resolved.ok) return fail(resolved.code, resolved.message);
  const target = resolved.target;
  const { ownerUserId, storagePrefix, relPath, displayPath } = target;
  if (!target.writable) return fail("read_only_workspace", "This folder is read-only.");
  if (!relPath || (target.isDefault && !isHomeFile(relPath))) return fail(invalidPath.code, invalidPath.message);
  const key = targetKey(target);
  const result = await withWorkspaceMutation(ownerUserId, async () => {
    if (ctx.computer || target.folder) await assertFolderWrite(ctx.userId, target, relPath);
    const data = await ctx.storage.read(key);
    if (data && !isUtf8(data)) return fail("invalid_utf8", "File is not valid UTF-8 and was left unchanged: " + filePath);
    const previous = await getRedisClient().get(revisionKey(ctx, key));
    if (previous?.startsWith("use:")) {
      return fail("path_mismatch", "The last read matched a different spelling. Use the exact path: " + previous.slice(4));
    }
    if (previous && (!data || sha256Hex(data) !== previous)) {
      return fail("conflict", "The file changed after your last read. Read it again before saving.");
    }
    let content: string;
    let replacements: number | undefined;
    if ("content" in mutation) {
      content = data?.toString("utf8", 0, 3) === "\uFEFF"
        ? "\uFEFF" + mutation.content.replace(/^\uFEFF/, "") : mutation.content;
    } else {
      if (!data) return fail("not_found", "File not found: " + filePath);
      const edit = applySmartEdit(data.toString("utf8"), mutation.oldText, mutation.newText, filePath,
        { replaceAll: mutation.replaceAll });
      if (!edit.ok) return fail(edit.code, edit.message);
      content = edit.updated;
      replacements = edit.replacements;
    }
    const bytes = Buffer.byteLength(content);
    await assertWorkspaceQuota({ ownerUserId, storage: ctx.storage, newBytes: bytes, existingKey: key });
    await ctx.storage.write(key, content, "text/plain");
    await invalidateWorkspaceArchive(storagePrefix);
    await rememberRead(ctx, key, content);
    return { ok: true as const, content, bytes, replacements };
  });
  if (!result.ok) return result;
  // Mirroring takes the sandbox sync lock, so release the storage lock first.
  if (target.isDefault && shouldInvalidateSkillsForPath(relPath)) {
    await invalidateSkillsIndex(ctx.userId, ctx.storage, storagePrefix);
  }
  await ctx.onCloudFileWrite?.(relPath, result.content, storagePrefix)
    .catch((err) => console.warn("[tools] failed to mirror saved file", err));
  return { ok: true, path: displayPath, ...("content" in mutation ? { bytes: result.bytes }
    : { replaced: true, ...(mutation.replaceAll && { replacements: result.replacements }) }) };
}

/** Agent artifacts share the private file quota. Group tasks have no personal drive. */
export async function saveToolArtifact(
  ctx: Pick<ToolContext, "storage" | "workspacePrefix" | "computer">,
  relative: string, value: string | Buffer, mime = "text/plain",
) {
  const { computer, storage, workspacePrefix } = ctx;
  const key = workspacePrefix + "/" + sanitizeStorageKey(relative);
  if (!computer) return storage.write(key, value, mime);
  if (computer.audience === "group") throw new Error("No private files in a group");
  return withWorkspaceMutation(computer.userId, async () => {
    await assertFolderWrite(computer.userId, {
      workspaceId: computer.workspaceId, ownerUserId: computer.userId, storagePrefix: workspacePrefix,
    }, relative);
    await assertWorkspaceQuota({ ownerUserId: computer.userId, storage, newBytes: Buffer.byteLength(value), existingKey: key });
    await storage.write(key, value, mime);
    await invalidateWorkspaceArchive(workspacePrefix);
  });
}
