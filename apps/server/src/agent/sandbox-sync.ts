import path from "node:path";
import { config } from "../config.js";
import { withRedisLock } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import { getUserWorkspaceUsage } from "../storage/quota.js";
import type { AccessibleWorkspaceInfo } from "../security/access.js";
import type { WorkspaceStorage } from "../storage/index.js";
import {
  archiveKeyForGen,
  getWorkspaceArchiveGen,
  getWorkspaceArchivePointer,
  invalidateWorkspaceArchive,
  manifestKeyForGen,
  setWorkspaceArchivePointer,
} from "./workspace-archive-cache.js";
import type { SandboxInstance } from "./sandbox.js";

export const SANDBOX_MAX_FILES_PER_WORKSPACE = 10_000;
export const SANDBOX_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const SANDBOX_FALLBACK_MAX_FILE_BYTES = 25 * 1024 * 1024;
export const SANDBOX_MAX_TOTAL_SYNC_BYTES = 500 * 1024 * 1024;
const PULL_CONCURRENCY = 24;
const PUSH_CONCURRENCY = 10;
const PRESIGN_TTL_SECONDS = 300;
const PRESIGN_BATCH_SIZE = 200;
const CURL_CONNECT_TIMEOUT_SECONDS = 8;
const CURL_SPEED_LIMIT_BPS = 10_240;
const CURL_SPEED_TIME_SECONDS = 15;
const CURL_FILE_MAX_TIME_SECONDS = 60;
const CURL_ARCHIVE_MAX_TIME_SECONDS = 120;
const DOWNLOAD_BATCH_EXEC_TIMEOUT_SECONDS = 180;
const ARCHIVE_COMPACT_MIN_DELTA_COUNT = 20;
const ARCHIVE_COMPACT_MAX_DELTA_RATIO = 0.15;
const DELTA_EXEC_BATCH_SIZE = 200;
const SIZE_SECTION_MARKER = "__OVO_SIZES__";

const SKIP_TOP_DIRS = [".offload", ".screenshots", ".sync-cache"];
const SKIP_PUSH_SEGMENTS = new Set([
  ".offload",
  ".screenshots",
  ".sync-cache",
  "node_modules",
  ".git",
  "__pycache__",
  ".venv",
]);

const CURL_NETWORK_FAILURE_CODES = new Set([6, 7, 28, 35, 52, 55, 56, 60, 127]);

export const SANDBOX_WORKSPACES_ROOT = "/workspaces";
export const SANDBOX_DEFAULT_MOUNT_PATH = "/workspaces/default";

export interface SandboxMountPlan {
  workspaceId: string;
  name: string;
  ownerUserId?: string;
  ownerName?: string;
  orgName?: string;
  storagePrefix: string;
  mountPath: string;
  writable: boolean;
  isDefault: boolean;
}

export function slugifyWorkspaceName(name: string): string {
  const cleaned = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "workspace";
}

/**
 * Map every accessible workspace as a sibling under `/workspaces/`:
 * - Personal Default workspace -> `/workspaces/default`
 * - Additional owned, org, or shared workspaces -> `/workspaces/<slug>`
 *   (appending org/owner name slug, then short id, on collisions or `"default"`).
 */
export function resolveSandboxMountPlans(
  workspaces: AccessibleWorkspaceInfo[],
): SandboxMountPlan[] {
  const extras = workspaces.filter((ws) => !ws.isDefault);
  const slugCounts = new Map<string, number>();
  for (const ws of extras) {
    const slug = slugifyWorkspaceName(ws.name);
    slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);
  }

  const usedPaths = new Set<string>();
  const plans: SandboxMountPlan[] = [];
  for (const ws of workspaces) {
    if (ws.isDefault) {
      plans.push({
        workspaceId: ws.id,
        name: ws.name,
        ownerUserId: ws.ownerUserId ?? undefined,
        ownerName: ws.ownerName ?? undefined,
        orgName: ws.orgName ?? undefined,
        storagePrefix: ws.storagePrefix,
        mountPath: SANDBOX_DEFAULT_MOUNT_PATH,
        writable: true,
        isDefault: true,
      });
      usedPaths.add(SANDBOX_DEFAULT_MOUNT_PATH);
      continue;
    }
    const baseSlug = slugifyWorkspaceName(ws.name);
    const needsDisambiguation =
      baseSlug === "default" || (slugCounts.get(baseSlug) ?? 0) > 1;
    const ownerOrOrgRaw = (ws.orgName ?? ws.ownerName ?? "").trim();
    const ownerOrOrgSlug = ownerOrOrgRaw ? slugifyWorkspaceName(ownerOrOrgRaw) : "";
    let slug = baseSlug;
    if (needsDisambiguation) {
      slug = ownerOrOrgSlug
        ? `${baseSlug}-${ownerOrOrgSlug}`
        : `${baseSlug}-${ws.id.slice(0, 6).toLowerCase()}`;
    }
    let mountPath = `${SANDBOX_WORKSPACES_ROOT}/${slug}`;
    if (usedPaths.has(mountPath)) {
      slug = `${baseSlug}-${ws.id.slice(0, 6).toLowerCase()}`;
      mountPath = `${SANDBOX_WORKSPACES_ROOT}/${slug}`;
    }
    let counter = 2;
    while (usedPaths.has(mountPath)) {
      slug = `${baseSlug}-${ws.id.slice(0, 6).toLowerCase()}-${counter}`;
      mountPath = `${SANDBOX_WORKSPACES_ROOT}/${slug}`;
      counter += 1;
    }
    usedPaths.add(mountPath);
    plans.push({
      workspaceId: ws.id,
      name: ws.name,
      ownerUserId: ws.ownerUserId ?? undefined,
      ownerName: ws.ownerName ?? undefined,
      orgName: ws.orgName ?? undefined,
      storagePrefix: ws.storagePrefix,
      mountPath,
      writable: ws.writable,
      isDefault: false,
    });
  }
  return plans;
}

function isSkippedRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return true;
  if (normalized === "skills/.index.json") return true;
  const parts = normalized.split("/");
  return parts.some((seg) => !seg || seg === "." || seg === ".." || SKIP_PUSH_SEGMENTS.has(seg));
}

function isSkippedForPull(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return true;
  if (normalized === "skills/.index.json") return true;
  if (SKIP_TOP_DIRS.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`))) {
    return true;
  }
  const parts = normalized.split("/");
  return parts.some((seg) => !seg || seg === "." || seg === "..");
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function normalizeEtag(etag?: string | null): string | undefined {
  if (typeof etag !== "string") return undefined;
  const cleaned = etag.trim().replace(/^"+|"+$/g, "");
  return cleaned || undefined;
}

function isSafeDeltaRelPath(relPath: string): boolean {
  if (!relPath || relPath.includes("\0") || relPath.startsWith("/") || relPath.includes("\\")) {
    return false;
  }
  return relPath.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function parseSha256ZOutput(stdout: string): Array<{ hash: string; relPath: string }> {
  if (!stdout) return [];
  const out: Array<{ hash: string; relPath: string }> = [];
  for (const entry of stdout.split("\0")) {
    if (!entry) continue;
    const match = /^([0-9a-fA-F]{64}) [ *](.+)$/s.exec(entry);
    if (!match) continue;
    out.push({ hash: match[1]!.toLowerCase(), relPath: match[2]! });
  }
  return out;
}

function escapeCurlConfigValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, "");
}

function isCurlNetworkFailure(exitCode: number): boolean {
  return CURL_NETWORK_FAILURE_CODES.has(exitCode);
}

function buildCurlCommonFlags(maxTimeSeconds: number): string[] {
  return [
    "-f",
    "-s",
    "-S",
    "-L",
    `--connect-timeout ${CURL_CONNECT_TIMEOUT_SECONDS}`,
    `--speed-limit ${CURL_SPEED_LIMIT_BPS}`,
    `--speed-time ${CURL_SPEED_TIME_SECONDS}`,
    `--max-time ${maxTimeSeconds}`,
  ];
}

function buildCurlConfigBlock(entries: Array<{ key: string; value: string }>): string {
  return entries.map((e) => `${e.key} = "${escapeCurlConfigValue(e.value)}"`).join("\n") + "\n";
}

function buildCurlConfigWriteSnippet(cfgVar: string, lines: string): string {
  // Single-quoted EOF prevents shell interpolation; mode 0600 keeps presigned URLs private.
  return [
    `${cfgVar}=$(mktemp)`,
    `chmod 600 "$${cfgVar}"`.replace("$$", "$"),
    `trap 'rm -f "$${cfgVar}"' EXIT`.replace("$$", "$"),
    `cat <<'__OVO_CURL_CFG__' > "$${cfgVar}"`.replace("$$", "$"),
    lines.trimEnd(),
    `__OVO_CURL_CFG__`,
  ].join("\n");
}

export interface SyncSummary {
  pulledFiles: number;
  pulledBytes: number;
  pushedFiles: number;
  deletedFiles: number;
  skippedFiles: number;
  skillsChanged?: boolean;
  warnings: string[];
}

interface BaselineEntry {
  hash: string;
  size: number;
  etag?: string;
}

interface ArchiveManifest {
  gen: number;
  files: Record<string, { hash: string; size: number; etag?: string }>;
}

export type SyncStorage = Pick<
  WorkspaceStorage,
  "list" | "read" | "write" | "delete" | "head" | "presignGet" | "presignPut"
>;

const storagePrefixLocks = new Map<string, Promise<unknown>>();

async function withStoragePrefixLock<T>(
  storagePrefix: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = storagePrefixLocks.get(storagePrefix) ?? Promise.resolve();
  const run = () =>
    withRedisLock(`ovo:lock:sync:${sha256Hex(storagePrefix)}`, fn, {
      ttlSeconds: 60,
      waitMs: 30_000,
    });
  const next = prev.catch(() => undefined).then(run);
  storagePrefixLocks.set(storagePrefix, next);
  try {
    return await next;
  } finally {
    if (storagePrefixLocks.get(storagePrefix) === next) {
      storagePrefixLocks.delete(storagePrefix);
    }
  }
}

export function parseNulScanOutput(stdout: string): Array<{
  hash: string;
  size: number;
  relPath: string;
}> {
  if (!stdout) return [];
  const fields = stdout.split("\0");
  const records: Array<{ hash: string; size: number; relPath: string }> = [];
  for (let i = 0; i + 2 < fields.length; i += 3) {
    const hash = fields[i]!.trim();
    const size = Number(fields[i + 1]!.trim());
    const relPath = fields[i + 2]!;
    if (!hash || !relPath) continue;
    records.push({ hash, size, relPath });
  }
  return records;
}

/**
 * Parse batched `sha256sum -z` + `stat --printf='%s\0%n\0'` output separated
 * by `SIZE_SECTION_MARKER`, falling back to legacy `hash\0size\0relPath\0`.
 */
export function parseBatchedScanOutput(stdout: string): Array<{
  hash: string;
  size: number;
  relPath: string;
}> {
  if (!stdout) return [];
  const markerToken = `\0${SIZE_SECTION_MARKER}\0`;
  const markerIdx = stdout.indexOf(markerToken);
  if (markerIdx === -1) {
    return parseNulScanOutput(stdout);
  }
  const hashPart = stdout.slice(0, markerIdx);
  const sizePart = stdout.slice(markerIdx + markerToken.length);
  const hashes = new Map<string, string>();
  for (const entry of hashPart.split("\0")) {
    if (!entry) continue;
    const match = entry.match(/^([0-9a-fA-F]{64})\s+[* ]?(?:\.\/)?(.*)$/s);
    if (!match) continue;
    const relPath = match[2]!.replace(/^\.\//, "");
    if (!relPath) continue;
    hashes.set(relPath, match[1]!.toLowerCase());
  }
  const sizeFields = sizePart.split("\0");
  const records: Array<{ hash: string; size: number; relPath: string }> = [];
  for (let i = 0; i + 1 < sizeFields.length; i += 2) {
    const szRaw = sizeFields[i]!.trim();
    const relPath = sizeFields[i + 1]!.replace(/^\.\//, "");
    if (!relPath) continue;
    const hash = hashes.get(relPath);
    if (!hash) continue;
    records.push({ hash, size: Number(szRaw), relPath });
  }
  return records;
}

function buildBatchedScanCommand(mountPath: string, maxFileBytes: number): string {
  const scanCap = SANDBOX_MAX_FILES_PER_WORKSPACE + 1;
  const quotedMount = shellQuote(mountPath);
  const findArgs = [
    `find . -type f`,
    `-not -path './.offload/*' -not -path './.screenshots/*' -not -path './.sync-cache/*'`,
    `-not -path '*/node_modules/*' -not -path '*/.git/*'`,
    `-not -path '*/__pycache__/*' -not -path '*/.venv/*'`,
    `-not -path './skills/.index.json'`,
    `-size -${maxFileBytes + 1}c`,
    `-print0 2>/dev/null | head -z -n ${scanCap}`,
  ].join(" ");
  return [
    `if [ -d ${quotedMount} ]; then`,
    `cd ${quotedMount} &&`,
    `lst=$(mktemp) && trap 'rm -f "$lst"' EXIT &&`,
    `${findArgs} > "$lst" &&`,
    `xargs -0 -r sha256sum -z < "$lst" 2>/dev/null &&`,
    `printf '\\0${SIZE_SECTION_MARKER}\\0' &&`,
    `xargs -0 -r stat --printf='%s\\0%n\\0' < "$lst" 2>/dev/null;`,
    `fi`,
  ].join(" ");
}

const PYTHON_SAFE_READ_SCRIPT = [
  "import base64, errno, os, stat, sys",
  "mount = sys.argv[1]",
  "rel = sys.argv[2]",
  "limit = int(sys.argv[3])",
  "parts = [s for s in rel.split('/') if s]",
  "if not parts or any(s in ('.', '..') for s in parts):",
  "    sys.exit(42)",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "odir = getattr(os, 'O_DIRECTORY', 0)",
  "dir_fd = -1",
  "fd = -1",
  "try:",
  "    try:",
  "        dir_fd = os.open(mount, os.O_RDONLY | odir | nofollow)",
  "        for seg in parts[:-1]:",
  "            nxt = os.open(seg, os.O_RDONLY | odir | nofollow, dir_fd=dir_fd)",
  "            os.close(dir_fd)",
  "            dir_fd = nxt",
  "        fd = os.open(parts[-1], os.O_RDONLY | nofollow, dir_fd=dir_fd)",
  "    except OSError as e:",
  "        if e.errno in (errno.ELOOP, errno.ENOTDIR):",
  "            sys.exit(42)",
  "        raise",
  "    st = os.fstat(fd)",
  "    if not stat.S_ISREG(st.st_mode):",
  "        sys.exit(43)",
  "    if st.st_size > limit:",
  "        sys.exit(44)",
  "    chunks = []",
  "    total = 0",
  "    while True:",
  "        chunk = os.read(fd, min(65536, limit + 1 - total))",
  "        if not chunk:",
  "            break",
  "        chunks.append(chunk)",
  "        total += len(chunk)",
  "        if total > limit:",
  "            sys.exit(44)",
  "    sys.stdout.write(base64.b64encode(b''.join(chunks)).decode('ascii'))",
  "finally:",
  "    if fd >= 0:",
  "        os.close(fd)",
  "    if dir_fd >= 0:",
  "        os.close(dir_fd)",
].join("\n");

type SafeReadResult =
  | { ok: true; bytes: Buffer }
  | { ok: false; reason: "symlink" | "too_large" | "not_regular" | "error"; detail: string };

async function readSandboxFileNoFollow(
  sandbox: SandboxInstance,
  mountPath: string,
  relPath: string,
  maxBytes: number,
): Promise<SafeReadResult> {
  const absPath = `${mountPath}/${relPath}`;
  const cmd = `python3 -c ${shellQuote(PYTHON_SAFE_READ_SCRIPT)} ${shellQuote(mountPath)} ${shellQuote(relPath)} ${maxBytes}`;
  const res = await sandbox.exec(cmd, { workingDirectory: "/", timeoutSeconds: 30 });
  if (res.exitCode === 0) {
    const bytes = Buffer.from(res.stdout.trim(), "base64");
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` };
    }
    return { ok: true, bytes };
  }
  if (res.exitCode === 42) {
    return { ok: false, reason: "symlink", detail: "symbolic link refused" };
  }
  if (res.exitCode === 43) {
    return { ok: false, reason: "not_regular", detail: "not a regular file" };
  }
  if (res.exitCode === 44) {
    return { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` };
  }
  if (res.exitCode === 127) {
    const guard = await sandbox.exec(
      `[ ! -L ${shellQuote(absPath)} ] && [ -f ${shellQuote(absPath)} ] && wc -c < ${shellQuote(absPath)}`,
      { workingDirectory: "/", timeoutSeconds: 10 },
    );
    if (guard.exitCode !== 0) {
      return { ok: false, reason: "symlink", detail: "refused non-regular or symlinked file" };
    }
    const sz = Number(guard.stdout.trim());
    if (!Number.isFinite(sz) || sz > maxBytes) {
      return { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` };
    }
    const bytes = await sandbox.readFile(absPath);
    if (bytes.byteLength > maxBytes) {
      return { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` };
    }
    return { ok: true, bytes };
  }
  return {
    ok: false,
    reason: "error",
    detail: res.stderr.trim() || `exit ${res.exitCode}`,
  };
}

/**
 * Bidirectional, per-workspace OpenSandbox <-> R2/S3 workspace synchronizer.
 * Uses short-lived presigned URLs via `curl -K` (mode 0600 temp file) so R2
 * credentials never enter the sandbox and large transfers bypass VPS RAM, with
 * automatic fallback to server-relayed transfers when `curl`/CA certs are
 * missing or direct egress fails.
 */
export class SandboxSyncSession {
  private readonly baselines = new Map<string, Map<string, BaselineEntry>>();
  private readonly plansByPrefix = new Map<string, SandboxMountPlan>();
  private readonly pulledGens = new Map<string, number>();
  private pulled = false;
  private directTransferAvailable: boolean | null = null;
  private directTransferDisabledReason: "missing_tools" | "network" | "no_presign" | null = null;
  private directFallbackWarned = false;

  constructor(
    private readonly sandbox: SandboxInstance,
    private readonly storage: SyncStorage,
    public readonly plans: SandboxMountPlan[],
  ) {
    for (const plan of plans) {
      this.plansByPrefix.set(plan.storagePrefix, plan);
    }
  }

  get hasPulled(): boolean {
    return this.pulled;
  }

  get isDirectTransferEnabled(): boolean {
    return this.directTransferAvailable === true;
  }

  private maxTotalBytes(): number {
    return Math.max(0, config.workspaceQuotaBytes);
  }

  private warnFallbackOnce(summary: SyncSummary, reason: string): void {
    if (this.directFallbackWarned) return;
    this.directFallbackWarned = true;
    summary.warnings.push(
      `Direct R2 streaming unavailable (${reason}); falling back to server-relayed transfer (25 MB/file cap).`,
    );
  }

  private disableDirectTransfer(summary: SyncSummary, reason: string): void {
    this.directTransferAvailable = false;
    this.directTransferDisabledReason = "network";
    this.warnFallbackOnce(summary, reason);
  }

  private async ensureDirectTransferProbed(
    summary: SyncSummary,
    options?: { allowRetryMissingTools?: boolean },
  ): Promise<boolean> {
    if (this.directTransferAvailable === true) return true;
    if (
      this.directTransferAvailable === false &&
      !(
        options?.allowRetryMissingTools &&
        this.directTransferDisabledReason === "missing_tools"
      )
    ) {
      return false;
    }
    if (
      typeof this.storage.presignGet !== "function" ||
      typeof this.storage.presignPut !== "function"
    ) {
      this.directTransferAvailable = false;
      this.directTransferDisabledReason = "no_presign";
      return false;
    }
    const probe = await this.sandbox
      .exec(
        "command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1 && command -v gzip >/dev/null 2>&1 && [ -d /etc/ssl/certs ]",
        { workingDirectory: "/", timeoutSeconds: 10 },
      )
      .catch(() => ({ exitCode: 127, stdout: "", stderr: "" }));
    this.directTransferAvailable = probe.exitCode === 0;
    if (!this.directTransferAvailable) {
      this.directTransferDisabledReason = "missing_tools";
      this.warnFallbackOnce(summary, "missing curl, tar, gzip, or /etc/ssl/certs");
    } else {
      this.directTransferDisabledReason = null;
    }
    return this.directTransferAvailable;
  }

  private async downloadArchiveDirect(
    archiveKey: string,
    mountPath: string,
    summary: SyncSummary,
  ): Promise<"ok" | "fallback" | "error"> {
    const url = await this.storage.presignGet!(archiveKey, PRESIGN_TTL_SECONDS);
    const cfgLines = buildCurlConfigBlock([{ key: "url", value: url }]);
    const cmd = [
      buildCurlConfigWriteSnippet("cfg", cfgLines),
      `tarfile=$(mktemp)`,
      `trap 'rm -f "$cfg" "$tarfile"' EXIT`,
      `curl ${buildCurlCommonFlags(CURL_ARCHIVE_MAX_TIME_SECONDS).join(" ")} -K "$cfg" -o "$tarfile" && tar -xzf "$tarfile" -C ${shellQuote(mountPath)}`,
    ].join("\n");
    const res = await this.sandbox.exec(cmd, {
      workingDirectory: "/",
      timeoutSeconds: CURL_ARCHIVE_MAX_TIME_SECONDS + 30,
    });
    if (res.exitCode === 0) return "ok";
    const errPreview = res.stderr.trim().slice(0, 200);
    if (isCurlNetworkFailure(res.exitCode)) {
      console.warn(
        `[sandbox-sync] archive download network failure exit=${res.exitCode} mount=${mountPath}: ${errPreview}`,
      );
      this.disableDirectTransfer(summary, `curl exit ${res.exitCode} downloading archive`);
      return "fallback";
    }
    console.warn(
      `[sandbox-sync] archive download failed exit=${res.exitCode} mount=${mountPath}: ${errPreview}`,
    );
    return "error";
  }

  private async uploadFileDirect(
    storageKey: string,
    mountPath: string,
    relPath: string,
    summary: SyncSummary,
  ): Promise<"ok" | "fallback" | "symlink" | "error"> {
    const absPath = `${mountPath}/${relPath}`;
    const guard = await this.sandbox.exec(
      `[ ! -L ${shellQuote(absPath)} ] && [ -f ${shellQuote(absPath)} ] && real=$(readlink -f -- ${shellQuote(absPath)}) && root=$(readlink -f -- ${shellQuote(mountPath)}) && case "$real" in "$root"/*) true ;; *) exit 1 ;; esac`,
      { workingDirectory: "/", timeoutSeconds: 10 },
    );
    if (guard.exitCode !== 0) return "symlink";
    const url = await this.storage.presignPut!(storageKey, PRESIGN_TTL_SECONDS);
    const cfgLines = buildCurlConfigBlock([
      { key: "url", value: url },
      { key: "request", value: "PUT" },
      { key: "upload-file", value: absPath },
    ]);
    const cmd = [
      buildCurlConfigWriteSnippet("cfg", cfgLines),
      `curl ${buildCurlCommonFlags(CURL_FILE_MAX_TIME_SECONDS).join(" ")} -K "$cfg" -o /dev/null`,
    ].join("\n");
    const res = await this.sandbox.exec(cmd, {
      workingDirectory: "/",
      timeoutSeconds: CURL_FILE_MAX_TIME_SECONDS + 15,
    });
    if (res.exitCode === 0) return "ok";
    if (isCurlNetworkFailure(res.exitCode)) {
      this.disableDirectTransfer(summary, `curl exit ${res.exitCode} uploading file`);
      return "fallback";
    }
    return "error";
  }

  private async downloadFilesDirect(
    items: Array<{ key: string; relPath: string }>,
    mountPath: string,
    summary: SyncSummary,
  ): Promise<"ok" | "fallback"> {
    for (let i = 0; i < items.length; i += PRESIGN_BATCH_SIZE) {
      const batch = items.slice(i, i + PRESIGN_BATCH_SIZE);
      const cfgLines = (
        await Promise.all(
          batch.map(async (item) => {
            const url = await this.storage.presignGet!(item.key, PRESIGN_TTL_SECONDS);
            return [
              `url = "${escapeCurlConfigValue(url)}"`,
              `output = "${escapeCurlConfigValue(`${mountPath}/${item.relPath}`)}"`,
              "create-dirs",
            ].join("\n");
          }),
        )
      ).join("\nnext\n");
      const cmd = [
        buildCurlConfigWriteSnippet("cfg", cfgLines),
        `curl --parallel --parallel-max ${PULL_CONCURRENCY} ${buildCurlCommonFlags(CURL_FILE_MAX_TIME_SECONDS).join(" ")} -K "$cfg"`,
      ].join("\n");
      let res = await this.sandbox.exec(cmd, {
        workingDirectory: "/",
        timeoutSeconds: DOWNLOAD_BATCH_EXEC_TIMEOUT_SECONDS,
      });
      if (res.exitCode === 28) {
        console.warn(
          `[sandbox-sync] retrying batch ${i + 1}-${i + batch.length}/${items.length} for ${mountPath} after curl timeout`,
        );
        res = await this.sandbox.exec(cmd, {
          workingDirectory: "/",
          timeoutSeconds: DOWNLOAD_BATCH_EXEC_TIMEOUT_SECONDS,
        });
      }
      if (res.exitCode !== 0) {
        if (isCurlNetworkFailure(res.exitCode)) {
          this.disableDirectTransfer(summary, `curl exit ${res.exitCode} downloading files`);
          return "fallback";
        }
        summary.warnings.push(
          `${mountPath}: batch direct download failed (exit ${res.exitCode}); retrying via server`,
        );
        return "fallback";
      }
      console.info(
        `[sandbox-sync] pulled ${i + batch.length}/${items.length} files for ${mountPath}`,
      );
    }
    return "ok";
  }

  private async packAndPublishArchive(
    plan: SandboxMountPlan,
    targetGen: number,
    baseline: Map<string, BaselineEntry>,
    summary: SyncSummary,
    options?: { mode?: "exact" | "monotonic" },
  ): Promise<boolean> {
    if (!this.isDirectTransferEnabled || !this.storage.presignPut) return false;
    if (baseline.size === 0) return false;
    const t0 = Date.now();
    const archiveKey = archiveKeyForGen(plan.storagePrefix, targetGen);
    const manifestKey = manifestKeyForGen(plan.storagePrefix, targetGen);
    const uploadUrl = await this.storage.presignPut(
      archiveKey,
      PRESIGN_TTL_SECONDS,
      "application/gzip",
    );
    const cfgLines = buildCurlConfigBlock([
      { key: "url", value: uploadUrl },
      { key: "request", value: "PUT" },
      { key: "header", value: "Content-Type: application/gzip" },
    ]);
    const findList = [
      `find . -type f`,
      `-not -path './.offload/*' -not -path './.screenshots/*' -not -path './.sync-cache/*'`,
      `-not -path '*/node_modules/*' -not -path '*/.git/*'`,
      `-not -path '*/__pycache__/*' -not -path '*/.venv/*'`,
      `-not -path './skills/.index.json'`,
      `-size -${SANDBOX_MAX_FILE_BYTES + 1}c`,
      `-print0 2>/dev/null | head -z -n ${SANDBOX_MAX_FILES_PER_WORKSPACE}`,
    ].join(" ");
    const cmd = [
      buildCurlConfigWriteSnippet("cfg", cfgLines),
      `tarfile=$(mktemp)`,
      `lst=$(mktemp)`,
      `trap 'rm -f "$cfg" "$tarfile" "$lst"' EXIT`,
      `cd ${shellQuote(plan.mountPath)} && ${findList} > "$lst" &&`,
      `[ -s "$lst" ] && tar -czf "$tarfile" --null -T "$lst" &&`,
      `curl ${buildCurlCommonFlags(CURL_ARCHIVE_MAX_TIME_SECONDS).join(" ")} -K "$cfg" --upload-file "$tarfile" -o /dev/null`,
    ].join("\n");
    const res = await this.sandbox.exec(cmd, {
      workingDirectory: "/",
      timeoutSeconds: CURL_ARCHIVE_MAX_TIME_SECONDS + 30,
    });
    if (res.exitCode !== 0) {
      console.warn(
        `[sandbox-sync] pack archive failed mount=${plan.mountPath} gen=${targetGen} exit=${res.exitCode} stderr=${res.stderr.trim().slice(0, 200)}`,
      );
      if (isCurlNetworkFailure(res.exitCode)) {
        this.disableDirectTransfer(summary, `curl exit ${res.exitCode} uploading archive`);
      }
      return false;
    }

    const files: ArchiveManifest["files"] = {};
    for (const [relPath, entry] of baseline.entries()) {
      files[relPath] = {
        hash: entry.hash,
        size: entry.size,
        ...(entry.etag ? { etag: entry.etag } : {}),
      };
    }
    const manifest: ArchiveManifest = { gen: targetGen, files };
    await this.storage.write(
      manifestKey,
      JSON.stringify(manifest),
      "application/json",
    );
    const swapped = await setWorkspaceArchivePointer(
      plan.storagePrefix,
      { gen: targetGen, archiveKey, manifestKey },
      targetGen,
      this.storage,
      options,
    );
    if (!swapped) {
      console.info(
        `[sandbox-sync] archive pointer swap skipped mount=${plan.mountPath} gen=${targetGen} mode=${options?.mode ?? "exact"}`,
      );
      await Promise.all([
        this.storage.delete(archiveKey).catch(() => undefined),
        this.storage.delete(manifestKey).catch(() => undefined),
      ]);
      return false;
    }
    console.info(
      `[sandbox-sync] packed baseline mount=${plan.mountPath} gen=${targetGen} files=${baseline.size} mode=${options?.mode ?? "exact"} durMs=${Date.now() - t0}`,
    );
    return true;
  }

  private async pullPlanServerRelayed(
    plan: SandboxMountPlan,
    selected: Array<{ key: string; size: number; relPath: string }>,
    baseline: Map<string, BaselineEntry>,
    totalBytesRef: { value: number },
    summary: SyncSummary,
  ): Promise<boolean> {
    const parentDirs = new Set<string>();
    for (const item of selected) {
      const dir = path.posix.dirname(`${plan.mountPath}/${item.relPath}`);
      if (dir && dir !== "/") parentDirs.add(dir);
    }
    if (parentDirs.size > 0) {
      const dirCmd = [...parentDirs].map((d) => `mkdir -p ${shellQuote(d)}`).join(" && ");
      await this.sandbox.exec(dirCmd, { workingDirectory: "/", timeoutSeconds: 15 });
    }

    const maxFileBytes = SANDBOX_FALLBACK_MAX_FILE_BYTES;
    const maxTotalBytes = this.maxTotalBytes();
    let truncated = false;
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const idx = cursor;
        cursor += 1;
        const item = selected[idx];
        if (!item) return;
        if (item.size > maxFileBytes) {
          summary.skippedFiles += 1;
          truncated = true;
          summary.warnings.push(
            `${plan.mountPath}/${item.relPath}: exceeds ${Math.round(maxFileBytes / (1024 * 1024))} MB fallback sync limit`,
          );
          continue;
        }
        if (totalBytesRef.value + item.size > maxTotalBytes) {
          summary.skippedFiles += 1;
          truncated = true;
          continue;
        }
        const bytes = await this.storage.read(item.key).catch(() => null);
        if (!bytes) continue;
        if (bytes.byteLength > maxFileBytes) {
          summary.skippedFiles += 1;
          truncated = true;
          continue;
        }
        if (totalBytesRef.value + bytes.byteLength > maxTotalBytes) {
          summary.skippedFiles += 1;
          truncated = true;
          continue;
        }
        const head =
          typeof this.storage.head === "function"
            ? await this.storage.head(item.key).catch(() => null)
            : null;
        totalBytesRef.value += bytes.byteLength;
        await this.sandbox.writeFile(`${plan.mountPath}/${item.relPath}`, bytes);
        baseline.set(item.relPath, {
          hash: sha256Hex(bytes),
          size: bytes.byteLength,
          ...(head?.etag ? { etag: head.etag } : {}),
        });
        summary.pulledFiles += 1;
        summary.pulledBytes += bytes.byteLength;
      }
    };

    const workers = Array.from(
      { length: Math.min(PULL_CONCURRENCY, Math.max(1, selected.length)) },
      () => worker(),
    );
    await Promise.all(workers);
    return truncated;
  }

  private parseValidArchiveManifest(
    manifestBuf: Buffer | null,
    expectedGen: number,
  ): ArchiveManifest | null {
    if (!manifestBuf) return null;
    try {
      const parsed = JSON.parse(manifestBuf.toString("utf8")) as Partial<ArchiveManifest>;
      if (
        parsed &&
        parsed.gen === expectedGen &&
        parsed.files &&
        typeof parsed.files === "object"
      ) {
        return parsed as ArchiveManifest;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async pullPlanDeltaFromBaseline(
    plan: SandboxMountPlan,
    pointer: { gen: number; archiveKey: string; manifestKey: string },
    currentGen: number,
    baseline: Map<string, BaselineEntry>,
    totalBytesRef: { value: number },
    maxTotalBytes: number,
    summary: SyncSummary,
  ): Promise<boolean> {
    const manifestBuf = await this.storage.read(pointer.manifestKey).catch(() => null);
    const manifest = this.parseValidArchiveManifest(manifestBuf, pointer.gen);
    if (!manifest) return false;

    let objects: Awaited<ReturnType<SyncStorage["list"]>>;
    try {
      objects = await this.storage.list(plan.storagePrefix, {
        limit: SANDBOX_MAX_FILES_PER_WORKSPACE * 2,
      });
    } catch {
      summary.warnings.push(
        `${plan.mountPath}: failed to list objects during delta pull; falling back to full pull`,
      );
      return false;
    }

    const archiveRes = await this.downloadArchiveDirect(
      pointer.archiveKey,
      plan.mountPath,
      summary,
    );
    if (archiveRes !== "ok") {
      summary.warnings.push(
        `${plan.mountPath}: baseline archive gen ${pointer.gen} unavailable (${archiveRes}); falling back to full pull`,
      );
      return false;
    }

    const prefixWithSlash = `${plan.storagePrefix}/`;
    const candidates = objects
      .map((obj) => ({
        key: obj.key,
        size: obj.size,
        etag: normalizeEtag(obj.etag),
        relPath: obj.key.startsWith(prefixWithSlash) ? obj.key.slice(prefixWithSlash.length) : "",
      }))
      .filter((item) => item.relPath && !isSkippedForPull(item.relPath));

    let truncated = false;
    if (candidates.length > SANDBOX_MAX_FILES_PER_WORKSPACE) {
      truncated = true;
      summary.skippedFiles += candidates.length - SANDBOX_MAX_FILES_PER_WORKSPACE;
      summary.warnings.push(
        `${plan.mountPath}: truncated at ${SANDBOX_MAX_FILES_PER_WORKSPACE} files`,
      );
    }
    const selected = candidates.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE);

    const eligible: Array<{ key: string; size: number; etag?: string; relPath: string }> = [];
    const eligibleRelPaths = new Set<string>();
    const skippedDueToLimit = new Set<string>();
    for (const item of selected) {
      if (item.size > SANDBOX_MAX_FILE_BYTES) {
        summary.skippedFiles += 1;
        truncated = true;
        skippedDueToLimit.add(item.relPath);
        summary.warnings.push(
          `${plan.mountPath}/${item.relPath}: exceeds 100 MB sync limit`,
        );
        continue;
      }
      if (totalBytesRef.value + item.size > maxTotalBytes) {
        summary.skippedFiles += 1;
        truncated = true;
        skippedDueToLimit.add(item.relPath);
        continue;
      }
      totalBytesRef.value += item.size;
      eligible.push(item);
      eligibleRelPaths.add(item.relPath);
    }

    const unchanged: Array<{ size: number }> = [];
    const deltaPull: Array<{ key: string; size: number; etag?: string; relPath: string }> = [];
    let addedCount = 0;
    let modifiedCount = 0;

    for (const item of eligible) {
      const baseEntry = manifest.files[item.relPath];
      const baseEtag = normalizeEtag(baseEntry?.etag);
      if (
        baseEntry &&
        typeof baseEntry.hash === "string" &&
        typeof baseEntry.size === "number" &&
        item.size === baseEntry.size &&
        item.etag !== undefined &&
        baseEtag !== undefined &&
        item.etag === baseEtag
      ) {
        baseline.set(item.relPath, {
          hash: baseEntry.hash,
          size: baseEntry.size,
          etag: baseEtag,
        });
        unchanged.push(item);
        continue;
      }
      if (baseEntry) {
        modifiedCount += 1;
      } else {
        addedCount += 1;
      }
      deltaPull.push(item);
    }

    const toDelete: string[] = [];
    if (!truncated) {
      for (const relPath of Object.keys(manifest.files)) {
        if (eligibleRelPaths.has(relPath) || skippedDueToLimit.has(relPath)) continue;
        if (!isSafeDeltaRelPath(relPath)) {
          summary.warnings.push(
            `${plan.mountPath}: skipped unsafe path in baseline manifest during delta delete`,
          );
          continue;
        }
        toDelete.push(relPath);
      }
    }

    for (let i = 0; i < toDelete.length; i += DELTA_EXEC_BATCH_SIZE) {
      const batch = toDelete.slice(i, i + DELTA_EXEC_BATCH_SIZE);
      const rmCmd = `rm -f -- ${batch
        .map((relPath) => shellQuote(`${plan.mountPath}/${relPath}`))
        .join(" ")}`;
      const rmRes = await this.sandbox.exec(rmCmd, {
        workingDirectory: "/",
        timeoutSeconds: 30,
      });
      if (rmRes.exitCode !== 0) {
        summary.warnings.push(
          `${plan.mountPath}: failed to remove ${batch.length} deleted file(s) during delta pull`,
        );
      }
    }

    for (const item of unchanged) {
      summary.pulledFiles += 1;
      summary.pulledBytes += item.size;
    }

    let missingHashForCompact = false;
    if (deltaPull.length > 0) {
      let deltaDirectOk = false;
      if (this.isDirectTransferEnabled) {
        const dlRes = await this.downloadFilesDirect(deltaPull, plan.mountPath, summary);
        if (dlRes === "ok") {
          deltaDirectOk = true;
          const hashByRel = new Map<string, string>();
          if (deltaPull.length <= DELTA_EXEC_BATCH_SIZE) {
            const hashCmd = `cd ${shellQuote(plan.mountPath)} && sha256sum -z -- ${deltaPull
              .map((item) => shellQuote(item.relPath))
              .join(" ")}`;
            const hashRes = await this.sandbox.exec(hashCmd, {
              workingDirectory: "/",
              timeoutSeconds: 30,
            });
            if (hashRes.exitCode === 0) {
              for (const rec of parseSha256ZOutput(hashRes.stdout)) {
                hashByRel.set(rec.relPath, rec.hash);
              }
            }
          } else {
            const scanRes = await this.sandbox.exec(
              buildBatchedScanCommand(plan.mountPath, SANDBOX_MAX_FILE_BYTES),
              { workingDirectory: "/", timeoutSeconds: 60 },
            );
            if (scanRes.exitCode === 0) {
              for (const rec of parseBatchedScanOutput(scanRes.stdout)) {
                hashByRel.set(rec.relPath, rec.hash);
              }
            }
          }
          for (const item of deltaPull) {
            let etag = item.etag;
            if (!etag && item.size > SANDBOX_FALLBACK_MAX_FILE_BYTES && typeof this.storage.head === "function") {
              const head = await this.storage.head(item.key).catch(() => null);
              etag = normalizeEtag(head?.etag);
            }
            const hash = hashByRel.get(item.relPath);
            if (hash) {
              baseline.set(item.relPath, {
                hash,
                size: item.size,
                ...(etag ? { etag } : {}),
              });
            } else {
              missingHashForCompact = true;
            }
            summary.pulledFiles += 1;
            summary.pulledBytes += item.size;
          }
        }
      }
      if (!deltaDirectOk) {
        for (const item of deltaPull) {
          totalBytesRef.value = Math.max(0, totalBytesRef.value - item.size);
        }
        const relayTruncated = await this.pullPlanServerRelayed(
          plan,
          deltaPull,
          baseline,
          totalBytesRef,
          summary,
        );
        if (relayTruncated) truncated = true;
      }
    }

    const changedOrDeleted = deltaPull.length + toDelete.length;
    const total = Math.max(1, eligible.length);
    const shouldCompact =
      !truncated &&
      !missingHashForCompact &&
      this.isDirectTransferEnabled &&
      baseline.size > 0 &&
      (changedOrDeleted > ARCHIVE_COMPACT_MIN_DELTA_COUNT ||
        changedOrDeleted / total > ARCHIVE_COMPACT_MAX_DELTA_RATIO);
    const compacted = shouldCompact
      ? await this.packAndPublishArchive(plan, currentGen, baseline, summary).catch(() => false)
      : false;

    console.info(
      `[sandbox-sync] delta pull ${plan.mountPath}: baseGen=${pointer.gen} currentGen=${currentGen} added=${addedCount} modified=${modifiedCount} deleted=${toDelete.length} unchanged=${unchanged.length} compacted=${compacted ? "yes" : "no"}`,
    );
    return true;
  }

  async pullAll(): Promise<SyncSummary> {
    const summary: SyncSummary = {
      pulledFiles: 0,
      pulledBytes: 0,
      pushedFiles: 0,
      deletedFiles: 0,
      skippedFiles: 0,
      warnings: [],
    };
    if (this.plans.length === 0) {
      this.pulled = true;
      return summary;
    }

    const mkdirCmd = this.plans.map((p) => `mkdir -p ${shellQuote(p.mountPath)}`).join(" && ");
    await this.sandbox.exec(mkdirCmd, { workingDirectory: "/", timeoutSeconds: 15 });
    const canDirectInitial = await this.ensureDirectTransferProbed(summary);
    const totalBytesRef = { value: 0 };
    const maxTotalBytes = this.maxTotalBytes();

    for (const plan of this.plans) {
      const planStartMs = Date.now();
      const baseline = new Map<string, BaselineEntry>();
      this.baselines.set(plan.mountPath, baseline);

      const currentGen = await getWorkspaceArchiveGen(plan.storagePrefix);
      this.pulledGens.set(plan.storagePrefix, currentGen);

      // Fast path (clean tarball) or dirty baseline path (base tarball + ETag delta patch).
      if (canDirectInitial && this.isDirectTransferEnabled) {
        const pointer = await getWorkspaceArchivePointer(plan.storagePrefix);
        if (pointer && pointer.gen === currentGen) {
          const manifestBuf = await this.storage.read(pointer.manifestKey).catch(() => null);
          const manifest = this.parseValidArchiveManifest(manifestBuf, currentGen);
          if (manifest) {
            const archiveRes = await this.downloadArchiveDirect(
              pointer.archiveKey,
              plan.mountPath,
              summary,
            );
            if (archiveRes === "ok") {
              let cleanCount = 0;
              for (const [relPath, entry] of Object.entries(manifest.files)) {
                if (
                  !entry ||
                  typeof entry.hash !== "string" ||
                  typeof entry.size !== "number"
                ) {
                  continue;
                }
                const etag = normalizeEtag(entry.etag);
                baseline.set(relPath, {
                  hash: entry.hash,
                  size: entry.size,
                  ...(etag ? { etag } : {}),
                });
                summary.pulledFiles += 1;
                summary.pulledBytes += entry.size;
                totalBytesRef.value += entry.size;
                cleanCount += 1;
              }
              console.info(
                `[sandbox-sync] clean tarball pull ${plan.mountPath}: gen=${currentGen} files=${cleanCount} durMs=${Date.now() - planStartMs}`,
              );
              if (!plan.writable) {
                await this.sandbox
                  .exec(`chmod -R a-w ${shellQuote(plan.mountPath)}`, {
                    workingDirectory: "/",
                    timeoutSeconds: 15,
                  })
                  .catch(() => undefined);
              }
              continue;
            }
          }
        } else if (pointer && pointer.gen < currentGen) {
          const patched = await this.pullPlanDeltaFromBaseline(
            plan,
            pointer,
            currentGen,
            baseline,
            totalBytesRef,
            maxTotalBytes,
            summary,
          );
          if (patched) {
            if (!plan.writable) {
              await this.sandbox
                .exec(`chmod -R a-w ${shellQuote(plan.mountPath)}`, {
                  workingDirectory: "/",
                  timeoutSeconds: 15,
                })
                .catch(() => undefined);
            }
            continue;
          }
          // Reset partial state before full fallback pull.
          baseline.clear();
        }
      }

      // Cold path (no usable baseline tarball): list individual objects and sync them.
      const objects = await this.storage
        .list(plan.storagePrefix, { limit: SANDBOX_MAX_FILES_PER_WORKSPACE * 2 })
        .catch(() => []);
      const prefixWithSlash = `${plan.storagePrefix}/`;
      const candidates = objects
        .map((obj) => ({
          key: obj.key,
          size: obj.size,
          etag: normalizeEtag(obj.etag),
          relPath: obj.key.startsWith(prefixWithSlash) ? obj.key.slice(prefixWithSlash.length) : "",
        }))
        .filter((item) => item.relPath && !isSkippedForPull(item.relPath));

      let truncated = false;
      if (candidates.length > SANDBOX_MAX_FILES_PER_WORKSPACE) {
        truncated = true;
        summary.skippedFiles += candidates.length - SANDBOX_MAX_FILES_PER_WORKSPACE;
        summary.warnings.push(
          `${plan.mountPath}: truncated at ${SANDBOX_MAX_FILES_PER_WORKSPACE} files`,
        );
      }
      const selected = candidates.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE);

      let directPullSucceeded = false;
      if (this.isDirectTransferEnabled && selected.length > 0) {
        const eligible: Array<{ key: string; size: number; etag?: string; relPath: string }> = [];
        for (const item of selected) {
          if (item.size > SANDBOX_MAX_FILE_BYTES) {
            summary.skippedFiles += 1;
            truncated = true;
            summary.warnings.push(
              `${plan.mountPath}/${item.relPath}: exceeds 100 MB sync limit`,
            );
            continue;
          }
          if (totalBytesRef.value + item.size > maxTotalBytes) {
            summary.skippedFiles += 1;
            truncated = true;
            continue;
          }
          totalBytesRef.value += item.size;
          eligible.push(item);
        }
        if (eligible.length > 0) {
          const dlRes = await this.downloadFilesDirect(eligible, plan.mountPath, summary);
          if (dlRes === "ok") {
            directPullSucceeded = true;
            const etagByRel = new Map<string, string>();
            for (const item of eligible) {
              if (item.etag) etagByRel.set(item.relPath, item.etag);
            }
            // Populate exact sha256 baseline with a single batched scan inside sandbox.
            const scanRes = await this.sandbox.exec(
              buildBatchedScanCommand(plan.mountPath, SANDBOX_MAX_FILE_BYTES),
              { workingDirectory: "/", timeoutSeconds: 60 },
            );
            if (scanRes.exitCode === 0) {
              for (const rec of parseBatchedScanOutput(scanRes.stdout)) {
                const etag = etagByRel.get(rec.relPath);
                baseline.set(rec.relPath, {
                  hash: rec.hash,
                  size: rec.size,
                  ...(etag ? { etag } : {}),
                });
              }
            }
            if (typeof this.storage.head === "function") {
              for (const item of eligible) {
                if (item.size <= SANDBOX_FALLBACK_MAX_FILE_BYTES) continue;
                const existing = baseline.get(item.relPath);
                if (!existing || existing.etag) continue;
                const head = await this.storage.head(item.key).catch(() => null);
                const headEtag = normalizeEtag(head?.etag);
                if (headEtag) {
                  existing.etag = headEtag;
                }
              }
            }
            for (const item of eligible) {
              summary.pulledFiles += 1;
              summary.pulledBytes += item.size;
            }
          } else {
            // Rewind budget accounting before server-relayed retry.
            for (const item of eligible) {
              totalBytesRef.value = Math.max(0, totalBytesRef.value - item.size);
            }
          }
        } else {
          directPullSucceeded = true;
        }
      }

      if (!directPullSucceeded) {
        const relayTruncated = await this.pullPlanServerRelayed(
          plan,
          selected,
          baseline,
          totalBytesRef,
          summary,
        );
        if (relayTruncated) truncated = true;
        console.info(
          `[sandbox-sync] server-relayed pull ${plan.mountPath}: gen=${currentGen} files=${baseline.size} durMs=${Date.now() - planStartMs}`,
        );
      } else if (!truncated && baseline.size > 0) {
        console.info(
          `[sandbox-sync] cold direct pull ${plan.mountPath}: gen=${currentGen} files=${baseline.size} durMs=${Date.now() - planStartMs}`,
        );
        // Use monotonic CAS so concurrent writes mid-pull don't discard this fresh baseline tarball.
        await this.packAndPublishArchive(plan, currentGen, baseline, summary, {
          mode: "monotonic",
        }).catch((err) => {
          console.warn(
            `[sandbox-sync] cold baseline publish failed mount=${plan.mountPath} gen=${currentGen}:`,
            err instanceof Error ? err.message : String(err),
          );
          return false;
        });
      }

      if (!plan.writable) {
        await this.sandbox
          .exec(`chmod -R a-w ${shellQuote(plan.mountPath)}`, {
            workingDirectory: "/",
            timeoutSeconds: 15,
          })
          .catch(() => undefined);
      }
    }

    this.pulled = true;
    return summary;
  }

  /**
   * Mirror a single cloud `write_file`/`edit_file` into the already-booted
   * sandbox so subsequent `exec` commands see the update immediately.
   */
  async mirrorWrite(storagePrefix: string, relPath: string, data: string | Buffer): Promise<void> {
    if (!this.pulled) return;
    const plan = this.plansByPrefix.get(storagePrefix);
    if (!plan || !plan.writable) return;
    let cleanRel = relPath.replace(/\\/g, "/").trim();
    const mountPrefix = plan.mountPath.replace(/\/+$/, "");
    if (cleanRel === mountPrefix) return;
    if (cleanRel.startsWith(`${mountPrefix}/`)) {
      cleanRel = cleanRel.slice(mountPrefix.length + 1);
    }
    cleanRel = cleanRel.replace(/^\.?\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!cleanRel || cleanRel.includes("..") || isSkippedForPull(cleanRel)) return;
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (bytes.byteLength > SANDBOX_MAX_FILE_BYTES) return;
    const absPath = `${plan.mountPath}/${cleanRel}`;
    const parent = path.posix.dirname(absPath);
    if (parent && parent !== plan.mountPath) {
      await this.sandbox
        .exec(`mkdir -p ${shellQuote(parent)}`, { workingDirectory: "/", timeoutSeconds: 10 })
        .catch(() => undefined);
    }
    await this.sandbox.writeFile(absPath, bytes);
    let baseline = this.baselines.get(plan.mountPath);
    if (!baseline) {
      baseline = new Map();
      this.baselines.set(plan.mountPath, baseline);
    }
    baseline.set(cleanRel, { hash: sha256Hex(bytes), size: bytes.byteLength });
  }

  private async checkRemoteConflict(
    storageKey: string,
    localHash: string,
    prev: BaselineEntry | undefined,
  ): Promise<
    | { status: "ok"; existingSize: number }
    | { status: "skip_identical"; existingSize: number; hash: string; etag?: string }
    | { status: "conflict"; existingSize: number; hash?: string; etag?: string }
  > {
    if (typeof this.storage.head === "function") {
      // Do not swallow transient S3 errors here — only true 404/NoSuchKey returns null.
      const head = await this.storage.head(storageKey);
      if (!head) {
        return { status: "ok", existingSize: 0 };
      }
      if (prev?.etag && head.etag && head.etag === prev.etag) {
        return { status: "ok", existingSize: head.size };
      }
      if (head.size > SANDBOX_FALLBACK_MAX_FILE_BYTES) {
        if (!prev || head.size !== prev.size || (head.etag && prev.etag !== head.etag)) {
          return { status: "conflict", existingSize: head.size, etag: head.etag };
        }
        return { status: "ok", existingSize: head.size };
      }
      const currentRemote = await this.storage.read(storageKey);
      if (!currentRemote) return { status: "ok", existingSize: 0 };
      const remoteHash = sha256Hex(currentRemote);
      if (remoteHash === localHash) {
        return {
          status: "skip_identical",
          existingSize: currentRemote.byteLength,
          hash: remoteHash,
          etag: head.etag,
        };
      }
      if (!prev || remoteHash !== prev.hash) {
        return {
          status: "conflict",
          existingSize: currentRemote.byteLength,
          hash: remoteHash,
          etag: head.etag,
        };
      }
      return { status: "ok", existingSize: currentRemote.byteLength };
    }

    const currentRemote = await this.storage.read(storageKey);
    if (!currentRemote) return { status: "ok", existingSize: 0 };
    const remoteHash = sha256Hex(currentRemote);
    if (remoteHash === localHash) {
      return {
        status: "skip_identical",
        existingSize: currentRemote.byteLength,
        hash: remoteHash,
      };
    }
    if (!prev || remoteHash !== prev.hash) {
      return {
        status: "conflict",
        existingSize: currentRemote.byteLength,
        hash: remoteHash,
      };
    }
    return { status: "ok", existingSize: currentRemote.byteLength };
  }

  async pushAll(): Promise<SyncSummary> {
    const summary: SyncSummary = {
      pulledFiles: 0,
      pulledBytes: 0,
      pushedFiles: 0,
      deletedFiles: 0,
      skippedFiles: 0,
      warnings: [],
    };
    if (!this.pulled) return summary;

    await this.ensureDirectTransferProbed(summary, { allowRetryMissingTools: true });
    const maxTotalBytes = this.maxTotalBytes();
    let reservedBytes = 0;

    for (const plan of this.plans) {
      if (!plan.writable) continue;
      await withStoragePrefixLock(plan.storagePrefix, async () => {
        const baseline = this.baselines.get(plan.mountPath) ?? new Map<string, BaselineEntry>();
        this.baselines.set(plan.mountPath, baseline);
        const pulledGen = this.pulledGens.get(plan.storagePrefix);
        const startGen = await getWorkspaceArchiveGen(plan.storagePrefix);

        const activeMaxFileBytes = this.isDirectTransferEnabled
          ? SANDBOX_MAX_FILE_BYTES
          : SANDBOX_FALLBACK_MAX_FILE_BYTES;
        const scan = await this.sandbox.exec(
          buildBatchedScanCommand(plan.mountPath, activeMaxFileBytes),
          { workingDirectory: "/", timeoutSeconds: 60 },
        );
        if (scan.exitCode !== 0) {
          summary.warnings.push(`${plan.mountPath}: push scan failed (exit ${scan.exitCode})`);
          return;
        }

        const records = parseBatchedScanOutput(scan.stdout);
        let truncated = records.length > SANDBOX_MAX_FILES_PER_WORKSPACE;
        const seen = new Set<string>();
        let ownerUsedBytes = 0;
        let hasChanges = false;
        let hasConflict = false;

        const candidates: Array<{ hash: string; size: number; relPath: string }> = [];
        for (const record of records.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE)) {
          const { hash, size, relPath } = record;
          if (isSkippedRelativePath(relPath) || relPath.includes("\n") || relPath.includes("\r")) {
            summary.skippedFiles += 1;
            continue;
          }
          seen.add(relPath);
          const prev = baseline.get(relPath);
          if (prev && prev.hash === hash) continue;
          const fileCap = this.isDirectTransferEnabled
            ? SANDBOX_MAX_FILE_BYTES
            : SANDBOX_FALLBACK_MAX_FILE_BYTES;
          if (!Number.isFinite(size) || size < 0 || size > fileCap) {
            summary.skippedFiles += 1;
            truncated = true;
            continue;
          }
          candidates.push(record);
        }

        if (plan.ownerUserId && candidates.length > 0) {
          try {
            const { usedBytes } = await getUserWorkspaceUsage(plan.ownerUserId, this.storage);
            ownerUsedBytes = usedBytes;
          } catch {
            ownerUsedBytes = 0;
          }
        }

        let cursor = 0;
        const pushWorker = async () => {
          for (;;) {
            const idx = cursor;
            cursor += 1;
            const record = candidates[idx];
            if (!record) return;
            const { hash, size, relPath } = record;
            const prev = baseline.get(relPath);
            if (reservedBytes + size > maxTotalBytes) {
              summary.skippedFiles += 1;
              truncated = true;
              summary.warnings.push(
                `${plan.mountPath}/${relPath}: total sync byte cap (${maxTotalBytes}) reached`,
              );
              continue;
            }
            const storageKey = `${plan.storagePrefix}/${relPath}`;
            let totalReserved = size;
            let ownerReservedDelta = 0;
            reservedBytes += totalReserved;
            try {
              const conflictCheck = await this.checkRemoteConflict(storageKey, hash, prev);
              if (conflictCheck.status === "skip_identical") {
                reservedBytes -= totalReserved;
                totalReserved = 0;
                baseline.set(relPath, {
                  hash: conflictCheck.hash,
                  size: conflictCheck.existingSize,
                  ...(conflictCheck.etag ? { etag: conflictCheck.etag } : {}),
                });
                continue;
              }
              if (conflictCheck.status === "conflict") {
                reservedBytes -= totalReserved;
                totalReserved = 0;
                hasConflict = true;
                if (conflictCheck.hash) {
                  baseline.set(relPath, {
                    hash: conflictCheck.hash,
                    size: conflictCheck.existingSize,
                    ...(conflictCheck.etag ? { etag: conflictCheck.etag } : {}),
                  });
                }
                summary.skippedFiles += 1;
                summary.warnings.push(
                  `${plan.mountPath}/${relPath}: conflict detected; kept newer remote copy`,
                );
                continue;
              }
              const existingSize = conflictCheck.existingSize;
              if (plan.ownerUserId) {
                const delta = size - existingSize;
                if (ownerUsedBytes + delta > config.workspaceQuotaBytes) {
                  reservedBytes -= totalReserved;
                  totalReserved = 0;
                  summary.skippedFiles += 1;
                  summary.warnings.push(
                    `${plan.mountPath}/${relPath}: skipped (workspace storage quota exceeded)`,
                  );
                  continue;
                }
                ownerReservedDelta = delta;
                ownerUsedBytes += ownerReservedDelta;
              }

              let uploadedBytes = size;
              let uploadedDirect = false;
              if (this.isDirectTransferEnabled) {
                const directRes = await this.uploadFileDirect(
                  storageKey,
                  plan.mountPath,
                  relPath,
                  summary,
                );
                if (directRes === "symlink") {
                  reservedBytes -= totalReserved;
                  totalReserved = 0;
                  ownerUsedBytes -= ownerReservedDelta;
                  ownerReservedDelta = 0;
                  summary.skippedFiles += 1;
                  summary.warnings.push(
                    `${plan.mountPath}/${relPath}: skipped (symbolic link refused)`,
                  );
                  continue;
                }
                if (directRes === "ok") {
                  uploadedDirect = true;
                }
              }

              if (!uploadedDirect) {
                const readRes = await readSandboxFileNoFollow(
                  this.sandbox,
                  plan.mountPath,
                  relPath,
                  SANDBOX_FALLBACK_MAX_FILE_BYTES,
                );
                if (!readRes.ok) {
                  reservedBytes -= totalReserved;
                  totalReserved = 0;
                  ownerUsedBytes -= ownerReservedDelta;
                  ownerReservedDelta = 0;
                  summary.skippedFiles += 1;
                  summary.warnings.push(
                    `${plan.mountPath}/${relPath}: skipped (${readRes.detail})`,
                  );
                  continue;
                }
                const bytes = readRes.bytes;
                if (bytes.byteLength > SANDBOX_FALLBACK_MAX_FILE_BYTES) {
                  reservedBytes -= totalReserved;
                  totalReserved = 0;
                  ownerUsedBytes -= ownerReservedDelta;
                  ownerReservedDelta = 0;
                  summary.skippedFiles += 1;
                  summary.warnings.push(
                    `${plan.mountPath}/${relPath}: skipped (exceeds ${SANDBOX_FALLBACK_MAX_FILE_BYTES} bytes after read)`,
                  );
                  continue;
                }
                const totalAdjust = bytes.byteLength - totalReserved;
                if (reservedBytes + totalAdjust > maxTotalBytes) {
                  reservedBytes -= totalReserved;
                  totalReserved = 0;
                  ownerUsedBytes -= ownerReservedDelta;
                  ownerReservedDelta = 0;
                  summary.skippedFiles += 1;
                  truncated = true;
                  summary.warnings.push(
                    `${plan.mountPath}/${relPath}: total sync byte cap (${maxTotalBytes}) reached`,
                  );
                  continue;
                }
                if (plan.ownerUserId) {
                  const newDelta = bytes.byteLength - existingSize;
                  const deltaAdjust = newDelta - ownerReservedDelta;
                  if (ownerUsedBytes + deltaAdjust > config.workspaceQuotaBytes) {
                    reservedBytes -= totalReserved;
                    totalReserved = 0;
                    ownerUsedBytes -= ownerReservedDelta;
                    ownerReservedDelta = 0;
                    summary.skippedFiles += 1;
                    summary.warnings.push(
                      `${plan.mountPath}/${relPath}: skipped (workspace storage quota exceeded)`,
                    );
                    continue;
                  }
                  ownerUsedBytes += deltaAdjust;
                  ownerReservedDelta = newDelta;
                }
                reservedBytes += totalAdjust;
                totalReserved = bytes.byteLength;
                await this.storage.write(storageKey, bytes);
                uploadedBytes = bytes.byteLength;
              }

              const newHead =
                typeof this.storage.head === "function"
                  ? await this.storage.head(storageKey).catch(() => null)
                  : null;
              baseline.set(relPath, {
                hash,
                size: uploadedBytes,
                ...(newHead?.etag ? { etag: newHead.etag } : {}),
              });
              summary.pushedFiles += 1;
              hasChanges = true;
              if (plan.isDefault && (relPath === "skills" || relPath.startsWith("skills/"))) {
                summary.skillsChanged = true;
              }
            } catch (error) {
              reservedBytes -= totalReserved;
              ownerUsedBytes -= ownerReservedDelta;
              summary.warnings.push(
                `${plan.mountPath}/${relPath}: failed to push (${error instanceof Error ? error.message : String(error)})`,
              );
            }
          }
        };

        const workerCount = Math.min(PUSH_CONCURRENCY, candidates.length);
        if (workerCount > 0) {
          await Promise.all(Array.from({ length: workerCount }, () => pushWorker()));
        }

        // Only propagate deletions for previously synced files when the scan
        // completed without hitting the file-count or total-byte cap.
        if (!truncated) {
          for (const [relPath, prev] of [...baseline.entries()]) {
            if (seen.has(relPath)) continue;
            const storageKey = `${plan.storagePrefix}/${relPath}`;
            try {
              const delCheck = await this.checkRemoteConflict(storageKey, "", prev);
              if (delCheck.status === "conflict") {
                hasConflict = true;
                if (delCheck.hash) {
                  baseline.set(relPath, {
                    hash: delCheck.hash,
                    size: delCheck.existingSize,
                    ...(delCheck.etag ? { etag: delCheck.etag } : {}),
                  });
                }
                summary.warnings.push(
                  `${plan.mountPath}/${relPath}: skipped delete because remote copy changed`,
                );
                continue;
              }
              if (delCheck.status === "ok" && delCheck.existingSize === 0) {
                baseline.delete(relPath);
                continue;
              }
              await this.storage.delete(storageKey);
              baseline.delete(relPath);
              summary.deletedFiles += 1;
              hasChanges = true;
              if (plan.isDefault && (relPath === "skills" || relPath.startsWith("skills/"))) {
                summary.skillsChanged = true;
              }
            } catch {
              // best effort
            }
          }
        }

        if (hasChanges) {
          const nextGen = await invalidateWorkspaceArchive(plan.storagePrefix);
          const noExternalWrites =
            !hasConflict &&
            !truncated &&
            pulledGen !== undefined &&
            startGen === pulledGen &&
            nextGen === startGen + 1;
          if (noExternalWrites && this.isDirectTransferEnabled && baseline.size > 0) {
            const packed = await this.packAndPublishArchive(
              plan,
              nextGen,
              baseline,
              summary,
            ).catch((err) => {
              console.warn(
                `[sandbox-sync] push baseline publish failed mount=${plan.mountPath} gen=${nextGen}:`,
                err instanceof Error ? err.message : String(err),
              );
              return false;
            });
            if (packed) {
              this.pulledGens.set(plan.storagePrefix, nextGen);
            }
          }
        }
      });
    }

    return summary;
  }
}
