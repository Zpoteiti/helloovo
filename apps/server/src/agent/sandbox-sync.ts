import path from "node:path";
import { config } from "../config.js";
import { withRedisLock } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import { getUserWorkspaceUsage } from "../storage/quota.js";
import type { AccessibleWorkspaceInfo } from "../security/access.js";
import type { WorkspaceStorage } from "../storage/index.js";
import type { SandboxInstance } from "./sandbox.js";

export const SANDBOX_MAX_FILES_PER_WORKSPACE = 1000;
export const SANDBOX_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const SANDBOX_MAX_TOTAL_SYNC_BYTES = 50 * 1024 * 1024;
const PULL_CONCURRENCY = 16;
const SKIP_TOP_DIRS = [".offload", ".screenshots"];
const SKIP_PUSH_SEGMENTS = new Set([
  ".offload",
  ".screenshots",
  "node_modules",
  ".git",
  "__pycache__",
  ".venv",
]);

export interface SandboxMountPlan {
  workspaceId: string;
  name: string;
  ownerUserId?: string;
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
 * Map the user's Default workspace to `/workspace` and every additional owned,
 * org, or shared workspace to `/workspaces/<slug>` (disambiguating collisions).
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
        storagePrefix: ws.storagePrefix,
        mountPath: "/workspace",
        writable: true,
        isDefault: true,
      });
      usedPaths.add("/workspace");
      continue;
    }
    const baseSlug = slugifyWorkspaceName(ws.name);
    let slug =
      (slugCounts.get(baseSlug) ?? 0) > 1
        ? `${baseSlug}-${ws.id.slice(0, 6).toLowerCase()}`
        : baseSlug;
    let mountPath = `/workspaces/${slug}`;
    let counter = 2;
    while (usedPaths.has(mountPath)) {
      slug = `${baseSlug}-${ws.id.slice(0, 6).toLowerCase()}-${counter}`;
      mountPath = `/workspaces/${slug}`;
      counter += 1;
    }
    usedPaths.add(mountPath);
    plans.push({
      workspaceId: ws.id,
      name: ws.name,
      ownerUserId: ws.ownerUserId ?? undefined,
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
}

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
  // Walk mountPath -> relPath segments with dir_fd + O_NOFOLLOW inside the
  // container so neither parent directories nor the leaf can escape via symlink.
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
    // Container lacks python3; refuse symlinks explicitly before reading.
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
 * Bidirectional, bounded object-storage <-> OpenSandbox workspace synchronizer.
 * Never exposes S3/R2 credentials inside the sandbox container.
 */
export class SandboxSyncSession {
  private readonly baselines = new Map<string, Map<string, BaselineEntry>>();
  private readonly plansByPrefix = new Map<string, SandboxMountPlan>();
  private pulled = false;

  constructor(
    private readonly sandbox: SandboxInstance,
    private readonly storage: Pick<WorkspaceStorage, "list" | "read" | "write" | "delete">,
    public readonly plans: SandboxMountPlan[],
  ) {
    for (const plan of plans) {
      this.plansByPrefix.set(plan.storagePrefix, plan);
    }
  }

  get hasPulled(): boolean {
    return this.pulled;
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

    let totalBytes = 0;
    for (const plan of this.plans) {
      const baseline = new Map<string, BaselineEntry>();
      this.baselines.set(plan.mountPath, baseline);

      const objects = await this.storage
        .list(plan.storagePrefix, { limit: SANDBOX_MAX_FILES_PER_WORKSPACE * 2 })
        .catch(() => []);
      const prefixWithSlash = `${plan.storagePrefix}/`;
      const candidates = objects
        .map((obj) => ({
          key: obj.key,
          size: obj.size,
          relPath: obj.key.startsWith(prefixWithSlash) ? obj.key.slice(prefixWithSlash.length) : "",
        }))
        .filter((item) => item.relPath && !isSkippedForPull(item.relPath));

      if (candidates.length > SANDBOX_MAX_FILES_PER_WORKSPACE) {
        summary.skippedFiles += candidates.length - SANDBOX_MAX_FILES_PER_WORKSPACE;
        summary.warnings.push(
          `${plan.mountPath}: truncated at ${SANDBOX_MAX_FILES_PER_WORKSPACE} files`,
        );
      }
      const selected = candidates.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE);

      // Ensure parent directories exist before parallel writeFile calls.
      const parentDirs = new Set<string>();
      for (const item of selected) {
        const dir = path.posix.dirname(`${plan.mountPath}/${item.relPath}`);
        if (dir && dir !== "/") parentDirs.add(dir);
      }
      if (parentDirs.size > 0) {
        const dirCmd = [...parentDirs].map((d) => `mkdir -p ${shellQuote(d)}`).join(" && ");
        await this.sandbox.exec(dirCmd, { workingDirectory: "/", timeoutSeconds: 15 });
      }

      let cursor = 0;
      const worker = async () => {
        for (;;) {
          const idx = cursor;
          cursor += 1;
          const item = selected[idx];
          if (!item) return;
          if (item.size > SANDBOX_MAX_FILE_BYTES) {
            summary.skippedFiles += 1;
            summary.warnings.push(`${plan.mountPath}/${item.relPath}: exceeds 10 MB sync limit`);
            continue;
          }
          if (totalBytes + item.size > SANDBOX_MAX_TOTAL_SYNC_BYTES) {
            summary.skippedFiles += 1;
            continue;
          }
          const bytes = await this.storage.read(item.key).catch(() => null);
          if (!bytes) continue;
          if (bytes.byteLength > SANDBOX_MAX_FILE_BYTES) {
            summary.skippedFiles += 1;
            continue;
          }
          if (totalBytes + bytes.byteLength > SANDBOX_MAX_TOTAL_SYNC_BYTES) {
            summary.skippedFiles += 1;
            continue;
          }
          totalBytes += bytes.byteLength;
          await this.sandbox.writeFile(`${plan.mountPath}/${item.relPath}`, bytes);
          baseline.set(item.relPath, { hash: sha256Hex(bytes), size: bytes.byteLength });
          summary.pulledFiles += 1;
          summary.pulledBytes += bytes.byteLength;
        }
      };

      const workers = Array.from(
        { length: Math.min(PULL_CONCURRENCY, Math.max(1, selected.length)) },
        () => worker(),
      );
      await Promise.all(workers);

      if (!plan.writable) {
        // OS-level write guard for viewer-only shared workspaces.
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
    if (/^\/?workspace(?:\/|$)/.test(cleanRel)) {
      cleanRel = cleanRel.replace(/^\/?workspace(?:\/|$)/, "");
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

    let pushedBytes = 0;
    for (const plan of this.plans) {
      if (!plan.writable) continue;
      await withStoragePrefixLock(plan.storagePrefix, async () => {
        const baseline = this.baselines.get(plan.mountPath) ?? new Map<string, BaselineEntry>();
        this.baselines.set(plan.mountPath, baseline);

        const scanCap = SANDBOX_MAX_FILES_PER_WORKSPACE + 1;
        const scanCmd = [
          `if [ -d ${shellQuote(plan.mountPath)} ]; then`,
          `cd ${shellQuote(plan.mountPath)} &&`,
          `count=0;`,
          `find . -type f`,
          `-not -path './.offload/*' -not -path './.screenshots/*'`,
          `-not -path '*/node_modules/*' -not -path '*/.git/*'`,
          `-not -path '*/__pycache__/*' -not -path '*/.venv/*'`,
          `-size -${SANDBOX_MAX_FILE_BYTES + 1}c`,
          `-print0 2>/dev/null | while IFS= read -r -d '' f; do`,
          `count=$((count + 1));`,
          `if [ "$count" -gt ${scanCap} ]; then break; fi;`,
          `[ ! -L "$f" ] && [ -f "$f" ] || continue;`,
          `rel="\${f#./}";`,
          `h=$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1);`,
          `sz=$(wc -c < "$f" 2>/dev/null | tr -d ' ');`,
          `[ -n "$h" ] && printf '%s\\0%s\\0%s\\0' "$h" "$sz" "$rel";`,
          `done; fi`,
        ].join(" ");

        const scan = await this.sandbox.exec(scanCmd, {
          workingDirectory: "/",
          timeoutSeconds: 30,
        });
        if (scan.exitCode !== 0) {
          summary.warnings.push(`${plan.mountPath}: push scan failed (exit ${scan.exitCode})`);
          return;
        }

        const records = parseNulScanOutput(scan.stdout);
        let truncated = records.length > SANDBOX_MAX_FILES_PER_WORKSPACE;
        const seen = new Set<string>();
        const quotaByOwner = new Map<string, number>();

        const getOwnerUsedBytes = async (ownerUserId: string): Promise<number> => {
          const cached = quotaByOwner.get(ownerUserId);
          if (cached !== undefined) return cached;
          try {
            const { usedBytes } = await getUserWorkspaceUsage(ownerUserId, this.storage);
            quotaByOwner.set(ownerUserId, usedBytes);
            return usedBytes;
          } catch {
            return 0;
          }
        };

        for (const record of records.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE)) {
          const { hash, size, relPath } = record;
          if (isSkippedRelativePath(relPath) || relPath.includes("\n") || relPath.includes("\r")) {
            summary.skippedFiles += 1;
            continue;
          }
          seen.add(relPath);
          const prev = baseline.get(relPath);
          if (prev && prev.hash === hash) continue;
          if (!Number.isFinite(size) || size < 0 || size > SANDBOX_MAX_FILE_BYTES) {
            summary.skippedFiles += 1;
            continue;
          }
          if (pushedBytes + size > SANDBOX_MAX_TOTAL_SYNC_BYTES) {
            summary.skippedFiles += 1;
            truncated = true;
            summary.warnings.push(
              `${plan.mountPath}/${relPath}: total sync byte cap (${SANDBOX_MAX_TOTAL_SYNC_BYTES}) reached`,
            );
            continue;
          }
          const storageKey = `${plan.storagePrefix}/${relPath}`;
          try {
            const readRes = await readSandboxFileNoFollow(
              this.sandbox,
              plan.mountPath,
              relPath,
              SANDBOX_MAX_FILE_BYTES,
            );
            if (!readRes.ok) {
              summary.skippedFiles += 1;
              summary.warnings.push(
                `${plan.mountPath}/${relPath}: skipped (${readRes.detail})`,
              );
              continue;
            }
            const bytes = readRes.bytes;
            if (bytes.byteLength > SANDBOX_MAX_FILE_BYTES) {
              summary.skippedFiles += 1;
              summary.warnings.push(
                `${plan.mountPath}/${relPath}: skipped (exceeds ${SANDBOX_MAX_FILE_BYTES} bytes after read)`,
              );
              continue;
            }
            if (pushedBytes + bytes.byteLength > SANDBOX_MAX_TOTAL_SYNC_BYTES) {
              summary.skippedFiles += 1;
              truncated = true;
              summary.warnings.push(
                `${plan.mountPath}/${relPath}: total sync byte cap (${SANDBOX_MAX_TOTAL_SYNC_BYTES}) reached`,
              );
              continue;
            }
            const currentRemote = await this.storage.read(storageKey);
            let existingSize = 0;
            if (currentRemote) {
              existingSize = currentRemote.byteLength;
              const remoteHash = sha256Hex(currentRemote);
              if (remoteHash === hash) {
                baseline.set(relPath, { hash: remoteHash, size: existingSize });
                continue;
              }
              if (!prev || remoteHash !== prev.hash) {
                baseline.set(relPath, {
                  hash: remoteHash,
                  size: existingSize,
                });
                summary.skippedFiles += 1;
                summary.warnings.push(
                  `${plan.mountPath}/${relPath}: conflict detected; kept newer remote copy`,
                );
                continue;
              }
            }
            if (plan.ownerUserId) {
              const used = await getOwnerUsedBytes(plan.ownerUserId);
              const projected = Math.max(0, used - existingSize) + bytes.byteLength;
              if (projected > config.workspaceQuotaBytes) {
                summary.skippedFiles += 1;
                summary.warnings.push(
                  `${plan.mountPath}/${relPath}: skipped (workspace storage quota exceeded)`,
                );
                continue;
              }
              quotaByOwner.set(plan.ownerUserId, projected);
            }
            await this.storage.write(storageKey, bytes);
            pushedBytes += bytes.byteLength;
            baseline.set(relPath, { hash: sha256Hex(bytes), size: bytes.byteLength });
            summary.pushedFiles += 1;
            if (plan.isDefault && (relPath === "skills" || relPath.startsWith("skills/"))) {
              summary.skillsChanged = true;
            }
          } catch (error) {
            summary.warnings.push(
              `${plan.mountPath}/${relPath}: failed to push (${error instanceof Error ? error.message : String(error)})`,
            );
          }
        }

        // Only propagate deletions for previously synced files when the scan
        // completed without hitting the file-count or total-byte cap.
        if (!truncated) {
          for (const [relPath, prev] of [...baseline.entries()]) {
            if (seen.has(relPath)) continue;
            const storageKey = `${plan.storagePrefix}/${relPath}`;
            try {
              const currentRemote = await this.storage.read(storageKey);
              if (!currentRemote) {
                baseline.delete(relPath);
                continue;
              }
              const remoteHash = sha256Hex(currentRemote);
              if (remoteHash !== prev.hash) {
                baseline.set(relPath, {
                  hash: remoteHash,
                  size: currentRemote.byteLength,
                });
                summary.warnings.push(
                  `${plan.mountPath}/${relPath}: skipped delete because remote copy changed`,
                );
                continue;
              }
              await this.storage.delete(storageKey);
              baseline.delete(relPath);
              summary.deletedFiles += 1;
              if (plan.isDefault && (relPath === "skills" || relPath.startsWith("skills/"))) {
                summary.skillsChanged = true;
              }
            } catch {
              // best effort
            }
          }
        }
      });
    }

    return summary;
  }
}
