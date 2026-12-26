import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { codedError, resolveSafePath } from "./security.js";

export const TRANSFER_MAX_FILES = 500;
export const TRANSFER_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const TRANSFER_MAX_TOTAL_BYTES = 50 * 1024 * 1024;
export const TRANSFER_CONCURRENCY = 10;

export interface ManifestFileEntry {
  relPath: string;
  size: number;
}

export interface FileManifestResult {
  kind: "file" | "dir";
  totalBytes: number;
  files: ManifestFileEntry[];
}

export interface PullBatchItem {
  ticket: string;
  relPath: string;
}

export interface PushBatchItem {
  ticket: string;
  relPath: string;
}

function normalizeRelPath(raw: string): string {
  const cleaned = raw.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!cleaned || cleaned.includes("\0")) {
    throw codedError("path_escape", `Invalid relative transfer path: ${raw}`);
  }
  const parts = cleaned.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw codedError("path_escape", `Invalid relative transfer path segment: ${raw}`);
    }
  }
  return parts.join("/");
}

async function runConcurrent<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let nextIdx = 0;
  let firstError: unknown = null;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      if (firstError) return;
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= items.length) return;
      try {
        await fn(items[idx]!);
      } catch (err) {
        if (!firstError) firstError = err;
        return;
      }
    }
  });
  await Promise.all(workers);
  if (firstError) throw firstError;
}

async function walkDirSafe(
  rootDir: string,
  currentDir: string,
  out: ManifestFileEntry[],
  state: { totalBytes: number },
): Promise<void> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const full = path.join(currentDir, entry.name);
    const info = await lstat(full);
    if (info.isSymbolicLink()) {
      throw codedError("symlink_rejected", `Symlinks are not allowed in file_transfer: ${full}`);
    }
    if (info.isDirectory()) {
      await walkDirSafe(rootDir, full, out, state);
      continue;
    }
    if (!info.isFile()) {
      throw codedError("unsupported_file", `Special file not allowed in file_transfer: ${full}`);
    }
    if (info.size > TRANSFER_MAX_FILE_BYTES) {
      throw codedError(
        "file_too_large",
        `File exceeds ${TRANSFER_MAX_FILE_BYTES} bytes limit: ${entry.name}`,
      );
    }
    if (out.length + 1 > TRANSFER_MAX_FILES) {
      throw codedError("too_many_files", `Transfer exceeds ${TRANSFER_MAX_FILES} files limit`);
    }
    if (state.totalBytes + info.size > TRANSFER_MAX_TOTAL_BYTES) {
      throw codedError(
        "transfer_too_large",
        `Transfer exceeds ${TRANSFER_MAX_TOTAL_BYTES} bytes total limit`,
      );
    }
    const relPath = path.relative(rootDir, full).split(path.sep).join("/");
    state.totalBytes += info.size;
    out.push({ relPath, size: info.size });
  }
}

export async function fileManifest(
  roots: string | string[],
  targetPath: string,
): Promise<FileManifestResult> {
  const abs = await resolveSafePath(roots, targetPath);
  const info = await lstat(abs);
  if (info.isSymbolicLink()) {
    throw codedError("symlink_rejected", `Symlinks are not allowed in file_transfer: ${targetPath}`);
  }
  if (info.isFile()) {
    if (info.size > TRANSFER_MAX_FILE_BYTES) {
      throw codedError(
        "file_too_large",
        `File exceeds ${TRANSFER_MAX_FILE_BYTES} bytes limit: ${targetPath}`,
      );
    }
    return {
      kind: "file",
      totalBytes: info.size,
      files: [{ relPath: path.basename(abs), size: info.size }],
    };
  }
  if (!info.isDirectory()) {
    throw codedError("unsupported_file", `Unsupported file type: ${targetPath}`);
  }
  const files: ManifestFileEntry[] = [];
  const state = { totalBytes: 0 };
  await walkDirSafe(abs, abs, files, state);
  return { kind: "dir", totalBytes: state.totalBytes, files };
}

function transferUrl(serverUrl: string, ticket: string): string {
  return `${serverUrl.replace(/\/+$/, "")}/api/internal/device-transfer/${encodeURIComponent(ticket)}`;
}

async function writeFileAtomic(absPath: string, bytes: Uint8Array, overwrite: boolean): Promise<void> {
  if (!overwrite) {
    try {
      await stat(absPath);
      throw codedError("destination_exists", `Destination already exists: ${absPath}`);
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
  }
  await mkdir(path.dirname(absPath), { recursive: true });
  const tempPath = `${absPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, bytes);
    await chmod(tempPath, 0o644).catch(() => undefined);
    await rename(tempPath, absPath);
  } catch (err) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

export async function filePullBatch(
  roots: string | string[],
  input: {
    serverUrl: string;
    deviceToken: string;
    dstPath: string;
    overwrite?: boolean;
    kind: "file" | "dir";
    items: PullBatchItem[];
    fetchFn?: typeof fetch;
  },
): Promise<{ transferredFiles: number; transferredBytes: number }> {
  if (input.items.length > TRANSFER_MAX_FILES) {
    throw codedError("too_many_files", `Transfer exceeds ${TRANSFER_MAX_FILES} files limit`);
  }
  const doFetch = input.fetchFn ?? fetch;
  const overwrite = Boolean(input.overwrite);
  let transferredFiles = 0;
  let transferredBytes = 0;

  await runConcurrent(input.items, TRANSFER_CONCURRENCY, async (item) => {
    const rel = normalizeRelPath(item.relPath);
    const targetRel = input.kind === "file" ? input.dstPath : path.join(input.dstPath, rel);
    const absTarget = await resolveSafePath(roots, targetRel);
    const res = await doFetch(transferUrl(input.serverUrl, item.ticket), {
      method: "GET",
      headers: { Authorization: `Bearer ${input.deviceToken}` },
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw codedError(
        "transfer_failed",
        `Download failed for ${rel} (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.byteLength > TRANSFER_MAX_FILE_BYTES) {
      throw codedError("file_too_large", `Downloaded file exceeds limit: ${rel}`);
    }
    await writeFileAtomic(absTarget, buf, overwrite);
    transferredFiles += 1;
    transferredBytes += buf.byteLength;
  });

  return { transferredFiles, transferredBytes };
}

export async function filePushBatch(
  roots: string | string[],
  input: {
    serverUrl: string;
    deviceToken: string;
    srcPath: string;
    kind: "file" | "dir";
    items: PushBatchItem[];
    fetchFn?: typeof fetch;
  },
): Promise<{ transferredFiles: number; transferredBytes: number }> {
  if (input.items.length > TRANSFER_MAX_FILES) {
    throw codedError("too_many_files", `Transfer exceeds ${TRANSFER_MAX_FILES} files limit`);
  }
  const doFetch = input.fetchFn ?? fetch;
  let transferredFiles = 0;
  let transferredBytes = 0;

  await runConcurrent(input.items, TRANSFER_CONCURRENCY, async (item) => {
    const rel = normalizeRelPath(item.relPath);
    const sourceRel = input.kind === "file" ? input.srcPath : path.join(input.srcPath, rel);
    const absSource = await resolveSafePath(roots, sourceRel);
    const info = await lstat(absSource);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw codedError("symlink_rejected", `Only regular files may be transferred: ${rel}`);
    }
    if (info.size > TRANSFER_MAX_FILE_BYTES) {
      throw codedError("file_too_large", `File exceeds ${TRANSFER_MAX_FILE_BYTES} bytes limit: ${rel}`);
    }
    const data = await readFile(absSource);
    const res = await doFetch(transferUrl(input.serverUrl, item.ticket), {
      method: "PUT",
      headers: {
        Authorization: `Bearer ${input.deviceToken}`,
        "Content-Type": "application/octet-stream",
      },
      body: new Uint8Array(data),
      signal: AbortSignal.timeout(60_000),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw codedError(
        "transfer_failed",
        `Upload failed for ${rel} (${res.status}): ${text.slice(0, 200)}`,
      );
    }
    transferredFiles += 1;
    transferredBytes += data.byteLength;
  });

  return { transferredFiles, transferredBytes };
}
