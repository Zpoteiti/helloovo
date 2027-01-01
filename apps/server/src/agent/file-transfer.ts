import { isHomeFile, CLOUD_TARGET, parseComputerTarget } from "@helloovo/shared";
import path from "node:path";
import {
  TRANSFER_MAX_FILES, TRANSFER_MAX_FILE_BYTES, TRANSFER_MAX_TOTAL_BYTES,
  closeTransferBatch, issueTransferTicketAsync, type TransferTicketInput,
} from "../mcp/transfer-tickets.js";
import { callDeviceTool, unwrapMcpJsonResult } from "../mcp/device-gateway.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import { sanitizeStorageKey, type WorkspaceStorage } from "../storage/index.js";
import { assertWorkspaceQuota } from "../storage/quota.js";
import { assertFolderAccess, assertFolderWrite, within, type FileRoot } from "../workspaces/folder-access.js";
import { moveFolderTree } from "../workspaces/folders.js";
import { withOwnerLocks } from "../workspaces/folder-grants.js";
import { isSettingsFile } from "../settings/virtual-file.js";
import { resolveCloudWorkspaceTarget, targetKey, type ResolvedCloudWorkspace } from "./computer-files.js";
import { checkDevice } from "./device-target.js";
import type { ToolContext } from "./tools.js";
import { invalidateWorkspaceArchive } from "./workspace-archive-cache.js";

export interface FileTransferInput {
  src_device: string;
  src_path: string;
  dst_device: string;
  dst_path: string;
  mode?: "copy" | "move";
  overwrite?: boolean;
}

export interface FileTransferResult extends Required<Omit<FileTransferInput, "overwrite">> {
  ok: true;
  kind: "file" | "dir";
  transferredFiles: number;
  transferredBytes: number;
}

interface Device { deviceId: string; name: string; ownerUserId?: string }
export interface FileTransferDeps {
  callDevice?: typeof callDeviceTool;
  resolveDevice?: (userId: string, target: string) => Promise<Device>;
  issueTicket?: (input: TransferTicketInput) => string | Promise<string>;
}

type TransferContext = Pick<ToolContext, "userId" | "workspaceId" | "workspacePrefix" | "computer" |
  "mountedWorkspaces" | "runId" | "storage"> & { ownerUserId?: string };
interface Item { relPath: string; size: number; key: string; etag?: string }
interface Manifest { kind: "file" | "dir"; files: Item[]; total: number }
function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code });
}

function validate(kind: unknown, files: Item[]): Manifest {
  if (!files.length) fail("not_found", "Source is missing or empty.");
  if (files.length > TRANSFER_MAX_FILES) fail("too_many_files", "Too many files in transfer.");
  if ((kind !== "file" && kind !== "dir") || (kind === "file" && files.length !== 1)) {
    fail("invalid_manifest", "Invalid transfer manifest.");
  }
  let total = 0;
  const seen = new Set<string>();
  for (const { relPath, size } of files) {
    if (typeof relPath !== "string" || !relPath || relPath.includes("\\") || /^[A-Za-z]:/.test(relPath) ||
        sanitizeStorageKey(relPath) !== relPath || seen.has(relPath) || !Number.isSafeInteger(size) || size < 0) {
      fail("invalid_manifest", "Invalid file name or size.");
    }
    if (size > TRANSFER_MAX_FILE_BYTES) fail("file_too_large", "File exceeds transfer limit.");
    seen.add(relPath);
    total += size;
    if (total > TRANSFER_MAX_TOTAL_BYTES) fail("transfer_too_large", "Transfer exceeds total byte limit.");
  }
  for (const name of seen) {
    for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1)) {
      if (seen.has(name.slice(0, i))) fail("invalid_manifest", "Cannot use a file as a directory.");
    }
  }
  return { kind, files, total };
}

async function metadata(storage: WorkspaceStorage, key: string): Promise<{ size: number; etag?: string } | null> {
  if (storage.head) {
    const entry = await storage.head(key);
    if (entry && !entry.etag) fail("conflict", "Storage did not return a file version.");
    return entry;
  }
  const value = await storage.read(key);
  return value ? { size: value.length } : null;
}

async function inspect(storage: WorkspaceStorage, src: ResolvedCloudWorkspace) {
  const key = targetKey(src);
  const info = await metadata(storage, key);
  if (info) return validate("file", [{ relPath: path.posix.basename(src.relPath), key, ...info }]);
  const objects = await storage.list(key, { limit: TRANSFER_MAX_FILES + 2 });
  const files: Item[] = [];
  for (const obj of objects) {
    if (!obj.key.startsWith(key + "/") || (src.isDefault && !isHomeFile(obj.key.slice(src.storagePrefix.length + 1)))) continue;
    const etag = obj.etag ?? (await metadata(storage, obj.key))?.etag;
    if (storage.head && !etag) fail("conflict", "A source file was removed.");
    files.push({ key: obj.key, relPath: obj.key.slice(key.length + 1), size: obj.size, etag });
  }
  return validate("dir", files);
}

function cloud(ctx: TransferContext, raw: string, write: boolean) {
  const resolved = resolveCloudWorkspaceTarget(ctx, raw);
  if (!resolved.ok) fail(resolved.code, resolved.message);
  const root = resolved.target;
  if (!ctx.mountedWorkspaces?.length && ctx.ownerUserId) root.ownerUserId = ctx.ownerUserId;
  if (!root.relPath || isSettingsFile(raw) || (root.isDefault && !isHomeFile(root.relPath))) {
    fail("invalid_path", "Choose a file or directory inside a mounted folder.");
  }
  if (write && !root.writable) fail("read_only_workspace", "This folder is read-only.");
  return root;
}

function ticketRoot({ ownerUserId, workspaceId, storagePrefix, folder }: FileRoot) {
  return { ownerUserId, workspaceId, storagePrefix, folder };
}

export async function executeFileTransfer(
  ctx: TransferContext, input: FileTransferInput, deps: FileTransferDeps = {},
): Promise<FileTransferResult> {
  const { userId, storage } = ctx;
  const mode = input.mode ?? "copy";
  const moving = mode === "move";
  const src = parseComputerTarget(input.src_device);
  const dst = parseComputerTarget(input.dst_device);
  if (!src || !dst) fail("validation_error", 'Specify "cloud" or a paired device for both endpoints.');
  if (ctx.computer?.audience === "group") fail("forbidden", "Private transfers are unavailable in groups.");
  if (moving && src !== CLOUD_TARGET) fail("validation_error", "Cannot move from a device. Use copy.");
  const from = src === CLOUD_TARGET ? cloud(ctx, input.src_path, moving) : null;
  const to = dst === CLOUD_TARGET ? cloud(ctx, input.dst_path, true) : null;
  if (from && to && (within(targetKey(to), targetKey(from)) || within(targetKey(from), targetKey(to)))) {
    fail("invalid_path", "Source and destination overlap.");
  }
  const guard = async (root: ResolvedCloudWorkspace, paths?: string[]) => {
    if (root.workspaceId || ctx.computer || root.folder) {
      if (paths) await assertFolderWrite(userId, root, paths);
      else await assertFolderAccess(userId, root);
    }
  };
  if (moving && from && to && from.workspaceId && from.workspaceId === to.workspaceId &&
      !from.folder && !to.folder && from.ownerUserId === userId && to.ownerUserId === userId) {
    await assertFolderAccess(userId, from, true);
    if (!await metadata(storage, targetKey(from))) {
      const { transferredFiles, transferredBytes } = await moveFolderTree(userId, from.workspaceId, from.relPath, to.relPath);
      return { ok: true, kind: "dir", mode, transferredFiles, transferredBytes,
        src_device: CLOUD_TARGET, dst_device: CLOUD_TARGET, src_path: from.displayPath, dst_path: to.displayPath };
    }
  }
  if (from) await guard(from, moving ? [from.relPath] : undefined);
  if (to) await guard(to, [to.relPath]);
  const resolve = (target: string, operation: string): Promise<Device> => deps.resolveDevice
    ? deps.resolveDevice(userId, target) : checkDevice(userId, target, operation);
  const sender = from ? null : await resolve(src, "read_file");
  const receiver = to ? null : await resolve(dst, "write_file");
  const rpc = async (device: Device, method: string, args: Record<string, unknown>) => {
    const outgoing = method === "file_pull_batch";
    const live = await resolve(outgoing ? dst : src, outgoing ? "write_file" : "read_file");
    if (device.deviceId !== live.deviceId || device.ownerUserId !== live.ownerUserId) {
      fail("device_offline", "Device ownership changed.");
    }
    const raw = await (deps.callDevice ? deps.callDevice(device.deviceId, method, args)
      : callDeviceTool(device.deviceId, method, args, device.ownerUserId));
    if ((raw as { isError?: boolean })?.isError) fail("transfer_failed", "Device could not complete the transfer.");
    return unwrapMcpJsonResult(raw);
  };
  const inspectDevice = async (device: Device) => {
    const manifest = await rpc(device, "file_manifest", { path: input.src_path });
    if (!Array.isArray(manifest.files)) fail("invalid_manifest", "Missing manifest.");
    const plan = validate(manifest.kind, manifest.files.map(entry => ({
      relPath: entry?.relPath, size: entry?.size, key: "",
    })));
    if (manifest.totalBytes !== plan.total) fail("invalid_manifest", "File sizes do not match the total.");
    return plan;
  };
  const plan = from ? await inspect(storage, from) : await inspectDevice(sender!);
  const { kind, files, total } = plan;
  const relay = "transfers/" + sanitizeStorageKey(ctx.runId) + "/" + crypto.randomUUID();
  const targetPaths = to ? files.map(f => to.relPath + (kind === "dir" ? "/" + f.relPath : "")) : [];
  if (to) await guard(to, targetPaths);
  const destinations: Item[] = [];
  for (const [i, file] of files.entries()) {
    const key = to ? targetKey(to, targetPaths[i]) : relay + "/" + file.relPath;
    const existing = to ? await metadata(storage, key) : null;
    if (existing && !input.overwrite) fail("destination_exists", "Destination already exists.");
    destinations.push({ key, size: file.size, relPath: file.relPath, etag: existing?.etag });
  }
  const transfer = async (device: Device, upload: boolean, root: FileRoot | null, objects: Item[]) => {
    const items: Array<{ relPath: string; ticket: string }> = [];
    let completed = false;
    try {
      for (const f of objects) {
        const ticket = await (deps.issueTicket ?? issueTransferTicketAsync)({
          deviceId: device.deviceId, storageKey: f.key, maxBytes: f.size,
          direction: upload ? "upload" : "download", requireReceipt: moving,
          ...(upload && root && { ownerUserId: root.ownerUserId }),
          authorization: {
            userId, deviceOwnerId: device.ownerUserId ?? userId,
            source: root ? { kind: "file", root: ticketRoot(root), expected: f.etag ?? null }
              : { kind: "relay", prefix: relay },
          },
        });
        items.push({ relPath: f.relPath, ticket });
      }
      const result = upload
        ? await rpc(device, "file_push_batch", { kind, items, srcPath: input.src_path })
        : await rpc(device, "file_pull_batch", { kind, items, dstPath: input.dst_path, overwrite: !!input.overwrite });
      if (result.transferredFiles !== files.length || result.transferredBytes !== total) {
        fail("transfer_failed", "Incomplete transfer. Originals kept.");
      }
      completed = true;
    } finally {
      await closeTransferBatch(items.map(i => i.ticket), moving && completed);
    }
  };
  const invalidate = async (root: ResolvedCloudWorkspace) => {
    await invalidateWorkspaceArchive(root.storagePrefix);
    if (root.isDefault && shouldInvalidateSkillsForPath(root.relPath)) {
      await invalidateSkillsIndex(root.ownerUserId, storage, root.storagePrefix);
    }
  };
  const removeSource = async (root: ResolvedCloudWorkspace) => {
    await guard(root, [root.relPath, ...files.map(f => f.key.slice(root.storagePrefix.length + 1))]);
    // Check every version before deleting the first file, then condition each delete too.
    for (const file of files) {
      const live = await metadata(storage, file.key);
      if (!live || live.size !== file.size || live.etag !== file.etag) fail("conflict", "Source changed. Originals kept.");
    }
    try {
      for (const f of files) await storage.delete(f.key, f.etag);
    } finally {
      await invalidate(root);
    }
  };
  if (from && to) {
    await withOwnerLocks([from.ownerUserId, to.ownerUserId], async () => {
      await guard(from, moving ? [from.relPath] : undefined);
      await guard(to, targetPaths);
      if (!moving || from.ownerUserId !== to.ownerUserId) {
        await assertWorkspaceQuota({
          ownerUserId: to.ownerUserId, storage, existingKey: destinations.map(d => d.key), newBytes: total,
        });
      }
      try {
        for (const [i, item] of files.entries()) {
          const target = destinations[i]!;
          const read = await storage.readWithMeta?.(item.key);
          const data = read === undefined ? await storage.read(item.key) : read?.data;
          if (!data || data.length !== item.size || (read && read.etag !== item.etag)) {
            fail("conflict", "Source changed. Originals kept.");
          }
          if (storage.writeWithMeta) await storage.writeWithMeta(target.key, data, undefined, target.etag ?? null);
          else await storage.write(target.key, data);
        }
      } finally {
        await invalidate(to);
      }
      if (moving) await removeSource(from);
    });
  } else {
    // Device requests take the owner lock when committing an upload. Never hold it across the RPC.
    try {
      if (sender) await transfer(sender, true, to, destinations);
      if (receiver) await transfer(receiver, false, from, from ? files : destinations);
      if (moving && from) {
        await resolve(dst, "write_file");
        await withOwnerLocks([from.ownerUserId], () => removeSource(from));
      }
    } finally {
      if (sender && receiver) await Promise.all(destinations.map(f => storage.delete(f.key)));
      if (to) await invalidate(to);
    }
  }
  return {
    ok: true, kind, mode, transferredBytes: total, transferredFiles: files.length,
    src_device: sender?.name ?? CLOUD_TARGET, src_path: from?.displayPath ?? input.src_path,
    dst_device: receiver?.name ?? CLOUD_TARGET, dst_path: to?.displayPath ?? input.dst_path,
  };
}
