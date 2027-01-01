import { CLOUD_HOME, ENVIRONMENT_ROOTS, homeRelativePath, isHomeFile, isSkillPath, SKILL_METADATA, SKILLS_DIR } from "@helloovo/shared";
import path from "node:path";
import { config } from "../config.js";
import { getRedisClient, withRedisLock } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import { getUserWorkspaceUsage, withWorkspaceMutation } from "../storage/quota.js";
import { assertFolderWrite, within } from "../workspaces/folder-access.js";
import type { AccessibleWorkspaceInfo } from "../security/access.js";
import type { WorkspaceStorage } from "../storage/index.js";
import {
  archiveKeyForGen,
  getOrBuildWorkspaceArchive,
  getWorkspaceArchiveGen,
  getWorkspaceArchivePointer,
  invalidateWorkspaceArchive,
  manifestKeyForGen,
  setWorkspaceArchivePointer,
  type WorkspaceArchivePointer,
} from "./workspace-archive-cache.js";
import { reconcileWarmFile } from "./sandbox-patch.js";
import { syncLayout } from "./sandbox-layout.js";
import { relaySharedArchive } from "./shared-archive.js";
import type { SandboxExecResult, SandboxInstance } from "./sandbox.js";

export const SANDBOX_MAX_FILES_PER_WORKSPACE = 10_000;
export const SANDBOX_MAX_FILE_BYTES = 100 * 1024 * 1024;
export const SANDBOX_FALLBACK_MAX_FILE_BYTES = 25 * 1024 * 1024;
const PULL_CONCURRENCY = 24;
const PUSH_CONCURRENCY = 10;
const PRESIGN_TTL_SECONDS = 300;
const PRESIGN_BATCH_SIZE = 200;
const CURL_CONNECT_TIMEOUT_SECONDS = 8;
const CURL_SPEED_LIMIT_BPS = 10_240;
const CURL_SPEED_TIME_SECONDS = 15;
const CURL_FILE_MAX_TIME_SECONDS = 60;
const CURL_ARCHIVE_MAX_TIME_SECONDS = 120;
const ARCHIVE_EXEC_TIMEOUT_SECONDS = CURL_ARCHIVE_MAX_TIME_SECONDS + 30;
const DOWNLOAD_BATCH_EXEC_TIMEOUT_SECONDS = 180;
const CURL_MAX_TRANSIENT_RETRIES = 2;
const CURL_CONSECUTIVE_DISABLE_THRESHOLD = 3;
const CURL_RETRY_DELAYS_MS = [150, 400] as const;
const ARCHIVE_COMPACT_MIN_DELTA_COUNT = 20;
const ARCHIVE_COMPACT_MAX_DELTA_RATIO = 0.15;
const DELTA_EXEC_BATCH_SIZE = 200;
const LARGE_SECTION = "__OVO_OVERSIZED__";
const SIZE_SECTION_MARKER = "__OVO_SIZES__";

const SKIP_TOP_DIRS = [".offload", ".screenshots", ".sync-cache"];
const SKIP_PUSH_SEGMENTS = new Set([
  ...SKIP_TOP_DIRS,
  "node_modules",
  ".git",
  "__pycache__",
  ".venv",
]);

const CURL_TRANSIENT_FAILURE_CODES = new Set([7, 28, 35, 52, 55, 56]);
const CURL_FATAL_FAILURE_CODES = new Set([6, 60, 127]);

export const SANDBOX_WORKSPACES_ROOT = "/workspaces";

export interface SandboxMountPlan {
  workspaceId: string;
  name: string;
  ownerUserId: string;
  ownerName?: string;
  storagePrefix: string;
  mountPath: string;
  writable: boolean;
  isDefault: boolean;
  folder?: AccessibleWorkspaceInfo["folder"];
}

export function slugifyWorkspaceName(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "workspace"
  );
}

/**
 * The owner’s home and separately authorized mounts never overlap:
 * - Personal files -> `/home/ovo`
 * - Additional owned, org, or shared workspaces -> `/workspaces/<slug>`
 *   (appending org/owner name slug, then short id, on collisions or `"default"`).
 */
export function resolveSandboxMountPlans(
  workspaces: AccessibleWorkspaceInfo[],
): SandboxMountPlan[] {
  const slugCounts = new Map<string, number>();
  for (const ws of workspaces) {
    if (ws.isDefault) continue;
    const slug = slugifyWorkspaceName(ws.name);
    slugCounts.set(slug, (slugCounts.get(slug) ?? 0) + 1);
  }

  const usedPaths = new Set<string>();
  return workspaces.map((ws) => {
    let mountPath = CLOUD_HOME;
    if (!ws.isDefault) {
      const baseSlug = slugifyWorkspaceName(ws.name);
      const ownerLabel = (ws.ownerName ?? "").trim();
      const ownerSlug = slugifyWorkspaceName(ownerLabel);
      const shortId = `${baseSlug}-${ws.id.slice(0, 6).toLowerCase()}`;
      let slug = baseSlug;
      if (baseSlug === "default" || (slugCounts.get(baseSlug) ?? 0) > 1) {
        slug = ownerLabel ? `${baseSlug}-${ownerSlug}` : shortId;
      }
      mountPath = `${SANDBOX_WORKSPACES_ROOT}/${slug}`;
      if (usedPaths.has(mountPath)) {
        mountPath = `${SANDBOX_WORKSPACES_ROOT}/${shortId}`;
      }
      for (let n = 2; usedPaths.has(mountPath); n += 1) {
        mountPath = `${SANDBOX_WORKSPACES_ROOT}/${shortId}-${n}`;
      }
    }
    usedPaths.add(mountPath);
    return {
      workspaceId: ws.id,
      name: ws.name,
      ownerUserId: ws.ownerUserId,
      ownerName: ws.ownerName ?? undefined,
      storagePrefix: ws.storagePrefix,
      mountPath,
      writable: ws.isDefault ? true : ws.writable,
      isDefault: ws.isDefault,
      ...(ws.folder && { folder: ws.folder }),
    };
  });
}

function isSkippedRelPath(plan: SandboxMountPlan, relPath: string, mode: "pull" | "push"): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0") || (plan.isDefault && !isHomeFile(normalized))) return true;
  if (mode === "pull" && SKIP_TOP_DIRS.some((dir) => normalized === dir || normalized.startsWith(`${dir}/`))) {
    return true;
  }
  return normalized
    .split("/")
    .some((seg) => !seg || seg === "." || seg === ".." || (mode === "push" && SKIP_PUSH_SEGMENTS.has(seg)));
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
    const match = /^([0-9a-fA-F]{64}) [ *](?:\.\/)?(.+)$/s.exec(entry);
    if (!match || !match[2]) continue;
    out.push({ hash: match[1]!.toLowerCase(), relPath: match[2] });
  }
  return out;
}

function escapeCurlConfigValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/[\r\n]/g, "");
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
  return entries.map((e) => `${e.key} = "${escapeCurlConfigValue(e.value)}"`).join("\n");
}

function buildCurlConfigWriteSnippet(cfgVar: string, lines: string): string {
  // Single-quoted EOF prevents shell interpolation; mode 0600 keeps presigned URLs private.
  return [
    `${cfgVar}=$(mktemp)`,
    `chmod 600 "$${cfgVar}"`,
    `trap 'rm -f "$${cfgVar}"' EXIT`,
    `cat <<'__OVO_CURL_CFG__' > "$${cfgVar}"`,
    lines.trimEnd(),
    `__OVO_CURL_CFG__`,
  ].join("\n");
}

// Prune before hashing, file counts and tar input. A large Python install must
// neither exhaust the file limit nor appear in a signed personal file archive.
function buildFindFilesSnippet(mount: string, maxFileBytes: number, limit: number, reportLarge = false): string {
  const skip = [
    ...SKIP_TOP_DIRS.map(name => `-path './${name}'`),
    ...["node_modules", ".git", "__pycache__", ".venv"].map(name => `-name '${name}'`),
  ];
  if (mount === CLOUD_HOME) {
    skip.push(...[...ENVIRONMENT_ROOTS, ...SKILL_METADATA].map(name => `-path './${name}'`),
      `\\( -path './.ovo/*' ! -path './${SKILLS_DIR}' ! -path './${SKILLS_DIR}/*' \\)`);
  }
  const scan = `find . \\( ${skip.join(" -o ")} \\) -prune -o -type f`;
  const regular = `-size -${maxFileBytes + 1}c -print0`;
  return reportLarge ? `${scan} \\( ${regular} -o -fprint0 "$large" \\)` : `${scan} ${regular} | head -z -n ${limit}`;
}

function buildBatchedScanCommand(mountPath: string, maxFileBytes: number): string {
  const limit = SANDBOX_MAX_FILES_PER_WORKSPACE + 1;
  return [
    `if [ -d ${shellQuote(mountPath)} ]; then`,
    `cd ${shellQuote(mountPath)} &&`,
    `lst=$(mktemp) && large=$(mktemp) && trap 'rm -f "$lst" "$large" "$lst.all"' EXIT &&`,
    `${buildFindFilesSnippet(mountPath, maxFileBytes, limit, true)} > "$lst.all" && head -z -n ${limit} "$lst.all" > "$lst" &&`,
    `xargs -0 -r sha256sum -z < "$lst" 2>/dev/null &&`,
    `printf '\\0${SIZE_SECTION_MARKER}\\0' &&`,
    `xargs -0 -r stat --printf='%s\\0%n\\0' < "$lst" 2>/dev/null &&`,
    `printf '\\0${LARGE_SECTION}\\0' && head -z -n ${limit} "$large";`,
    `else exit 1; fi`,
  ].join(" ");
}

function largePaths(output: string) {
  return (output.split(`\0${LARGE_SECTION}\0`)[1] ?? "").split("\0").filter(Boolean).map(p => p.replace(/^\.\//, ""));
}

function jitteredRetryDelayMs(attempt: number): number {
  const base = CURL_RETRY_DELAYS_MS[attempt] ?? CURL_RETRY_DELAYS_MS.at(-1)!;
  return Math.round(base * (0.8 + Math.random() * 0.4));
}

function sleepMs(ms: number): Promise<void> {
  return ms <= 0 ? Promise.resolve() : new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SyncSummary {
  pulledFiles: number;
  pulledBytes: number;
  pushedFiles: number;
  deletedFiles: number;
  skippedFiles: number;
  skillsChanged?: boolean;
  incomplete?: boolean;
  conflictCopies?: string[];
  warnings: string[];
}

function newSummary(): SyncSummary {
  return { pulledFiles: 0, pulledBytes: 0, pushedFiles: 0, deletedFiles: 0, skippedFiles: 0, warnings: [] };
}

interface BaselineEntry {
  hash: string;
  size: number;
  etag?: string;
}

interface ArchiveManifest {
  gen: number;
  files: Record<string, BaselineEntry>;
}

// A tarball built by a different session may not fit alongside this user's other mounts.
function archiveFits(manifest: ArchiveManifest, remainingBytes: number): boolean {
  const entries = Object.entries(manifest.files);
  if (!entries.length || entries.length > SANDBOX_MAX_FILES_PER_WORKSPACE) return false;
  for (const [, entry] of entries) {
    if (!entry || typeof entry.hash !== "string" || !Number.isSafeInteger(entry.size)
      || entry.size < 0 || entry.size > SANDBOX_MAX_FILE_BYTES) return false;
    remainingBytes -= entry.size;
    if (remainingBytes < 0) return false;
  }
  return true;
}

function matchesManifest(local: BaselineEntry, remoteEtag: string | undefined, previous?: BaselineEntry): boolean {
  return remoteEtag !== undefined && normalizeEtag(previous?.etag) === remoteEtag
    && previous?.size === local.size && previous.hash === local.hash;
}

interface PullCandidate {
  key: string;
  size: number;
  etag?: string;
  relPath: string;
}

export type SyncStorage = Pick<
  WorkspaceStorage,
  "list" | "read" | "readWithMeta" | "write" | "writeWithMeta" | "delete" | "head" | "presignGet" | "presignPut" | "stageUpload" | "relayOnly"
>;

function conflictPath(relPath: string, hash: string): string {
  const { dir, name, ext } = path.posix.parse(relPath);
  return path.posix.join(dir, `${[...name].slice(0, 50).join("")}.conflict-${hash.slice(0, 12)}${ext.slice(0, 20)}`);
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
  if (markerIdx === -1) return parseNulScanOutput(stdout);
  const hashes = new Map(
    parseSha256ZOutput(stdout.slice(0, markerIdx)).map((r) => [r.relPath, r.hash]),
  );
  const sizeFields = stdout.slice(markerIdx + markerToken.length).split(`\0${LARGE_SECTION}\0`, 1)[0]!.split("\0");
  const records: Array<{ hash: string; size: number; relPath: string }> = [];
  for (let i = 0; i + 1 < sizeFields.length; i += 2) {
    const relPath = sizeFields[i + 1]!.replace(/^\.\//, "");
    const hash = relPath ? hashes.get(relPath) : undefined;
    if (!hash) continue;
    records.push({ hash, size: Number(sizeFields[i]!.trim()), relPath });
  }
  return records;
}

const PYTHON_SAFE_READ_SCRIPT = [
  "import base64, errno, os, stat, sys",
  "mount, rel, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])",
  "parts = [s for s in rel.split('/') if s]",
  "if not parts or any(s in ('.', '..') for s in parts): sys.exit(42)",
  "nf, od = getattr(os, 'O_NOFOLLOW', 0), getattr(os, 'O_DIRECTORY', 0)",
  "dir_fd = fd = -1",
  "try:",
  "    try:",
  "        dir_fd = os.open(mount, os.O_RDONLY | od | nf)",
  "        for seg in parts[:-1]:",
  "            nxt = os.open(seg, os.O_RDONLY | od | nf, dir_fd=dir_fd)",
  "            os.close(dir_fd); dir_fd = nxt",
  "        fd = os.open(parts[-1], os.O_RDONLY | nf, dir_fd=dir_fd)",
  "    except OSError as e:",
  "        if e.errno in (errno.ELOOP, errno.ENOTDIR): sys.exit(42)",
  "        raise",
  "    st = os.fstat(fd)",
  "    if not stat.S_ISREG(st.st_mode): sys.exit(43)",
  "    if st.st_size > limit: sys.exit(44)",
  "    chunks, total = [], 0",
  "    while True:",
  "        chunk = os.read(fd, min(65536, limit + 1 - total))",
  "        if not chunk: break",
  "        chunks.append(chunk); total += len(chunk)",
  "        if total > limit: sys.exit(44)",
  "    sys.stdout.write(base64.b64encode(b''.join(chunks)).decode('ascii'))",
  "finally:",
  "    if fd >= 0: os.close(fd)",
  "    if dir_fd >= 0: os.close(dir_fd)",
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
  const res = await sandbox.exec(
    `python3 -c ${shellQuote(PYTHON_SAFE_READ_SCRIPT)} ${shellQuote(mountPath)} ${shellQuote(relPath)} ${maxBytes}`,
    { workingDirectory: "/", timeoutSeconds: 30 },
  );
  if (res.exitCode === 0) {
    const bytes = Buffer.from(res.stdout.trim(), "base64");
    return bytes.byteLength > maxBytes
      ? { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` }
      : { ok: true, bytes };
  }
  if (res.exitCode === 42) return { ok: false, reason: "symlink", detail: "symbolic link refused" };
  if (res.exitCode === 43) return { ok: false, reason: "not_regular", detail: "not a regular file" };
  if (res.exitCode === 44) return { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` };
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
    return bytes.byteLength > maxBytes
      ? { ok: false, reason: "too_large", detail: `exceeds ${maxBytes} bytes` }
      : { ok: true, bytes };
  }
  return { ok: false, reason: "error", detail: res.stderr.trim() || `exit ${res.exitCode}` };
}

function sandboxSyncedGenKey(sandboxId: string, storagePrefix: string): string {
  return `ovo:sandbox:gen:${sandboxId}:${sha256Hex(storagePrefix).slice(0, 16)}`;
}

async function getSandboxSyncedGen(sandboxId: string, storagePrefix: string): Promise<number | null> {
  try {
    const raw = await getRedisClient().get(sandboxSyncedGenKey(sandboxId, storagePrefix));
    if (raw === null) return null;
    const n = Number.parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Bidirectional, per-workspace OpenSandbox <-> R2/S3 workspace synchronizer.
 * Uses short-lived presigned URLs via `curl -K` (mode 0600 temp file) so R2
 * credentials never enter the sandbox and large transfers bypass VPS RAM.
 * Transient curl failures retry with jittered backoff before falling back for
 * that operation; direct streaming stays enabled until repeated consecutive
 * network failures or fatal tool/DNS/CA errors occur.
 */
export class SandboxSyncSession {
  private readonly baselines = new Map<string, Map<string, BaselineEntry>>();
  private readonly plansByPrefix = new Map<string, SandboxMountPlan>();
  private readonly pulledGens = new Map<string, number>();
  private pulled = false;
  private directTransferAvailable: boolean | null = null;
  private directTransferDisabledReason: "missing_tools" | "network" | "no_presign" | null = null;
  private directFallbackWarned = false;
  private consecutiveCurlNetworkFailures = 0;

  constructor(
    private readonly sandbox: SandboxInstance,
    private readonly storage: SyncStorage,
    public readonly plans: SandboxMountPlan[],
    private readonly options: {
      warmTtlSeconds?: number;
      shareBaseline?: boolean;
      userId?: string;
      assertAccess?: () => Promise<void>;
    } = {},
  ) {
    for (const plan of plans) this.plansByPrefix.set(plan.storagePrefix, plan);
  }

  /**
   * Replicas connecting to the same computer need the last committed hashes.
   * Taking a new baseline from its disk would classify in-flight edits as clean.
   * Only sync operations take this lock. Independent processes can still run.
   */
  private async sync<T>(fn: () => Promise<T>, cold = false): Promise<T> {
    if (!this.options.shareBaseline) {
      await this.options.assertAccess?.();
      return fn();
    }
    const key = `ovo:sandbox:baseline:${this.sandbox.id}`;
    return withRedisLock(`ovo:sandbox:push:${this.sandbox.id}`, async () => {
      await this.options.assertAccess?.();
      const client = getRedisClient();
      if (!cold) {
        const raw = await client.get(key);
        if (!raw) throw new Error("Computer baseline unavailable. Refusing to overwrite changes.");
        const state = JSON.parse(raw) as {
          plans: [string, string, Array<[string, BaselineEntry]>][];
          gens: [string, number][];
        };
        if (state.plans.length !== this.plans.length) throw new Error("Computer mounts changed");
        this.pulledGens.clear();
        for (const [prefix, gen] of state.gens) this.pulledGens.set(prefix, gen);
        for (const [prefix, mount, entries] of state.plans) {
          if (this.plansByPrefix.get(prefix)?.mountPath !== mount) throw new Error("Computer mount changed");
          this.baselines.set(mount, new Map(entries));
        }
        this.pulled = true;
      }
      const result = await fn();
      await this.options.assertAccess?.();
      await client.set(key, JSON.stringify({
        gens: [...this.pulledGens],
        plans: this.plans.map((p) => [p.storagePrefix, p.mountPath, [...(this.baselines.get(p.mountPath) ?? [])]]),
      }), "EX", Math.max(3600, (this.options.warmTtlSeconds ?? 0) + 900));
      return result;
    }, { ttlSeconds: 90, waitMs: 120_000, renew: true });
  }

  initialize(warm: boolean): Promise<SyncSummary> {
    return this.sync(async () => {
      const result = await (!warm ? this.pullAll() : this.options.shareBaseline ? this.refreshUnlocked() : this.attachWarm());
      if (result.incomplete) throw Object.assign(new Error("Could not restore all cloud files. No command was started."), {
        code: "sync_failed", warnings: result.warnings,
      });
      if (this.options.userId) await syncLayout(this.sandbox, this.plans, !warm);
      return result;
    }, !warm);
  }

  private insideEntry(plan: SandboxMountPlan, rel: string): boolean {
    return plan.isDefault && this.plans.some(p => p.folder?.entryPath && within(rel, p.folder.entryPath));
  }

  private async markSynced(storagePrefix: string, gen: number | null): Promise<void> {
    const key = sandboxSyncedGenKey(this.sandbox.id, storagePrefix);
    if (gen === null) this.pulledGens.delete(storagePrefix);
    else this.pulledGens.set(storagePrefix, gen);
    try {
      const ttl = Math.max(900, (this.options.warmTtlSeconds ?? 900) + 300);
      if (gen === null) await getRedisClient().del(key);
      else await getRedisClient().set(key, String(gen), "EX", ttl);
    } catch (err) {
      console.warn(`[sandbox-sync] failed to track sync generation prefix=${storagePrefix}`, err);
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

  private needsRelay(plan: SandboxMountPlan): boolean {
    return Boolean(this.storage.relayOnly || plan.folder || (!plan.isDefault && (this.options.userId || this.storage.stageUpload)));
  }

  private async pullSharedArchive(
    plan: SandboxMountPlan, baseline: Map<string, BaselineEntry>,
    total: { value: number }, summary: SyncSummary,
  ): Promise<boolean> {
    let gen = 0;
    const loaded = await relaySharedArchive(this.storage, plan.storagePrefix, {
      remaining: this.maxTotalBytes() - total.value, limit: SANDBOX_MAX_FILES_PER_WORKSPACE,
      allowed: rel => isSafeDeltaRelPath(rel) && !isSkippedRelPath(plan, rel, "pull") && !this.insideEntry(plan, rel),
      authorize: this.options.assertAccess,
    }, async ({ manifest, data }) => {
      gen = manifest.gen;
      const temp = "/tmp/ovo-pack-" + crypto.randomUUID();
      await this.sandbox.writeFile(temp, data);
      const result = await this.sandbox.exec(
        `trap 'rm -f -- ${temp}' EXIT; tar -xzf ${temp} -C ${shellQuote(plan.mountPath)} --no-same-owner`,
        { workingDirectory: "/", timeoutSeconds: ARCHIVE_EXEC_TIMEOUT_SECONDS },
      );
      if (result.exitCode !== 0) throw new Error("Cannot extract the shared folder");
      for (const [rel, entry] of Object.entries(manifest.files)) {
        baseline.set(rel, entry);
        summary.pulledFiles++;
        summary.pulledBytes += entry.size;
        total.value += entry.size;
      }
    });
    if (loaded) await this.markSynced(plan.storagePrefix, gen);
    return loaded;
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

  private async execCurlWithRetry(
    cmd: string,
    opLabel: string,
    timeoutSeconds: number,
    summary: SyncSummary,
  ): Promise<SandboxExecResult> {
    let lastRes: SandboxExecResult = { exitCode: 1, stdout: "", stderr: "" };
    for (let attempt = 0; attempt <= CURL_MAX_TRANSIENT_RETRIES; attempt += 1) {
      const res = await this.sandbox.exec(cmd, { workingDirectory: "/", timeoutSeconds });
      lastRes = res;
      if (res.exitCode === 0) {
        this.consecutiveCurlNetworkFailures = 0;
        return res;
      }
      if (CURL_FATAL_FAILURE_CODES.has(res.exitCode)) {
        this.disableDirectTransfer(summary, `curl exit ${res.exitCode} ${opLabel}`);
        return res;
      }
      if (!CURL_TRANSIENT_FAILURE_CODES.has(res.exitCode)) {
        return res;
      }
      if (attempt < CURL_MAX_TRANSIENT_RETRIES) {
        console.warn(
          `[sandbox-sync] transient curl exit ${res.exitCode} ${opLabel} (attempt ${attempt + 1}/${CURL_MAX_TRANSIENT_RETRIES + 1}); retrying`,
        );
        await sleepMs(jitteredRetryDelayMs(attempt));
      }
    }
    this.consecutiveCurlNetworkFailures += 1;
    if (this.consecutiveCurlNetworkFailures >= CURL_CONSECUTIVE_DISABLE_THRESHOLD) {
      this.disableDirectTransfer(summary, `curl exit ${lastRes.exitCode} ${opLabel}`);
    } else {
      console.warn(
        `[sandbox-sync] curl exit ${lastRes.exitCode} ${opLabel} exhausted retries (${this.consecutiveCurlNetworkFailures}/${CURL_CONSECUTIVE_DISABLE_THRESHOLD}); falling back for this operation`,
      );
    }
    return lastRes;
  }

  private async ensureDirectTransferProbed(
    summary: SyncSummary,
    options?: { allowRetryMissingTools?: boolean },
  ): Promise<boolean> {
    if (this.directTransferAvailable === true) return true;
    if (
      this.directTransferAvailable === false &&
      !(options?.allowRetryMissingTools && this.directTransferDisabledReason === "missing_tools")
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
      this.consecutiveCurlNetworkFailures = 0;
    }
    return this.directTransferAvailable;
  }

  private async applyReadOnlyIfNeeded(plan: SandboxMountPlan): Promise<void> {
    if (plan.writable) return;
    await this.sandbox
      .exec(`chmod -R a-w ${shellQuote(plan.mountPath)}`, {
        workingDirectory: "/",
        timeoutSeconds: 15,
      })
      .catch(() => undefined);
  }

  private selectPullCandidates(
    objects: Awaited<ReturnType<SyncStorage["list"]>>,
    plan: SandboxMountPlan,
    totalBytesRef: { value: number },
    maxTotalBytes: number,
    summary: SyncSummary,
  ): {
    selected: PullCandidate[];
    eligible: PullCandidate[];
    skippedDueToLimit: Set<string>;
    truncated: boolean;
  } {
    const prefixWithSlash = `${plan.storagePrefix}/`;
    const candidates = objects
      .map((obj) => ({
        key: obj.key,
        size: obj.size,
        etag: normalizeEtag(obj.etag),
        relPath: obj.key.startsWith(prefixWithSlash) ? obj.key.slice(prefixWithSlash.length) : "",
      }))
      .filter((item) => isSafeDeltaRelPath(item.relPath) && !this.insideEntry(plan, item.relPath) && !isSkippedRelPath(plan, item.relPath, "pull"));

    let truncated = objects.length >= SANDBOX_MAX_FILES_PER_WORKSPACE * 2;
    if (candidates.length > SANDBOX_MAX_FILES_PER_WORKSPACE) {
      truncated = true;
      summary.skippedFiles += candidates.length - SANDBOX_MAX_FILES_PER_WORKSPACE;
      summary.warnings.push(`${plan.mountPath}: truncated at ${SANDBOX_MAX_FILES_PER_WORKSPACE} files`);
    }
    const selected = candidates.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE);
    const eligible: PullCandidate[] = [];
    const skippedDueToLimit = new Set<string>();
    for (const item of selected) {
      if (item.size > SANDBOX_MAX_FILE_BYTES) {
        summary.skippedFiles += 1;
        truncated = true;
        skippedDueToLimit.add(item.relPath);
        summary.warnings.push(`${plan.mountPath}/${item.relPath}: exceeds 100 MB sync limit`);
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
    }
    return { selected, eligible, skippedDueToLimit, truncated };
  }

  private async downloadArchiveDirect(
    archiveKey: string,
    mountPath: string,
    summary: SyncSummary,
  ): Promise<"ok" | "fallback" | "error"> {
    const url = await this.storage.presignGet!(archiveKey, PRESIGN_TTL_SECONDS);
    const cmd = [
      buildCurlConfigWriteSnippet("cfg", buildCurlConfigBlock([{ key: "url", value: url }])),
      `tarfile=$(mktemp)`,
      `trap 'rm -f "$cfg" "$tarfile"' EXIT`,
      `curl ${buildCurlCommonFlags(CURL_ARCHIVE_MAX_TIME_SECONDS).join(" ")} -K "$cfg" -o "$tarfile" && tar -xzf "$tarfile" -C ${shellQuote(mountPath)}`,
    ].join("\n");
    const res = await this.execCurlWithRetry(
      cmd,
      "downloading archive",
      CURL_ARCHIVE_MAX_TIME_SECONDS + 30,
      summary,
    );
    if (res.exitCode === 0) return "ok";
    const errPreview = res.stderr.trim().slice(0, 200);
    const isNet =
      CURL_TRANSIENT_FAILURE_CODES.has(res.exitCode) || CURL_FATAL_FAILURE_CODES.has(res.exitCode);
    console.warn(
      `[sandbox-sync] archive download failed exit=${res.exitCode} mount=${mountPath}: ${errPreview}`,
    );
    return isNet ? "fallback" : "error";
  }

  private async upload(
    key: string, mountPath: string, record: { relPath: string; hash: string; size: number },
    expected: string | null | undefined, summary: SyncSummary,
  ): Promise<string | undefined> {
    const { relPath, size, hash } = record;
    const canStage = this.storage.stageUpload;
    // Small writes cost less via the API than a multipart upload. A live
    // computer must never receive a PUT URL for the committed object.
    if (!this.storage.relayOnly && this.isDirectTransferEnabled && (canStage ? size >= 1024 * 1024 : !this.options.userId)) {
      const absPath = `${mountPath}/${relPath}`;
      const guard = await this.sandbox.exec(
        `[ ! -L ${shellQuote(absPath)} ] && [ -f ${shellQuote(absPath)} ] && real=$(readlink -f -- ${shellQuote(absPath)}) && root=$(readlink -f -- ${shellQuote(mountPath)}) && case "$real" in "$root"/*) true ;; *) exit 1 ;; esac`,
        { workingDirectory: "/", timeoutSeconds: 10 },
      );
      if (guard.exitCode !== 0) throw new Error("symbolic link refused");
      const part = await this.storage.stageUpload?.(key, size, hash, 90);
      try {
        const url = part?.url ?? await this.storage.presignPut!(key, PRESIGN_TTL_SECONDS);
        const cfgLines = buildCurlConfigBlock([
          { key: "url", value: url }, { key: "request", value: "PUT" }, { key: "upload-file", value: absPath },
        ]);
        const res = await this.execCurlWithRetry([
          buildCurlConfigWriteSnippet("cfg", cfgLines),
          `curl ${buildCurlCommonFlags(CURL_FILE_MAX_TIME_SECONDS).join(" ")} -K "$cfg" -o /dev/null`,
        ].join("\n"), "uploading file", CURL_FILE_MAX_TIME_SECONDS + 15, summary);
        if (res.exitCode === 0) {
          if (!part) return normalizeEtag((await this.storage.head?.(key))?.etag);
          await this.options.assertAccess?.();
          return normalizeEtag((await part.commit(expected)).etag);
        }
      } finally {
        await part?.abort().catch((error) => console.warn("[sandbox-sync] abort staged file failed", error));
      }
    }
    const readRes = await readSandboxFileNoFollow(this.sandbox, mountPath, relPath, SANDBOX_FALLBACK_MAX_FILE_BYTES);
    if (!readRes.ok) throw new Error(readRes.detail);
    const bytes = readRes.bytes;
    if (bytes.byteLength !== size || sha256Hex(bytes) !== hash) throw new Error("File changed while saving");
    if (this.storage.writeWithMeta) {
      return normalizeEtag((await this.storage.writeWithMeta(key, bytes, undefined, expected)).etag);
    }
    await this.storage.write(key, bytes);
    return normalizeEtag((await this.storage.head?.(key))?.etag);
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
            return `${buildCurlConfigBlock([
              { key: "url", value: url },
              { key: "output", value: `${mountPath}/${item.relPath}` },
            ])}\ncreate-dirs`;
          }),
        )
      ).join("\nnext\n");
      const cmd = [
        buildCurlConfigWriteSnippet("cfg", cfgLines),
        `curl --parallel --parallel-max ${PULL_CONCURRENCY} ${buildCurlCommonFlags(CURL_FILE_MAX_TIME_SECONDS).join(" ")} -K "$cfg"`,
      ].join("\n");
      const res = await this.execCurlWithRetry(
        cmd,
        "downloading files",
        DOWNLOAD_BATCH_EXEC_TIMEOUT_SECONDS,
        summary,
      );
      if (res.exitCode !== 0) {
        if (
          !CURL_TRANSIENT_FAILURE_CODES.has(res.exitCode) &&
          !CURL_FATAL_FAILURE_CODES.has(res.exitCode)
        ) {
          summary.warnings.push(
            `${mountPath}: batch direct download failed (exit ${res.exitCode}); retrying via server`,
          );
        }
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
    if (!this.isDirectTransferEnabled || !this.storage.presignPut || baseline.size === 0) {
      return false;
    }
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
    const cmd = [
      buildCurlConfigWriteSnippet("cfg", cfgLines),
      `tarfile=$(mktemp)`,
      `lst=$(mktemp)`,
      `trap 'rm -f "$cfg" "$tarfile" "$lst"' EXIT`,
      `cd ${shellQuote(plan.mountPath)} && ${buildFindFilesSnippet(plan.mountPath, SANDBOX_MAX_FILE_BYTES, SANDBOX_MAX_FILES_PER_WORKSPACE)} > "$lst" &&`,
      `[ -s "$lst" ] && tar -czf "$tarfile" --null -T "$lst" &&`,
      `curl ${buildCurlCommonFlags(CURL_ARCHIVE_MAX_TIME_SECONDS).join(" ")} -K "$cfg" --upload-file "$tarfile" -o /dev/null`,
    ].join("\n");
    const res = await this.execCurlWithRetry(
      cmd,
      "uploading archive",
      ARCHIVE_EXEC_TIMEOUT_SECONDS,
      summary,
    );
    if (res.exitCode !== 0) {
      console.warn(
        `[sandbox-sync] pack archive failed mount=${plan.mountPath} gen=${targetGen} exit=${res.exitCode} stderr=${res.stderr.trim().slice(0, 200)}`,
      );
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
    let swapped = false;
    try {
      await this.storage.write(manifestKey, JSON.stringify(manifest), "application/json");
      swapped = await setWorkspaceArchivePointer(
        plan.storagePrefix,
        { gen: targetGen, archiveKey, manifestKey },
        targetGen,
        this.storage,
        options,
      );
    } finally {
      // A timed-out write or an expired lease may have left a valid pointer
      // using these same generation-scoped keys. Never delete its objects.
      if (!swapped && (await getWorkspaceArchivePointer(plan.storagePrefix))?.gen !== targetGen) {
        await Promise.all([archiveKey, manifestKey].map((key) => this.storage.delete(key).catch((err) => {
          console.warn(`[sandbox-sync] failed to remove stale archive object key=${key}`, err);
        })));
      }
    }
    if (!swapped) {
      console.info(
        `[sandbox-sync] archive pointer swap skipped mount=${plan.mountPath} gen=${targetGen} mode=${options?.mode ?? "exact"}`,
      );
      return false;
    }
    console.info(
      `[sandbox-sync] packed baseline mount=${plan.mountPath} gen=${targetGen} files=${baseline.size} mode=${options?.mode ?? "exact"} durMs=${Date.now() - t0}`,
    );
    return true;
  }

  private async tryPublishArchive(
    plan: SandboxMountPlan,
    targetGen: number,
    baseline: Map<string, BaselineEntry>,
    summary: SyncSummary,
    label: string,
    options?: { mode?: "exact" | "monotonic" },
  ): Promise<boolean> {
    // All packers for a generation write the same keys. Recheck the pointer
    // after acquiring the lock and allow time for every tar/curl retry.
    return withRedisLock(`ovo:ws:pack:${archiveKeyForGen(plan.storagePrefix, targetGen)}`, async () => {
      const current = await getWorkspaceArchivePointer(plan.storagePrefix);
      if (current && current.gen >= targetGen) return false;
      return this.packAndPublishArchive(plan, targetGen, baseline, summary, options);
    }, {
      ttlSeconds: ARCHIVE_EXEC_TIMEOUT_SECONDS * (CURL_MAX_TRANSIENT_RETRIES + 1) + 60,
      waitMs: 300,
    }).catch((err) => {
      if (err?.code === "lock_timeout") return false;
      console.warn(
        `[sandbox-sync] ${label} publish failed mount=${plan.mountPath} gen=${targetGen}:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    });
  }

  private async pullPlanServerRelayed(
    plan: SandboxMountPlan,
    selected: PullCandidate[],
    baseline: Map<string, BaselineEntry>,
    totalBytesRef: { value: number },
    summary: SyncSummary,
    warm = false,
  ): Promise<boolean> {
    const parentDirs = new Set(
      selected
        .map((item) => path.posix.dirname(`${plan.mountPath}/${item.relPath}`))
        .filter((dir) => dir && dir !== "/"),
    );
    if (!warm && parentDirs.size > 0) {
      await this.sandbox.exec(
        [...parentDirs].map((d) => `mkdir -p ${shellQuote(d)}`).join(" && "),
        { workingDirectory: "/", timeoutSeconds: 15 },
      );
    }

    const maxFileBytes = this.options.userId && (warm || this.needsRelay(plan))
      ? SANDBOX_MAX_FILE_BYTES : SANDBOX_FALLBACK_MAX_FILE_BYTES;
    const maxTotalBytes = this.maxTotalBytes();
    let truncated = false;
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const item = selected[cursor++];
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
        let bytes: Buffer | null;
        let etag: string | undefined;
        try {
          if (this.storage.readWithMeta) {
            const object = await this.storage.readWithMeta(item.key);
            bytes = object?.data ?? null;
            etag = normalizeEtag(object?.etag);
            // The GET identifies the bytes we actually received, even if LIST raced a write.
            if (item.size !== bytes?.byteLength || (item.etag && item.etag !== etag)) truncated = true;
          } else {
            bytes = await this.storage.read(item.key);
            if (bytes && item.etag && this.storage.head) {
              const head = await this.storage.head(item.key).catch(() => null);
              if (normalizeEtag(head?.etag) === item.etag && head?.size === bytes.byteLength) etag = item.etag;
              else truncated = true;
            }
          }
        } catch (err) {
          console.warn(`[sandbox-sync] fallback read failed key=${item.key}`, err);
          truncated = true;
          continue;
        }
        if (!bytes) continue;
        if (bytes.byteLength > maxFileBytes || totalBytesRef.value + bytes.byteLength > maxTotalBytes) {
          summary.skippedFiles += 1;
          truncated = true;
          continue;
        }
        totalBytesRef.value += bytes.byteLength;
        if (warm) {
          if (!await reconcileWarmFile(this.sandbox, plan.mountPath, item.relPath, baseline.get(item.relPath)?.hash, bytes)) {
            truncated = true;
            continue;
          }
        } else await this.sandbox.writeFile(`${plan.mountPath}/${item.relPath}`, bytes);
        baseline.set(item.relPath, {
          hash: sha256Hex(bytes),
          size: bytes.byteLength,
          ...(etag ? { etag } : {}),
        });
        summary.pulledFiles += 1;
        summary.pulledBytes += bytes.byteLength;
      }
    };

    const largest = selected.reduce((size, item) => Math.max(size, item.size), 1);
    const parallel = Math.max(1, Math.min(PULL_CONCURRENCY, selected.length, Math.floor(SANDBOX_MAX_FILE_BYTES / largest)));
    await Promise.all(Array.from({ length: parallel }, worker));
    return truncated;
  }

  private async readManifest(pointer: WorkspaceArchivePointer | null): Promise<ArchiveManifest | null> {
    if (!pointer) return null;
    try {
      const manifestBuf = await this.storage.read(pointer.manifestKey);
      if (!manifestBuf) return null;
      const parsed = JSON.parse(manifestBuf.toString("utf8")) as Partial<ArchiveManifest>;
      return parsed && parsed.gen === pointer.gen && parsed.files && typeof parsed.files === "object"
        ? (parsed as ArchiveManifest)
        : null;
    } catch (err) {
      console.warn(`[sandbox-sync] manifest read failed key=${pointer.manifestKey}`, err);
      return null;
    }
  }

  private async pullPlanDeltaFromBaseline(
    plan: SandboxMountPlan,
    pointer: WorkspaceArchivePointer,
    currentGen: number,
    baseline: Map<string, BaselineEntry>,
    totalBytesRef: { value: number },
    maxTotalBytes: number,
    summary: SyncSummary,
  ): Promise<boolean> {
    const manifest = await this.readManifest(pointer);
    if (!manifest || !archiveFits(manifest, maxTotalBytes - totalBytesRef.value) ||
        Object.keys(manifest.files).some(rel => isSafeDeltaRelPath(rel) && (isSkippedRelPath(plan, rel, "pull") || this.insideEntry(plan, rel)))) return false;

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

    const archiveRes = await this.downloadArchiveDirect(pointer.archiveKey, plan.mountPath, summary);
    if (archiveRes !== "ok") {
      summary.warnings.push(
        `${plan.mountPath}: baseline archive gen ${pointer.gen} unavailable (${archiveRes}); falling back to full pull`,
      );
      return false;
    }

    let { eligible, skippedDueToLimit, truncated } = this.selectPullCandidates(
      objects,
      plan,
      totalBytesRef,
      maxTotalBytes,
      summary,
    );
    const eligibleRelPaths = new Set(eligible.map((item) => item.relPath));

    const unchanged: PullCandidate[] = [];
    const deltaPull: PullCandidate[] = [];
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
        baseline.set(item.relPath, { hash: baseEntry.hash, size: baseEntry.size, etag: baseEtag });
        unchanged.push(item);
        continue;
      }
      if (baseEntry) modifiedCount += 1;
      else addedCount += 1;
      deltaPull.push(item);
    }

    const toDelete: string[] = [];
    if (!truncated) {
      for (const relPath of Object.keys(manifest.files)) {
        if (eligibleRelPaths.has(relPath) || skippedDueToLimit.has(relPath)) continue;
        if (!isSafeDeltaRelPath(relPath)) {
          truncated = true;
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
      const rmRes = await this.sandbox.exec(
        `rm -f -- ${batch.map((relPath) => shellQuote(`${plan.mountPath}/${relPath}`)).join(" ")}`,
        { workingDirectory: "/", timeoutSeconds: 30 },
      );
      if (rmRes.exitCode !== 0) {
        truncated = true;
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
            const hashRes = await this.sandbox.exec(
              `cd ${shellQuote(plan.mountPath)} && sha256sum -z -- ${deltaPull.map((item) => shellQuote(item.relPath)).join(" ")}`,
              { workingDirectory: "/", timeoutSeconds: 30 },
            );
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
              etag = normalizeEtag((await this.storage.head(item.key).catch(() => null))?.etag);
            }
            const hash = hashByRel.get(item.relPath);
            if (hash) {
              baseline.set(item.relPath, { hash, size: item.size, ...(etag ? { etag } : {}) });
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
        if (await this.pullPlanServerRelayed(plan, deltaPull, baseline, totalBytesRef, summary)) {
          truncated = true;
        }
      }
    }

    const complete = !truncated && !missingHashForCompact && baseline.size === eligible.length;
    if (!complete) summary.incomplete = true;
    await this.markSynced(plan.storagePrefix, complete ? currentGen : null);
    const changedOrDeleted = deltaPull.length + toDelete.length;
    const shouldCompact =
      complete &&
      this.isDirectTransferEnabled &&
      baseline.size > 0 &&
      (changedOrDeleted > ARCHIVE_COMPACT_MIN_DELTA_COUNT ||
        changedOrDeleted / Math.max(1, eligible.length) > ARCHIVE_COMPACT_MAX_DELTA_RATIO);
    const compacted = shouldCompact
      ? await this.tryPublishArchive(plan, currentGen, baseline, summary, "delta compaction")
      : false;

    console.info(
      `[sandbox-sync] delta pull ${plan.mountPath}: baseGen=${pointer.gen} currentGen=${currentGen} added=${addedCount} modified=${modifiedCount} deleted=${toDelete.length} unchanged=${unchanged.length} compacted=${compacted ? "yes" : "no"}`,
    );
    return true;
  }

  private async pullPlanFromObjects(
    plan: SandboxMountPlan,
    baseline: Map<string, BaselineEntry>,
    totalBytesRef: { value: number },
    summary: SyncSummary,
    planStartMs: number,
  ): Promise<void> {
    const currentGen = await getWorkspaceArchiveGen(plan.storagePrefix);
    const maxTotalBytes = this.maxTotalBytes();
    const objects = await this.storage
      .list(plan.storagePrefix, { limit: SANDBOX_MAX_FILES_PER_WORKSPACE * 2 })
      .catch((err) => { console.warn(`[sandbox-sync] list failed prefix=${plan.storagePrefix}`, err); return null; });
    if (!objects) {
      summary.incomplete = true;
      summary.warnings.push(`${plan.mountPath}: cannot list files. Restore aborted.`);
      await this.markSynced(plan.storagePrefix, null);
      return;
    }
    const picked = this.selectPullCandidates(objects, plan, totalBytesRef, maxTotalBytes, summary);
    let truncated = picked.truncated;
    let directPullSucceeded = false;

    if (!this.needsRelay(plan) && this.isDirectTransferEnabled && picked.selected.length > 0) {
      if (picked.eligible.length === 0) {
        directPullSucceeded = true;
      } else if ((await this.downloadFilesDirect(picked.eligible, plan.mountPath, summary)) === "ok") {
        directPullSucceeded = true;
        const expected = new Map(picked.eligible.map((item) => [item.relPath, item]));
        const scanRes = await this.sandbox.exec(
          buildBatchedScanCommand(plan.mountPath, SANDBOX_MAX_FILE_BYTES),
          { workingDirectory: "/", timeoutSeconds: 60 },
        );
        if (scanRes.exitCode === 0) {
          for (const rec of parseBatchedScanOutput(scanRes.stdout)) {
            const item = expected.get(rec.relPath);
            if (!item) {
              truncated = true;
              continue;
            }
            const etag = item.size === rec.size ? item.etag : undefined;
            if (item.size !== rec.size) truncated = true;
            baseline.set(rec.relPath, { hash: rec.hash, size: rec.size, ...(etag ? { etag } : {}) });
          }
        }
        if (typeof this.storage.head === "function") {
          for (const item of picked.eligible) {
            if (item.size <= SANDBOX_FALLBACK_MAX_FILE_BYTES) continue;
            const existing = baseline.get(item.relPath);
            if (!existing || existing.etag) continue;
            const headEtag = normalizeEtag((await this.storage.head(item.key).catch(() => null))?.etag);
            if (headEtag) existing.etag = headEtag;
          }
        }
        for (const item of picked.eligible) {
          summary.pulledFiles += 1;
          summary.pulledBytes += item.size;
        }
      }
    }

    if (!directPullSucceeded) {
      for (const item of picked.eligible) {
        totalBytesRef.value = Math.max(0, totalBytesRef.value - item.size);
      }
      const relayTruncated = await this.pullPlanServerRelayed(
        plan,
        picked.eligible,
        baseline,
        totalBytesRef,
        summary,
      );
      if (relayTruncated) truncated = true;
      console.info(
        `[sandbox-sync] server-relayed pull ${plan.mountPath}: gen=${currentGen} files=${baseline.size} durMs=${Date.now() - planStartMs}`,
      );
    }
    const complete = !truncated && baseline.size === picked.selected.length;
    if (!complete && (picked.truncated || this.options.userId || baseline.size !== picked.selected.length)) {
      summary.incomplete = true;
      summary.warnings.push(`${plan.mountPath}: restored ${baseline.size} of ${picked.selected.length} selected files. Check storage and limits.`);
    }
    await this.markSynced(plan.storagePrefix, complete ? currentGen : null);
    if (directPullSucceeded && complete && baseline.size > 0) {
      console.info(
        `[sandbox-sync] cold direct pull ${plan.mountPath}: gen=${currentGen} files=${baseline.size} durMs=${Date.now() - planStartMs}`,
      );
      await this.tryPublishArchive(plan, currentGen, baseline, summary, "cold baseline", {
        mode: "monotonic",
      });
    }
  }

  async pullAll(): Promise<SyncSummary> {
    const summary = newSummary();
    if (this.plans.length === 0) {
      this.pulled = true;
      return summary;
    }

    await this.sandbox.exec(
      this.plans.map((p) => `mkdir -p ${shellQuote(p.mountPath)}`).join(" && "),
      { workingDirectory: "/", timeoutSeconds: 15 },
    );
    const canDirectInitial = await this.ensureDirectTransferProbed(summary);
    const totalBytesRef = { value: 0 };
    const maxTotalBytes = this.maxTotalBytes();

    for (const plan of this.plans) {
      const planStartMs = Date.now();
      const baseline = new Map<string, BaselineEntry>();
      this.baselines.set(plan.mountPath, baseline);

      const pullObjects = () => this.pullPlanFromObjects(plan, baseline, totalBytesRef, summary, planStartMs);

      if (this.needsRelay(plan)) {
        await this.options.assertAccess?.();
        if (!canDirectInitial || !await this.pullSharedArchive(plan, baseline, totalBytesRef, summary)) await pullObjects();
        await this.applyReadOnlyIfNeeded(plan);
        continue;
      }
      if (canDirectInitial && this.isDirectTransferEnabled) {
        const pointer = await getOrBuildWorkspaceArchive(plan.storagePrefix, pullObjects);
        if (!pointer) {
          await this.applyReadOnlyIfNeeded(plan);
          continue;
        }
        // Another client may have committed changes while we waited for the archive.
        const currentGen = await getWorkspaceArchiveGen(plan.storagePrefix);
        if (pointer.gen === currentGen) {
          const manifest = await this.readManifest(pointer);
          if (manifest && archiveFits(manifest, maxTotalBytes - totalBytesRef.value)
            && Object.keys(manifest.files).every(rel => isSafeDeltaRelPath(rel) && !isSkippedRelPath(plan, rel, "pull") && !this.insideEntry(plan, rel))
            && (await this.downloadArchiveDirect(pointer.archiveKey, plan.mountPath, summary)) === "ok") {
            for (const [relPath, entry] of Object.entries(manifest.files)) {
              const etag = normalizeEtag(entry.etag);
              baseline.set(relPath, { hash: entry.hash, size: entry.size, ...(etag ? { etag } : {}) });
              summary.pulledFiles += 1;
              summary.pulledBytes += entry.size;
              totalBytesRef.value += entry.size;
            }
            console.info(
              `[sandbox-sync] clean tarball pull ${plan.mountPath}: gen=${currentGen} files=${baseline.size} durMs=${Date.now() - planStartMs}`,
            );
            await this.markSynced(plan.storagePrefix, currentGen);
            await this.applyReadOnlyIfNeeded(plan);
            continue;
          }
        } else if (pointer.gen < currentGen) {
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
            await this.applyReadOnlyIfNeeded(plan);
            continue;
          }
          baseline.clear();
        }
      }

      await pullObjects();
      await this.applyReadOnlyIfNeeded(plan);
    }

    this.pulled = !summary.incomplete;
    return summary;
  }

  /**
   * Attach to an already-running warm sandbox without wiping local files or
   * untarring over active background commands. Populates `baseline` from disk,
   * and pulls external R2 updates only when `currentGen > syncedGen`.
   */
  async attachWarm(): Promise<SyncSummary> {
    const summary = newSummary();
    if (this.plans.length === 0) {
      this.pulled = true;
      return summary;
    }
    await this.sandbox.exec(
      this.plans.map((p) => `mkdir -p ${shellQuote(p.mountPath)}`).join(" && "),
      { workingDirectory: "/", timeoutSeconds: 15 },
    );
    const budget = { value: 0 };
    for (const plan of this.plans) {
      const baseline = new Map<string, BaselineEntry>();
      this.baselines.set(plan.mountPath, baseline);
      const scanRes = await this.sandbox.exec(
        buildBatchedScanCommand(plan.mountPath, SANDBOX_MAX_FILE_BYTES),
        { workingDirectory: "/", timeoutSeconds: 60 },
      );
      const records = parseBatchedScanOutput(scanRes.stdout);
      if (scanRes.exitCode !== 0 || records.length > SANDBOX_MAX_FILES_PER_WORKSPACE || largePaths(scanRes.stdout).length) {
        summary.incomplete = true;
        summary.warnings.push(`${plan.mountPath}: cannot verify all files on the running computer.`);
        await this.markSynced(plan.storagePrefix, null);
        continue;
      }
      for (const rec of records) baseline.set(rec.relPath, { hash: rec.hash, size: rec.size });
      const currentGen = await getWorkspaceArchiveGen(plan.storagePrefix);
      const syncedGen = await getSandboxSyncedGen(this.sandbox.id, plan.storagePrefix);
      if (syncedGen === null || currentGen > syncedGen) {
        await this.pullExternalUpdatesForPlan(plan, baseline, currentGen, summary, budget, false);
      } else {
        for (const item of baseline.values()) budget.value += item.size;
        if (budget.value > this.maxTotalBytes()) {
          summary.incomplete = true;
          summary.warnings.push(`${plan.mountPath}: running computer exceeds the total sync limit.`);
          await this.markSynced(plan.storagePrefix, null);
          continue;
        }
        this.pulledGens.set(plan.storagePrefix, syncedGen);
      }
    }
    this.pulled = !summary.incomplete;
    return summary;
  }

  /**
   * Pull any newly pushed external R2 updates on an already-attached sandbox
   * without overwriting locally modified files. Zero-cost no-op when
   * `currentGen === syncedGen`.
   */
  async refreshFromRemote(): Promise<SyncSummary> {
    if (this.options.shareBaseline && this.pulled && this.plans.length > 0) {
      // A clean warm command needn't fetch and reserialize thousands of hashes.
      // The next mutation will reload the shared baseline under its sync lock.
      const unchanged = await Promise.all(this.plans.map(async ({ storagePrefix: prefix }) => {
        const gen = await getWorkspaceArchiveGen(prefix);
        return this.pulledGens.get(prefix) === gen && await getSandboxSyncedGen(this.sandbox.id, prefix) === gen;
      }));
      if (unchanged.every(Boolean)) return newSummary();
    }
    return this.sync(async () => {
      const result = await this.refreshUnlocked();
      if (this.options.userId) await syncLayout(this.sandbox, this.plans, false);
      return result;
    });
  }

  private async refreshUnlocked(): Promise<SyncSummary> {
    const summary = newSummary();
    if (!this.pulled) return summary;
    const budget = { value: 0 };
    for (const plan of this.plans) {
      const currentGen = await getWorkspaceArchiveGen(plan.storagePrefix);
      const syncedGen = await getSandboxSyncedGen(this.sandbox.id, plan.storagePrefix);
      if (currentGen === syncedGen && currentGen === this.pulledGens.get(plan.storagePrefix)) {
        for (const item of this.baselines.get(plan.mountPath)?.values() ?? []) budget.value += item.size;
        continue;
      }
      let baseline = this.baselines.get(plan.mountPath);
      if (!baseline) {
        baseline = new Map();
        this.baselines.set(plan.mountPath, baseline);
      }
      await this.pullExternalUpdatesForPlan(plan, baseline, currentGen, summary, budget);
    }
    return summary;
  }

  private async pullExternalUpdatesForPlan(
    plan: SandboxMountPlan,
    baseline: Map<string, BaselineEntry>,
    currentGen: number,
    summary: SyncSummary,
    budget: { value: number },
    confirmed = true,
  ): Promise<void> {
    const objects = await this.storage
      .list(plan.storagePrefix, { limit: SANDBOX_MAX_FILES_PER_WORKSPACE * 2 })
      .catch((err) => {
        console.warn(`[sandbox-sync] refresh list failed prefix=${plan.storagePrefix}`, err);
        return null;
      });
    if (!objects) {
      await this.markSynced(plan.storagePrefix, null);
      throw Object.assign(new Error("Cannot refresh the cloud file list."), { code: "sync_failed" });
    }
    // On cold attachWarm(), seed manifest ETags so unchanged files skip re-download.
    const hasMissingBaselineEtag = [...baseline.values()].some((e) => !e.etag);
    const manifest = hasMissingBaselineEtag
      ? await this.readManifest(await getWorkspaceArchivePointer(plan.storagePrefix))
      : null;
    const removed = new Set(baseline.keys());
    let unmatched = 0;
    const pulledBefore = summary.pulledFiles;
    const { eligible, truncated } = this.selectPullCandidates(objects, plan, budget, this.maxTotalBytes(), summary);
    if (truncated) {
      summary.incomplete = true;
      summary.warnings.push(`${plan.mountPath}: refresh exceeds the file count or byte limit.`);
      await this.markSynced(plan.storagePrefix, null);
      return;
    }
    const toFetch: PullCandidate[] = [];
    for (const item of eligible) {
      const { relPath, etag } = item;
      const prev = baseline.get(relPath);
      removed.delete(relPath);
      if (prev && prev.size === item.size) {
        if (etag && prev.etag === etag) continue;
        if (!prev.etag && matchesManifest(prev, etag, manifest?.files[relPath])) {
          prev.etag = etag;
          continue;
        }
      }
      toFetch.push(item);
    }

    // Disk-derived baselines include unpublished local additions. A truncated
    // listing likewise cannot prove that the owner removed a remote file.
    if (!confirmed || objects.length >= SANDBOX_MAX_FILES_PER_WORKSPACE * 2) {
      unmatched += removed.size;
    } else for (const rel of removed) {
      if (await reconcileWarmFile(this.sandbox, plan.mountPath, rel, baseline.get(rel)?.hash)) baseline.delete(rel);
      else unmatched++;
    }

    // Re-scan only changed paths' local hashes so we never clobber locally modified files.
    const localHashes = new Map<string, string>();
    for (let i = 0; i < toFetch.length; i += DELTA_EXEC_BATCH_SIZE) {
      const batch = toFetch.slice(i, i + DELTA_EXEC_BATCH_SIZE);
      const hashRes = await this.sandbox.exec(
        `cd ${shellQuote(plan.mountPath)} && sha256sum -z -- ${batch.map((b) => shellQuote(b.relPath)).join(" ")} 2>/dev/null || true`,
        { workingDirectory: "/", timeoutSeconds: 30 },
      );
      if (hashRes.exitCode === 0) {
        for (const rec of parseSha256ZOutput(hashRes.stdout)) {
          localHashes.set(rec.relPath, rec.hash);
        }
      }
    }

    // Local additions, edits and deletions all need pushAll's conflict check.
    const safeToPull = toFetch.filter(({ relPath }) => localHashes.get(relPath) === baseline.get(relPath)?.hash);

    const totalBytesRef = { value: budget.value - safeToPull.reduce((sum, item) => sum + item.size, 0) };
    if (safeToPull.length > 0) {
      const canDirect = await this.ensureDirectTransferProbed(summary);
      let pulledOk = false;
      if (!this.options.userId && !this.needsRelay(plan) && canDirect && this.isDirectTransferEnabled) {
        pulledOk = (await this.downloadFilesDirect(safeToPull, plan.mountPath, summary)) === "ok";
        if (pulledOk) {
          for (let i = 0; i < safeToPull.length; i += DELTA_EXEC_BATCH_SIZE) {
            const batch = safeToPull.slice(i, i + DELTA_EXEC_BATCH_SIZE);
            const hashRes = await this.sandbox.exec(
              `cd ${shellQuote(plan.mountPath)} && sha256sum -z -- ${batch.map((b) => shellQuote(b.relPath)).join(" ")} 2>/dev/null`,
              { workingDirectory: "/", timeoutSeconds: 30 },
            );
            const hashes = new Map(
              hashRes.exitCode === 0
                ? parseSha256ZOutput(hashRes.stdout).map((r) => [r.relPath, r.hash])
                : [],
            );
            for (const item of batch) {
              const hash = hashes.get(item.relPath);
              if (hash) {
                baseline.set(item.relPath, {
                  hash,
                  size: item.size,
                  ...(item.etag ? { etag: item.etag } : {}),
                });
              } else unmatched++;
              summary.pulledFiles += 1;
              summary.pulledBytes += item.size;
            }
          }
        }
      }
      if (!pulledOk && await this.pullPlanServerRelayed(plan, safeToPull, baseline, totalBytesRef, summary, Boolean(this.options.userId))) unmatched++;
    }
    const complete = unmatched === 0 && summary.pulledFiles - pulledBefore === toFetch.length;
    await this.markSynced(plan.storagePrefix, complete ? currentGen : null);
  }

  // Teardown has no session baseline. Trust an ETag only when the previous
  // manifest also matches the local bytes. Bound extra reads to a small delta.
  private async verifyIdleSnapshot(
    plan: SandboxMountPlan,
    baseline: Map<string, BaselineEntry>,
    pointer: WorkspaceArchivePointer | null,
  ): Promise<boolean> {
    const prefix = plan.storagePrefix;
    const limit = SANDBOX_MAX_FILES_PER_WORKSPACE * 2;
    const objects = await this.storage.list(prefix, { limit });
    if (objects.length >= limit) return false;
    const manifest = await this.readManifest(pointer);
    let matched = 0;
    let bytes = 0;
    const pending: Array<{ key: string; hash: string }> = [];
    for (const { key, size, etag } of objects) {
      const rel = key.startsWith(`${prefix}/`) ? key.slice(prefix.length + 1) : "";
      if (!rel || isSkippedRelPath(plan, rel, "pull")) continue;
      const entry = baseline.get(rel);
      if (!entry || entry.size !== size) return false;
      matched++;
      entry.etag = normalizeEtag(etag);
      if (matchesManifest(entry, entry.etag, manifest?.files[rel])) continue;
      bytes += size;
      if (pending.length >= ARCHIVE_COMPACT_MIN_DELTA_COUNT || bytes > SANDBOX_FALLBACK_MAX_FILE_BYTES) return false;
      pending.push({ key, hash: entry.hash });
    }
    if (matched !== baseline.size) return false;
    for (const { key, hash } of pending) {
      const remote = await this.storage.read(key);
      if (!remote || sha256Hex(remote) !== hash) return false;
    }
    return true;
  }

  async packDirtyArchives(): Promise<number> {
    const summary = newSummary();
    const canDirect = await this.ensureDirectTransferProbed(summary);
    if (!canDirect || !this.isDirectTransferEnabled) return 0;
    let packedCount = 0;
    for (const plan of this.plans) {
      if (!plan.writable || this.needsRelay(plan)) continue;
      const currentGen = await getWorkspaceArchiveGen(plan.storagePrefix);
      const pointer = await getWorkspaceArchivePointer(plan.storagePrefix);
      if (pointer && pointer.gen === currentGen) continue;
      if (await getSandboxSyncedGen(this.sandbox.id, plan.storagePrefix) !== currentGen) continue;
      const scanRes = await this.sandbox.exec(
        buildBatchedScanCommand(plan.mountPath, SANDBOX_MAX_FILE_BYTES),
        { workingDirectory: "/", timeoutSeconds: 60 },
      );
      if (scanRes.exitCode !== 0) continue;
      const baseline = new Map<string, BaselineEntry>();
      for (const rec of parseBatchedScanOutput(scanRes.stdout)) {
        baseline.set(rec.relPath, { hash: rec.hash, size: rec.size });
      }
      if (baseline.size === 0 || baseline.size > SANDBOX_MAX_FILES_PER_WORKSPACE) continue;
      try {
        if (!await this.verifyIdleSnapshot(plan, baseline, pointer)) continue;
      } catch (err) {
        console.warn(`[sandbox-sync] idle verification failed prefix=${plan.storagePrefix}`, err);
        continue;
      }
      const packed = await this.tryPublishArchive(
        plan,
        currentGen,
        baseline,
        summary,
        "idle teardown",
        { mode: "monotonic" },
      );
      if (packed) packedCount += 1;
    }
    return packedCount;
  }

  /**
   * Mirror a single cloud `write_file`/`edit_file` into the already-booted
   * sandbox so subsequent `exec` commands see the update immediately.
   */
  async mirrorWrite(storagePrefix: string, relPath: string, data: string | Buffer): Promise<void> {
    return this.sync(() => this.mirrorUnlocked(storagePrefix, relPath, data));
  }

  private async mirrorUnlocked(storagePrefix: string, relPath: string, data: string | Buffer): Promise<void> {
    if (!this.pulled) return;
    const plan = this.plansByPrefix.get(storagePrefix);
    if (!plan || !plan.writable) return;
    let cleanRel = relPath.replace(/\\/g, "/").trim();
    if (plan.isDefault) cleanRel = homeRelativePath(cleanRel);
    const mountPrefix = plan.mountPath.replace(/\/+$/, "");
    if (cleanRel === mountPrefix) return;
    if (cleanRel.startsWith(`${mountPrefix}/`)) cleanRel = cleanRel.slice(mountPrefix.length + 1);
    cleanRel = cleanRel.replace(/^\.?\//, "").replace(/^\/+/, "").replace(/\/+$/, "");
    if (!cleanRel || !isSafeDeltaRelPath(cleanRel) || isSkippedRelPath(plan, cleanRel, "pull")) return;
    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (bytes.byteLength > SANDBOX_MAX_FILE_BYTES) return;
    if (this.options.userId) {
      // A second writer may have arrived before this mirror callback. Use
      // the authoritative generation and guard every local replacement.
      await this.refreshUnlocked();
      return;
    }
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
    localHash: string | null,
    prev: BaselineEntry | undefined,
  ): Promise<
    | { status: "ok"; existingSize: number | null; etag?: string | null }
    | { status: "skip_identical"; entry: BaselineEntry }
    | { status: "conflict" }
  > {
    // A missing object is a concurrent deletion if we edited an existing file.
    const missing = prev && localHash !== null
      ? { status: "conflict" as const }
      : { status: "ok" as const, existingSize: null, etag: null };
    const prevEtag = normalizeEtag(prev?.etag);
    let headEtag: string | undefined;
    if (typeof this.storage.head === "function") {
      // Do not swallow transient S3 errors — only true 404/NoSuchKey returns null.
      const head = await this.storage.head(storageKey);
      if (!head) return missing;
      headEtag = normalizeEtag(head.etag);
      if (prevEtag && headEtag && headEtag === prevEtag) {
        return { status: "ok", existingSize: head.size, etag: headEtag };
      }
      if (head.size > SANDBOX_FALLBACK_MAX_FILE_BYTES) return { status: "conflict" };
    }

    const remote = this.storage.readWithMeta
      ? await this.storage.readWithMeta(storageKey)
      : { data: await this.storage.read(storageKey), etag: headEtag };
    const currentRemote = remote?.data;
    if (!currentRemote) return missing;
    const remoteHash = sha256Hex(currentRemote);
    if (remoteHash === localHash) {
      return {
        status: "skip_identical",
        entry: { hash: remoteHash, size: currentRemote.byteLength, etag: normalizeEtag(remote.etag) },
      };
    }
    if (!prev || remoteHash !== prev.hash) return { status: "conflict" };
    return { status: "ok", existingSize: currentRemote.byteLength, etag: normalizeEtag(remote.etag) };
  }

  async pushAll(): Promise<SyncSummary> {
    const summary = newSummary();
    // An idle reaper on another replica restores the committed baseline inside sync().
    if (!this.pulled && !this.options.shareBaseline) return summary;
    if (this.options.shareBaseline) return this.sync(() => this.pushAllUnlocked(summary));

    return withRedisLock(
      `ovo:sandbox:push:${this.sandbox.id}`,
      () => this.sync(() => this.pushAllUnlocked(summary)),
      { ttlSeconds: 90, waitMs: 120_000, renew: true },
    );
  }

  // The scan excludes symlinks and oversized files. Only propagate removals
  // after checking for these omitted paths, including broken symlinks.
  private async confirmDeletes(plan: SandboxMountPlan, candidates: string[], summary: SyncSummary): Promise<string[]> {
    const removed: string[] = [];
    for (let i = 0; i < candidates.length; i += DELTA_EXEC_BATCH_SIZE) {
      const batch = candidates.slice(i, i + DELTA_EXEC_BATCH_SIZE);
      const res = await this.sandbox.exec(
        `cd ${shellQuote(plan.mountPath)} || exit 1; for f in ${batch.map(shellQuote).join(" ")}; ` +
          `do if [ -e "$f" ] || [ -L "$f" ]; then printf '%s\\0' "$f"; fi; done`,
        { workingDirectory: "/", timeoutSeconds: 30 },
      );
      if (res.exitCode !== 0) continue;
      const present = new Set(res.stdout.split("\0"));
      removed.push(...batch.filter((rel) => !present.has(rel)));
    }
    summary.skippedFiles += candidates.length - removed.length;
    return removed;
  }

  private async pushAllUnlocked(summary: SyncSummary): Promise<SyncSummary> {
    await this.ensureDirectTransferProbed(summary, { allowRetryMissingTools: true });
    const maxTotalBytes = this.maxTotalBytes();
    let reservedBytes = 0;
    let uploadsSafe = true;
    const removals: (() => Promise<void>)[] = [];
    for (const plan of this.plans) {
      if (!plan.writable) continue;
      const prefix = plan.storagePrefix;
      const skippedBefore = summary.skippedFiles;
      const baseline = this.baselines.get(plan.mountPath) ?? new Map<string, BaselineEntry>();
      this.baselines.set(plan.mountPath, baseline);
      const maxSize = this.isDirectTransferEnabled ? SANDBOX_MAX_FILE_BYTES : SANDBOX_FALLBACK_MAX_FILE_BYTES;
      const scan = await this.sandbox.exec(buildBatchedScanCommand(plan.mountPath, maxSize), {
        workingDirectory: "/", timeoutSeconds: 60,
      });
      if (scan.exitCode !== 0) {
        summary.incomplete = true;
        uploadsSafe = false;
        summary.warnings.push(`${plan.mountPath}: push scan failed (exit ${scan.exitCode})`);
        await this.markSynced(prefix, null);
        continue;
      }
      const records = parseBatchedScanOutput(scan.stdout);
      let truncated = records.length > SANDBOX_MAX_FILES_PER_WORKSPACE;
      const seen = new Set<string>();
      const oversized = largePaths(scan.stdout);
      for (const rel of oversized) {
        seen.add(rel);
        if (!baseline.has(rel)) uploadsSafe = false;
        summary.skippedFiles++;
      }
      if (oversized.length) summary.warnings.push(
        `${plan.mountPath}/${oversized[0]}: ${oversized.length} file(s) over ${maxSize / 1024 / 1024} MiB were not saved.`,
      );
      const candidates = records.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE).filter(({ hash, size, relPath }) => {
        if (this.insideEntry(plan, relPath)) {
          summary.warnings.push("An incoming folder entry was replaced on disk. Those files were not uploaded.");
          summary.skippedFiles++;
          truncated = true;
          return false;
        }
        if (!isSafeDeltaRelPath(relPath) || isSkippedRelPath(plan, relPath, "push") || /[\n\r]/.test(relPath)) {
          summary.skippedFiles++;
          uploadsSafe = false;
          summary.warnings.push(`${plan.mountPath}: unsupported path omitted. Check for reserved names and invalid characters.`);
          return false;
        }
        seen.add(relPath);
        if (baseline.get(relPath)?.hash === hash) return false;
        if (!Number.isSafeInteger(size) || size < 0 || size > maxSize) {
          summary.skippedFiles++;
          truncated = true;
          return false;
        }
        return true;
      });
      const missing = truncated ? [] : [...baseline.keys()].filter((rel) => !seen.has(rel) && !this.insideEntry(plan, rel) && !isSkippedRelPath(plan, rel, "push"));
      const deletes = await this.confirmDeletes(plan, missing, summary);
      if (truncated) {
        uploadsSafe = false;
        summary.warnings.push(`${plan.mountPath}: scan incomplete or over the ${SANDBOX_MAX_FILES_PER_WORKSPACE} file limit.`);
      }
      if (truncated || summary.skippedFiles > skippedBefore) {
        summary.incomplete = true;
        await this.markSynced(prefix, null);
      }
      if (!candidates.length && !deletes.length) continue;
      // Scan outside the lock. Access, ETag, quota and the commit decision all
      // belong to the owner, even when this computer mounted a shared subtree.
      await withWorkspaceMutation(plan.ownerUserId, async () => {
        await this.options.assertAccess?.();
        const actor = this.options.userId;
        if (actor) await assertFolderWrite(actor, plan, [...candidates.map((c) => c.relPath), ...deletes]);
        let used = candidates.length ? (await getUserWorkspaceUsage(plan.ownerUserId, this.storage)).usedBytes : 0;
        let changed = false;
        const committed = (path: string) => {
          changed = true;
          if (plan.isDefault && isSkillPath(path)) summary.skillsChanged = true;
        };
        const skip = (rel: string, warning: string, blocksRemoval = true) => {
          if (blocksRemoval) uploadsSafe = false;
          summary.skippedFiles++;
          summary.incomplete = true;
          summary.warnings.push(`${plan.mountPath}/${rel}: ${warning}`);
        };
        let cursor = 0;
        const worker = async () => {
          for (;;) {
            const record = candidates[cursor++];
            if (!record) return;
            const { hash, size, relPath } = record;
            let key = `${prefix}/${relPath}`;
            let reservation = 0;
            try {
              let remote = await this.checkRemoteConflict(key, hash, baseline.get(relPath));
              let copy: string | undefined;
              if (remote.status === "conflict") {
                if (!actor) {
                  skip(relPath, "conflict detected; kept newer remote copy", !baseline.has(relPath));
                  continue;
                }
                copy = conflictPath(relPath, hash);
                if (seen.has(copy)) throw new Error("Local conflict copy already exists");
                key = `${prefix}/${copy}`;
                await assertFolderWrite(actor, plan, copy);
                remote = await this.checkRemoteConflict(key, hash, undefined);
                if (remote.status === "conflict") throw new Error("Conflict copy already exists");
              }
              if (remote.status === "ok") {
                const delta = size - (remote.existingSize ?? 0);
                if (reservedBytes + size > maxTotalBytes) {
                  truncated = true;
                  skip(relPath, `total sync byte cap (${maxTotalBytes}) reached`);
                  continue;
                }
                if (delta > 0 && used + delta > config.workspaceQuotaBytes) {
                  skip(relPath, "skipped (workspace storage quota exceeded)");
                  continue;
                }
                // Concurrent workers cannot spend a shrink until its PUT succeeds.
                reservation = Math.max(0, delta);
                used += reservation;
                reservedBytes += size;
                let etag;
                try {
                  etag = await this.upload(key, plan.mountPath, record, remote.etag, summary);
                } catch (error) {
                  reservedBytes -= size;
                  throw error;
                }
                used += Math.min(0, delta);
                committed(copy ?? relPath);
                if (!copy) baseline.set(relPath, { hash, size, etag });
                summary.pushedFiles++;
              } else if (!copy) baseline.set(relPath, remote.entry);
              if (copy) {
                // The local bytes are safe in a separate object. On refresh,
                // replace only if the file still matches these preserved bytes.
                baseline.set(relPath, { hash, size });
                (summary.conflictCopies ??= []).push(`${plan.mountPath}/${copy}`);
                skip(relPath, `conflict detected; saved local version as ${copy}`);
              }
            } catch (error) {
              used -= reservation;
              skip(relPath, `failed to push (${error instanceof Error ? error.message : String(error)})`);
            }
          }
        };
        const concurrency = Math.min(PUSH_CONCURRENCY, candidates.length);
        await Promise.all(Array.from({ length: concurrency }, worker));
        // A shell move appears as creation plus deletion, possibly on different
        // mounts. Commit no removals until every upload has a durable copy.
        if (deletes.length) removals.push(() => withWorkspaceMutation(plan.ownerUserId, async () => {
          await this.options.assertAccess?.();
          if (actor) await assertFolderWrite(actor, plan, deletes);
          let removed = false;
          for (const rel of deletes) {
            const prev = baseline.get(rel);
            if (!prev) continue;
            const key = `${prefix}/${rel}`;
            try {
              const remote = await this.checkRemoteConflict(key, null, prev);
              if (remote.status !== "ok") {
                skip(rel, "skipped delete because remote copy changed");
                if (actor) baseline.delete(rel); // Refresh the peer's version on next use.
                continue;
              }
              if (remote.existingSize !== null) {
                await this.storage.delete(key, remote.etag ?? undefined);
                summary.deletedFiles++;
                removed = true;
                committed(rel);
              }
              baseline.delete(rel);
            } catch (error) {
              skip(rel, `failed to delete (${error instanceof Error ? error.message : String(error)})`);
            }
          }
          if (removed) {
            const gen = await invalidateWorkspaceArchive(prefix);
            await this.markSynced(prefix, uploadsSafe && this.pulledGens.get(prefix) === gen - 1 ? gen : null);
          } else if (!uploadsSafe) await this.markSynced(prefix, null);
        }));
        const complete = !truncated && summary.skippedFiles === skippedBefore;
        if (changed) {
          const nextGen = await invalidateWorkspaceArchive(prefix);
          const current = this.pulledGens.get(prefix) === nextGen - 1;
          await this.markSynced(prefix, complete && current ? nextGen : null);
        } else if (!complete) await this.markSynced(prefix, null);
      });
    }
    if (uploadsSafe) {
      for (const commit of removals) {
        if (!uploadsSafe) break;
        await commit();
      }
    } else if (removals.length) summary.warnings.push("File deletions deferred until all new files are saved.");
    return summary;
  }
}

export async function packDirtyWorkspacesOnIdle(
  sandbox: SandboxInstance,
  storage: SyncStorage,
  plans: SandboxMountPlan[],
): Promise<number> {
  if (plans.length === 0) return 0;
  const session = new SandboxSyncSession(sandbox, storage, plans);
  return session.packDirtyArchives();
}
