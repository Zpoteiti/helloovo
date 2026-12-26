import { createHash } from "node:crypto";
import path from "node:path";
import type { AccessibleWorkspaceInfo } from "../security/access.js";
import type { WorkspaceStorage } from "../storage/index.js";
import type { SandboxInstance } from "./sandbox.js";

export const SANDBOX_MAX_FILES_PER_WORKSPACE = 300;
export const SANDBOX_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const SANDBOX_MAX_TOTAL_SYNC_BYTES = 50 * 1024 * 1024;
const PULL_CONCURRENCY = 6;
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
      storagePrefix: ws.storagePrefix,
      mountPath,
      writable: ws.writable,
      isDefault: false,
    });
  }
  return plans;
}

function sha256Hex(data: Buffer | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function isSkippedRelativePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return true;
  const parts = normalized.split("/");
  return parts.some((seg) => !seg || seg === "." || seg === ".." || SKIP_PUSH_SEGMENTS.has(seg));
}

function isSkippedForPull(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.includes("\0")) return true;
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
  warnings: string[];
}

interface BaselineEntry {
  hash: string;
  size: number;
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
    const cleanRel = relPath.replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+/, "");
    if (isSkippedForPull(cleanRel)) return;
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

    for (const plan of this.plans) {
      if (!plan.writable) continue;
      const baseline = this.baselines.get(plan.mountPath) ?? new Map<string, BaselineEntry>();
      this.baselines.set(plan.mountPath, baseline);

      const scanCap = SANDBOX_MAX_FILES_PER_WORKSPACE + 1;
      const scanCmd = [
        `if [ -d ${shellQuote(plan.mountPath)} ]; then`,
        `cd ${shellQuote(plan.mountPath)} &&`,
        `find . -type f`,
        `-not -path './.offload/*' -not -path './.screenshots/*'`,
        `-not -path '*/node_modules/*' -not -path '*/.git/*'`,
        `-not -path '*/__pycache__/*' -not -path '*/.venv/*'`,
        `-size -${SANDBOX_MAX_FILE_BYTES + 1}c`,
        `2>/dev/null | head -n ${scanCap} | while IFS= read -r f; do`,
        `rel="\${f#./}";`,
        `h=$(sha256sum "$f" 2>/dev/null | cut -d' ' -f1);`,
        `sz=$(wc -c < "$f" 2>/dev/null | tr -d ' ');`,
        `[ -n "$h" ] && printf '%s\\t%s\\t%s\\n' "$h" "$sz" "$rel";`,
        `done; fi`,
      ].join(" ");

      const scan = await this.sandbox.exec(scanCmd, {
        workingDirectory: "/",
        timeoutSeconds: 30,
      });
      if (scan.exitCode !== 0) {
        summary.warnings.push(`${plan.mountPath}: push scan failed (exit ${scan.exitCode})`);
        continue;
      }

      const lines = scan.stdout
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .filter(Boolean);
      const truncated = lines.length > SANDBOX_MAX_FILES_PER_WORKSPACE;
      const seen = new Set<string>();

      for (const line of lines.slice(0, SANDBOX_MAX_FILES_PER_WORKSPACE)) {
        const firstTab = line.indexOf("\t");
        const secondTab = firstTab === -1 ? -1 : line.indexOf("\t", firstTab + 1);
        if (firstTab <= 0 || secondTab <= firstTab) continue;
        const hash = line.slice(0, firstTab).trim();
        const size = Number(line.slice(firstTab + 1, secondTab).trim());
        const relPath = line.slice(secondTab + 1);
        if (isSkippedRelativePath(relPath)) continue;
        seen.add(relPath);
        const prev = baseline.get(relPath);
        if (prev && prev.hash === hash) continue;
        if (!Number.isFinite(size) || size > SANDBOX_MAX_FILE_BYTES) {
          summary.skippedFiles += 1;
          continue;
        }
        try {
          const bytes = await this.sandbox.readFile(`${plan.mountPath}/${relPath}`);
          await this.storage.write(`${plan.storagePrefix}/${relPath}`, bytes);
          baseline.set(relPath, { hash: sha256Hex(bytes), size: bytes.byteLength });
          summary.pushedFiles += 1;
        } catch (error) {
          summary.warnings.push(
            `${plan.mountPath}/${relPath}: failed to push (${error instanceof Error ? error.message : String(error)})`,
          );
        }
      }

      // Only propagate deletions for previously synced files when the scan
      // completed without hitting the file-count cap.
      if (!truncated) {
        for (const relPath of [...baseline.keys()]) {
          if (seen.has(relPath)) continue;
          try {
            await this.storage.delete(`${plan.storagePrefix}/${relPath}`);
            baseline.delete(relPath);
            summary.deletedFiles += 1;
          } catch {
            // best effort
          }
        }
      }
    }

    return summary;
  }
}
