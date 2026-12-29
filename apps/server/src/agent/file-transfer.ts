import path from "node:path";
import { isReservedCloudTarget } from "@helloovo/shared";
import {
  TRANSFER_MAX_FILES,
  TRANSFER_MAX_FILE_BYTES,
  TRANSFER_MAX_TOTAL_BYTES,
  issueTransferTicketAsync,
  type TransferTicketInput,
} from "../mcp/transfer-tickets.js";
import {
  callDeviceTool,
  createAmbiguousDeviceError,
  resolveConnectedDevice,
  unwrapMcpJsonResult,
} from "../mcp/device-gateway.js";
import { listAccessibleDeviceIds } from "../security/access.js";
import {
  invalidateSkillsIndex,
  shouldInvalidateSkillsForPath,
} from "../skills/registry.js";
import { sanitizeStorageKey, type WorkspaceStorage } from "../storage/index.js";
import { assertWorkspaceQuota } from "../storage/quota.js";
import { invalidateWorkspaceArchive } from "./workspace-archive-cache.js";

export interface FileTransferInput {
  src_device: string;
  src_path: string;
  dst_device: string;
  dst_path: string;
  mode?: "copy" | "move";
  overwrite?: boolean;
}

export interface FileTransferResult {
  ok: true;
  src_device: string;
  src_path: string;
  dst_device: string;
  dst_path: string;
  kind: "file" | "dir";
  mode: "copy" | "move";
  transferredFiles: number;
  transferredBytes: number;
}

function normalizeRel(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.includes("\0") || cleaned.split("/").some((s) => s === "..")) {
    throw Object.assign(new Error(`Invalid path: ${raw}`), { code: "invalid_path" });
  }
  return cleaned;
}

interface CloudSourcePlan {
  kind: "file" | "dir";
  files: Array<{ relPath: string; key: string; size: number }>;
  totalBytes: number;
}

async function inspectCloudSource(
  storage: Pick<WorkspaceStorage, "list" | "read" | "exists">,
  workspacePrefix: string,
  rel: string,
): Promise<CloudSourcePlan> {
  const directKey = sanitizeStorageKey(`${workspacePrefix}/${rel}`);
  if (await storage.exists(directKey)) {
    const data = await storage.read(directKey);
    const size = data?.byteLength ?? 0;
    if (size > TRANSFER_MAX_FILE_BYTES) {
      throw Object.assign(
        new Error(`File exceeds ${TRANSFER_MAX_FILE_BYTES} bytes limit: ${rel}`),
        { code: "file_too_large" },
      );
    }
    return {
      kind: "file",
      files: [{ relPath: path.posix.basename(rel), key: directKey, size }],
      totalBytes: size,
    };
  }
  const objects = await storage.list(directKey, { limit: TRANSFER_MAX_FILES + 1 });
  if (objects.length === 0) {
    throw Object.assign(new Error(`Source not found in cloud workspace: ${rel}`), {
      code: "not_found",
    });
  }
  if (objects.length > TRANSFER_MAX_FILES) {
    throw Object.assign(new Error(`Transfer exceeds ${TRANSFER_MAX_FILES} files limit`), {
      code: "too_many_files",
    });
  }
  const prefixSlash = `${directKey}/`;
  let totalBytes = 0;
  const files: CloudSourcePlan["files"] = [];
  for (const obj of objects) {
    if (!obj.key.startsWith(prefixSlash)) continue;
    const childRel = obj.key.slice(prefixSlash.length);
    if (!childRel || childRel === "skills/.index.json") continue;
    if (obj.size > TRANSFER_MAX_FILE_BYTES) {
      throw Object.assign(
        new Error(`File exceeds ${TRANSFER_MAX_FILE_BYTES} bytes limit: ${childRel}`),
        { code: "file_too_large" },
      );
    }
    totalBytes += obj.size;
    if (totalBytes > TRANSFER_MAX_TOTAL_BYTES) {
      throw Object.assign(
        new Error(`Transfer exceeds ${TRANSFER_MAX_TOTAL_BYTES} bytes total limit`),
        { code: "transfer_too_large" },
      );
    }
    files.push({ relPath: childRel, key: obj.key, size: obj.size });
  }
  if (files.length === 0) {
    throw Object.assign(new Error(`Source directory is empty: ${rel}`), { code: "not_found" });
  }
  return { kind: "dir", files, totalBytes };
}

function assertDeviceResultOk(raw: unknown, fallbackMessage: string): Record<string, unknown> {
  const obj = raw as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
  if (obj?.isError) {
    const msg = obj.content?.[0]?.text ?? fallbackMessage;
    throw Object.assign(new Error(msg), { code: "transfer_failed" });
  }
  return unwrapMcpJsonResult(raw);
}

export interface FileTransferDeps {
  callDevice?: typeof callDeviceTool;
  resolveDevice?: (
    userId: string,
    target: string,
  ) => Promise<{ deviceId: string; name: string }>;
  issueTicket?: (
    input: TransferTicketInput,
  ) => string | Promise<string>;
}

async function defaultResolveDevice(
  userId: string,
  target: string,
): Promise<{ deviceId: string; name: string }> {
  const allowed = await listAccessibleDeviceIds(userId);
  const resolved = resolveConnectedDevice(target, allowed, userId);
  if (resolved.status === "ambiguous") {
    throw createAmbiguousDeviceError(target, resolved.candidates);
  }
  if (resolved.status !== "ok") {
    throw Object.assign(
      new Error(`Device "${target}" is offline or not accessible`),
      { code: "device_offline" },
    );
  }
  return { deviceId: resolved.device.deviceId, name: resolved.device.name };
}

/**
 * Execute a unified single-file or recursive-directory `file_transfer` across
 * any combination of `server` and online paired devices.
 */
export async function executeFileTransfer(
  ctx: {
    userId: string;
    /** Owner of `workspacePrefix` charged against quota (defaults to `userId`). */
    ownerUserId?: string;
    runId: string;
    workspacePrefix: string;
    storage: Pick<WorkspaceStorage, "list" | "read" | "write" | "delete" | "exists">;
  },
  input: FileTransferInput,
  deps: FileTransferDeps = {},
): Promise<FileTransferResult> {
  const quotaOwnerUserId = ctx.ownerUserId ?? ctx.userId;
  const mode = input.mode ?? "copy";
  const overwrite = Boolean(input.overwrite);
  const srcRel = normalizeRel(input.src_path);
  const dstRel = normalizeRel(input.dst_path);
  const srcIsCloud = isReservedCloudTarget(input.src_device);
  const dstIsCloud = isReservedCloudTarget(input.dst_device);
  const callDevice = deps.callDevice ?? callDeviceTool;
  const resolveDev = deps.resolveDevice ?? defaultResolveDevice;
  const mkTicket = deps.issueTicket ?? issueTransferTicketAsync;

  if (mode === "move" && !srcIsCloud) {
    throw Object.assign(
      new Error("mode='move' from a device source is not supported; use mode='copy'"),
      { code: "validation_error" },
    );
  }

  // 1. server -> server
  if (srcIsCloud && dstIsCloud) {
    const plan = await inspectCloudSource(ctx.storage, ctx.workspacePrefix, srcRel);
    let transferredBytes = 0;
    const dstBase = sanitizeStorageKey(`${ctx.workspacePrefix}/${dstRel}`);
    for (const file of plan.files) {
      const targetKey = plan.kind === "file" ? dstBase : `${dstBase}/${file.relPath}`;
      if (!overwrite && (await ctx.storage.exists(targetKey))) {
        throw Object.assign(new Error(`Destination already exists: ${targetKey}`), {
          code: "destination_exists",
        });
      }
      const data = await ctx.storage.read(file.key);
      if (!data) continue;
      if (mode !== "move") {
        await assertWorkspaceQuota({
          ownerUserId: quotaOwnerUserId,
          storage: ctx.storage as WorkspaceStorage,
          existingKey: targetKey,
          newBytes: data.byteLength,
        });
      }
      await ctx.storage.write(targetKey, data);
      transferredBytes += data.byteLength;
    }
    if (mode === "move") {
      for (const file of plan.files) {
        await ctx.storage.delete(file.key).catch((err) => console.warn(`[file-transfer] move delete failed key=${file.key}`, err));
      }
    }
    await invalidateWorkspaceArchive(ctx.workspacePrefix).catch((err) => console.warn("[file-transfer] archive invalidate failed", err));
    if (shouldInvalidateSkillsForPath(srcRel) || shouldInvalidateSkillsForPath(dstRel)) {
      await invalidateSkillsIndex(ctx.userId, ctx.storage, ctx.workspacePrefix);
    }
    return {
      ok: true,
      src_device: "server",
      src_path: srcRel,
      dst_device: "server",
      dst_path: dstRel,
      kind: plan.kind,
      mode,
      transferredFiles: plan.files.length,
      transferredBytes,
    };
  }

  // 2. server -> device (single batched RPC with concurrent HTTP downloads)
  if (srcIsCloud && !dstIsCloud) {
    const dstDev = await resolveDev(ctx.userId, input.dst_device);
    const plan = await inspectCloudSource(ctx.storage, ctx.workspacePrefix, srcRel);
    const items = await Promise.all(
      plan.files.map(async (file) => ({
        relPath: file.relPath,
        ticket: await mkTicket({
          deviceId: dstDev.deviceId,
          direction: "download",
          storageKey: file.key,
          maxBytes: TRANSFER_MAX_FILE_BYTES,
        }),
      })),
    );
    const raw = await callDevice(dstDev.deviceId, "file_pull_batch", {
      dstPath: input.dst_path,
      kind: plan.kind,
      overwrite,
      items,
    });
    const res = assertDeviceResultOk(raw, "Batch pull transfer failed");
    if (mode === "move") {
      for (const file of plan.files) {
        await ctx.storage.delete(file.key).catch((err) => console.warn(`[file-transfer] move delete failed key=${file.key}`, err));
      }
      await invalidateWorkspaceArchive(ctx.workspacePrefix).catch((err) => console.warn("[file-transfer] archive invalidate failed", err));
      if (shouldInvalidateSkillsForPath(srcRel)) {
        await invalidateSkillsIndex(ctx.userId, ctx.storage, ctx.workspacePrefix);
      }
    }
    return {
      ok: true,
      src_device: "server",
      src_path: srcRel,
      dst_device: dstDev.name,
      dst_path: input.dst_path,
      kind: plan.kind,
      mode,
      transferredFiles: Number(res.transferredFiles ?? plan.files.length),
      transferredBytes: Number(res.transferredBytes ?? plan.totalBytes),
    };
  }

  // 3. device -> server (manifest + single batched RPC with concurrent HTTP uploads)
  if (!srcIsCloud && dstIsCloud) {
    const srcDev = await resolveDev(ctx.userId, input.src_device);
    const manifestRaw = await callDevice(srcDev.deviceId, "file_manifest", {
      path: input.src_path,
    });
    const manifest = assertDeviceResultOk(manifestRaw, "Failed to inspect source on device") as {
      kind?: "file" | "dir";
      totalBytes?: number;
      files?: Array<{ relPath: string; size: number }>;
    };
    const files = Array.isArray(manifest.files) ? manifest.files : [];
    const kind = manifest.kind === "file" ? "file" : "dir";
    if (files.length === 0) {
      throw Object.assign(new Error(`Source directory is empty on ${srcDev.name}`), {
        code: "not_found",
      });
    }
    if (files.length > TRANSFER_MAX_FILES) {
      throw Object.assign(new Error(`Transfer exceeds ${TRANSFER_MAX_FILES} files limit`), {
        code: "too_many_files",
      });
    }
    const dstBase = sanitizeStorageKey(`${ctx.workspacePrefix}/${dstRel}`);
    const items = [];
    for (const file of files) {
      const targetKey = kind === "file" ? dstBase : `${dstBase}/${file.relPath}`;
      if (!overwrite && (await ctx.storage.exists(targetKey))) {
        throw Object.assign(new Error(`Destination already exists: ${targetKey}`), {
          code: "destination_exists",
        });
      }
      items.push({
        relPath: file.relPath,
        ticket: await mkTicket({
          deviceId: srcDev.deviceId,
          direction: "upload",
          storageKey: targetKey,
          maxBytes: TRANSFER_MAX_FILE_BYTES,
          ownerUserId: quotaOwnerUserId,
          workspacePrefix: ctx.workspacePrefix,
        }),
      });
    }
    const pushRaw = await callDevice(srcDev.deviceId, "file_push_batch", {
      srcPath: input.src_path,
      kind,
      items,
    });
    const res = assertDeviceResultOk(pushRaw, "Batch push transfer failed");
    if (shouldInvalidateSkillsForPath(dstRel)) {
      await invalidateSkillsIndex(ctx.userId, ctx.storage, ctx.workspacePrefix);
    }
    return {
      ok: true,
      src_device: srcDev.name,
      src_path: input.src_path,
      dst_device: "server",
      dst_path: dstRel,
      kind,
      mode,
      transferredFiles: Number(res.transferredFiles ?? files.length),
      transferredBytes: Number(res.transferredBytes ?? manifest.totalBytes ?? 0),
    };
  }

  // 4. device A -> device B (relay via temporary S3 prefix, always cleaned up)
  const srcDev = await resolveDev(ctx.userId, input.src_device);
  const dstDev = await resolveDev(ctx.userId, input.dst_device);
  const manifestRaw = await callDevice(srcDev.deviceId, "file_manifest", {
    path: input.src_path,
  });
  const manifest = assertDeviceResultOk(manifestRaw, "Failed to inspect source on device") as {
    kind?: "file" | "dir";
    totalBytes?: number;
    files?: Array<{ relPath: string; size: number }>;
  };
  const files = Array.isArray(manifest.files) ? manifest.files : [];
  const kind = manifest.kind === "file" ? "file" : "dir";
  if (files.length === 0) {
    throw Object.assign(new Error(`Source directory is empty on ${srcDev.name}`), {
      code: "not_found",
    });
  }
  const relayPrefix = `transfers/${ctx.runId}/${crypto.randomUUID()}`;
  const relayKeys: string[] = [];
  try {
    const pushItems = await Promise.all(
      files.map(async (file) => {
        const relayKey = sanitizeStorageKey(`${relayPrefix}/${file.relPath}`);
        relayKeys.push(relayKey);
        return {
          relPath: file.relPath,
          ticket: await mkTicket({
            deviceId: srcDev.deviceId,
            direction: "upload",
            storageKey: relayKey,
            maxBytes: TRANSFER_MAX_FILE_BYTES,
          }),
        };
      }),
    );
    const pushRaw = await callDevice(srcDev.deviceId, "file_push_batch", {
      srcPath: input.src_path,
      kind,
      items: pushItems,
    });
    assertDeviceResultOk(pushRaw, "Source batch push failed");

    const pullItems = await Promise.all(
      files.map(async (file, i) => ({
        relPath: file.relPath,
        ticket: await mkTicket({
          deviceId: dstDev.deviceId,
          direction: "download",
          storageKey: relayKeys[i]!,
          maxBytes: TRANSFER_MAX_FILE_BYTES,
        }),
      })),
    );
    const pullRaw = await callDevice(dstDev.deviceId, "file_pull_batch", {
      dstPath: input.dst_path,
      kind,
      overwrite,
      items: pullItems,
    });
    const pullRes = assertDeviceResultOk(pullRaw, "Destination batch pull failed");
    return {
      ok: true,
      src_device: srcDev.name,
      src_path: input.src_path,
      dst_device: dstDev.name,
      dst_path: input.dst_path,
      kind,
      mode,
      transferredFiles: Number(pullRes.transferredFiles ?? files.length),
      transferredBytes: Number(pullRes.transferredBytes ?? manifest.totalBytes ?? 0),
    };
  } finally {
    await Promise.all(relayKeys.map((key) => ctx.storage.delete(key).catch(() => undefined)));
  }
}
