import { setTimeout as delay } from "node:timers/promises";
import { Sandbox, SandboxManager, type Sandbox as OpenSandboxInstance } from "@alibaba-group/opensandbox";
import type { AppConfig, OpenSandboxNodeConfig } from "../config.js";
import { config } from "../config.js";
import {
  getSandboxNodeLoads,
  releaseSandboxNodeReservation,
  tryReserveSandboxNodeSlot,
} from "./sandbox-registry.js";
import { SANDBOX_DEFAULT_MOUNT_PATH } from "./sandbox-sync.js";
import { execdPty, type PtyClient } from "./execd-pty.js";

export function createLiveOutputTail(maxChars = 500_000) {
  let stdout = "";
  let stderr = "";
  const append = (cur: string, chunk: string) =>
    chunk ? (cur + chunk).slice(-maxChars) : cur;
  return {
    appendStdout: (chunk: string) => {
      stdout = append(stdout, chunk);
    },
    appendStderr: (chunk: string) => {
      stderr = append(stderr, chunk);
    },
    get stdout() {
      return stdout;
    },
    get stderr() {
      return stderr;
    },
    joined: () => [stdout, stderr].filter(Boolean).join("\n"),
  };
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export interface SandboxFileEntry {
  path: string;
  type: "file" | "directory";
  size?: number;
}

export interface SandboxInstance {
  readonly id: string;
  readonly nodeId?: string;
  terminal?(): Promise<PtyClient>;
  exec(
    command: string,
    opts?: {
      workingDirectory?: string;
      timeoutSeconds?: number;
      env?: Record<string, string>;
      signal?: AbortSignal;
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    },
  ): Promise<SandboxExecResult>;
  readFile(path: string, limit?: number): Promise<Buffer>;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  listFiles(path: string): Promise<SandboxFileEntry[]>;
  renew(seconds: number): Promise<void>;
  kill(): Promise<void>;
  close(): Promise<void>;
}

export interface SandboxCreateOptions {
  workspaceId: string;
  image?: string;
  env?: Record<string, string>;
  timeoutSeconds?: number;
  /** Skip per-replica in-memory maxActive gate when caller enforces a global Redis cap. */
  skipLocalLimit?: boolean;
  /** Registration consumes the reservation token. Release it if registration fails. */
  onReserved?: (release: () => Promise<void>, token: string) => void;
  /** Optional node-scoped LRU eviction callback invoked only when all reachable nodes are full. */
  evictIdleOnNodes?: (nodeIds: readonly string[]) => Promise<string | null>;
}

type Control = "pause" | "renew-paused" | "resume" | "kill";
export interface SandboxProvider {
  readonly enabled: boolean;
  readonly kind: "opensandbox" | "disabled";
  readonly maxActive?: number;
  readonly warmTtlSeconds?: number;
  create(opts: SandboxCreateOptions): Promise<SandboxInstance>;
  /** Reconnect to an existing warm sandbox container by ID (and optional pool node ID). */
  connect?: (sandboxId: string, nodeId?: string) => Promise<SandboxInstance>;
  /** Control-plane operations also work when the execution service is frozen. */
  control?: (action: Control, sandboxId: string, nodeId?: string) => Promise<void>;
  /** Optional fast reachability probe; throws SandboxOfflineError when unreachable. */
  ensureReachable?: () => Promise<void>;
  readonly createdAt?: number;
}

export class SandboxDisabledError extends Error {
  readonly code = "sandbox_disabled";
  readonly status = 503;
  constructor() {
    super("Cloud sandbox is disabled (OVO_OPENSANDBOX_NODES is not configured)");
    this.name = "SandboxDisabledError";
  }
}

export class SandboxOfflineError extends Error {
  readonly code = "sandbox_offline";
  readonly status = 503;
  constructor(detail?: string) {
    const suffix = detail ? ` (${detail})` : "";
    super(
      `Cloud sandbox is offline or unreachable${suffix}. Continue without cloud exec, or route to an online paired device via ovo_target_device.`,
    );
    this.name = "SandboxOfflineError";
  }
}

export const SANDBOX_PROBE_TIMEOUT_MS = 2_000;
export const SANDBOX_OFFLINE_COOLDOWN_MS = 20_000;

function isNetworkFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; name?: unknown; status?: unknown; statusCode?: unknown; message?: unknown };
  const code = typeof err.code === "string" ? err.code.toUpperCase() : "";
  if (
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET"].includes(
      code,
    )
  ) {
    return true;
  }
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (typeof err.status === "number" && err.status >= 500) return true;
  if (typeof err.statusCode === "number" && err.statusCode >= 500) return true;
  const message = typeof err.message === "string" ? err.message.toLowerCase() : "";
  return /timeout|timed out|econnrefused|etimedout|enotfound|socket hang up|fetch failed/.test(
    message,
  );
}

export function normalizeSandboxBaseUrl(domain: string): string {
  const trimmed = domain.trim().replace(/\/+$/, "");
  const url = /^https?:\/\//i.test(trimmed)
    ? new URL(trimmed)
    : new URL(`http://${trimmed}`);
  let pathname = url.pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/v1")) pathname = pathname.slice(0, -3);
  return `${url.protocol}//${url.host}${pathname}`;
}

/**
 * Egress rules allowing public internet while blocking RFC1918, loopback,
 * link-local / cloud metadata, CGNAT and unique-local IPv6 ranges.
 */
export const SANDBOX_BLOCKED_EGRESS_CIDRS = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "169.254.169.254/32",
  "100.64.0.0/10",
  "0.0.0.0/8",
  "::1/128",
  "fc00::/7",
  "fe80::/10",
  "metadata.google.internal",
] as const;

export const SANDBOX_BLOCKED_SMTP_PORTS = [25, 465, 587] as const;

export function buildSandboxNetworkPolicy() {
  return {
    defaultAction: "allow" as const,
    egress: [
      ...SANDBOX_BLOCKED_EGRESS_CIDRS.map((target) => ({
        action: "deny" as const,
        target,
      })),
      {
        action: "deny" as const,
        ports: [...SANDBOX_BLOCKED_SMTP_PORTS],
      },
    ],
  };
}

export function buildSandboxHeaders(
  cfg: Pick<
    OpenSandboxNodeConfig,
    "apiKey" | "cfAccessClientId" | "cfAccessClientSecret"
  >,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (cfg.apiKey) headers["OPEN-SANDBOX-API-KEY"] = cfg.apiKey;
  if (cfg.cfAccessClientId && cfg.cfAccessClientSecret) {
    headers["CF-Access-Client-Id"] = cfg.cfAccessClientId;
    headers["CF-Access-Client-Secret"] = cfg.cfAccessClientSecret;
  }
  return headers;
}

const rescuePath = "/tmp/.ovo-disk-reserve";
const diskFull = (text: string) => /no space left on device|disk quota exceeded/i.test(text);

class OpenSandboxInstanceHandle implements SandboxInstance {
  readonly id: string;
  readonly nodeId?: string;
  private disposed = false;

  private releasedReserve = false;
  constructor(private readonly sandbox: OpenSandboxInstance, nodeId?: string, private readonly quota = false) {
    this.id = String(sandbox.id);
    this.nodeId = nodeId;
  }

  // execd needs free space for stdout/stderr before it can even start rm.
  // Use the separate Files API to recover, never silently replay user input.
  async reserveScratch() {
    if (!this.quota) return;
    const res = await this.sandbox.commands.run(
      'umask 077; tmp=$(mktemp /tmp/ovo-recovery.XXXXXXXX) || exit 1; ' +
      'trap \'rm -f -- "$tmp"\' EXIT; dd if=/dev/zero of="$tmp" bs=1M count=4 status=none && ln -T "$tmp" ' + rescuePath,
      { workingDirectory: "/", timeoutSeconds: 10 },
    );
    if (res.error || res.exitCode !== 0) throw new Error("Cannot reserve sandbox cleanup space.");
    this.releasedReserve = false;
  }

  private async releaseScratch() {
    if (!this.quota || this.releasedReserve) return;
    try {
      await this.sandbox.files.deleteFiles([rescuePath]);
      this.releasedReserve = true;
    } catch (error) {
      console.warn("[sandbox] could not free scratch reserve", error instanceof Error ? error.name : "unknown");
    }
  }

  terminal() { return execdPty(this.sandbox); }

  async exec(
    command: string,
    opts: {
      workingDirectory?: string;
      timeoutSeconds?: number;
      env?: Record<string, string>;
      signal?: AbortSignal;
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    } = {},
  ): Promise<SandboxExecResult> {
    opts.signal?.throwIfAborted();
    let commandId: string | undefined;
    const interruptCommand = () => {
      if (commandId) {
        void this.sandbox.commands.interrupt(commandId).catch((err) => {
          console.warn(`[sandbox] interrupt failed sandbox=${this.id} command=${commandId}`, err);
        });
      }
    };
    opts.signal?.addEventListener("abort", interruptCommand, { once: true });
    try {
      const handlers =
        opts.signal || opts.onStdout || opts.onStderr
          ? {
              ...(opts.signal
                ? {
                    onInit: (init: { id: string }) => {
                      commandId = init.id;
                      if (opts.signal?.aborted) interruptCommand();
                    },
                  }
                : {}),
              ...(opts.onStdout
                ? { onStdout: (msg: { text: string }) => opts.onStdout!(msg.text) }
                : {}),
              ...(opts.onStderr
                ? { onStderr: (msg: { text: string }) => opts.onStderr!(msg.text) }
                : {}),
            }
          : undefined;
      const execution = await this.sandbox.commands.run(
        command,
        {
          workingDirectory: opts.workingDirectory ?? SANDBOX_DEFAULT_MOUNT_PATH,
          timeoutSeconds: opts.timeoutSeconds ?? 120,
          envs: opts.env,
        },
        handlers,
        opts.signal,
      );
      const stdout = (execution.logs.stdout ?? []).map((line) => line.text).join("");
      const stderr = (execution.logs.stderr ?? []).map((line) => line.text).join("");
      let exitCode = 0;
      if (typeof execution.exitCode === "number") exitCode = execution.exitCode;
      else if (execution.error) exitCode = execution.error.exitCode ?? 1;
      if (this.quota && exitCode && diskFull(stderr)) await this.releaseScratch();
      else if (this.releasedReserve && exitCode === 0) {
        await this.reserveScratch().catch(() => console.warn("[sandbox] disk still needs cleanup"));
      }
      return {
        exitCode,
        stdout,
        stderr,
        timedOut: execution.error?.name?.toLowerCase().includes("timeout") ?? false,
      };
    } catch (error) {
      if (!this.quota || !(error instanceof Error) || !diskFull(error.message)) throw error;
      await this.releaseScratch();
      throw Object.assign(new Error("Computer disk full. Remove large temporary files before continuing."), {
        code: "sandbox_disk_full",
      });
    } finally {
      opts.signal?.removeEventListener("abort", interruptCommand);
    }
  }

  async readFile(path: string, limit?: number): Promise<Buffer> {
    const bytes = limit === undefined ? await this.sandbox.files.readBytes(path) :
      await this.sandbox.files.readBytes(path, { range: "bytes=0-" + limit });
    if (limit !== undefined && bytes.byteLength > limit) throw new Error("Sandbox file exceeds read limit");
    return Buffer.from(bytes);
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    // The SDK copies a byte array into a Blob for FormData. Its streaming
    // upload accepts bounded views into the existing buffer without copying it.
    async function* chunks(bytes: Uint8Array) {
      const chunk = 128 * 1024;
      for (let i = 0; i < bytes.length; i += chunk) yield bytes.subarray(i, i + chunk);
    }
    const body = typeof data !== "string" && data.byteLength > 256 * 1024 ? chunks(data) : data;
    await this.sandbox.files.writeFiles([{ path, data: body }]);
  }

  async listFiles(path: string): Promise<SandboxFileEntry[]> {
    const entries = await this.sandbox.files.listDirectory({ path });
    return entries.map((item) => ({
      path: item.path,
      type: item.type === "directory" ? "directory" : "file",
      size: item.size,
    }));
  }

  async renew(seconds: number): Promise<void> {
    await this.sandbox.renew(seconds);
  }

  async kill(): Promise<void> {
    if (this.disposed) return;
    try {
      await this.sandbox.kill();
    } finally {
      this.disposed = true;
    }
  }

  async close(): Promise<void> {
    await this.sandbox.close();
  }
}

export interface OpenSandboxProviderDeps {
  fetch?: typeof fetch;
  now?: () => number;
  probeTimeoutMs?: number;
  offlineCooldownMs?: number;
}

export function sanitizeSandboxMetadataValue(value: string): string {
  const sanitized = value
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 63)
    .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "");
  return sanitized || "workspace";
}

export type OpenSandboxSingleNodeConfig = Omit<
  OpenSandboxNodeConfig,
  "id" | "priority" | "useServerProxy"
> & {
  id?: string;
  priority?: number;
  useServerProxy?: boolean;
  timeoutSeconds?: number;
  warmTtlSeconds?: number;
};

export class OpenSandboxProvider implements SandboxProvider {
  readonly enabled = true;
  readonly kind = "opensandbox" as const;
  private active = 0;
  private offlineUntil = 0;
  private lastProbeError: string | undefined;
  private probeInFlight: Promise<void> | null = null;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly probeTimeoutMs: number;
  private readonly offlineCooldownMs: number;

  constructor(
    private readonly cfg: OpenSandboxSingleNodeConfig,
    deps: OpenSandboxProviderDeps = {},
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS;
    this.offlineCooldownMs = deps.offlineCooldownMs ?? SANDBOX_OFFLINE_COOLDOWN_MS;
  }

  static fromConfig(cfg: AppConfig = config): SandboxProvider | null {
    if (!cfg.openSandbox || cfg.openSandbox.nodes.length === 0) return null;
    const { timeoutSeconds, warmTtlSeconds, nodes } = cfg.openSandbox;
    return new OpenSandboxPoolProvider(
      nodes.map(
        (node) =>
          new OpenSandboxProvider({
            ...node,
            timeoutSeconds,
            warmTtlSeconds,
          }),
      ),
      { warmTtlSeconds },
    );
  }

  get nodeId(): string {
    return this.cfg.id ?? "default";
  }

  get priority(): number {
    return this.cfg.priority ?? 0;
  }

  get activeCount(): number {
    return this.active;
  }

  get isOffline(): boolean {
    return this.now() < this.offlineUntil;
  }

  get canCreate(): boolean {
    return this.cfg.maxActive <= 0 || this.active < this.cfg.maxActive;
  }

  get maxActive(): number {
    return this.cfg.maxActive;
  }

  get warmTtlSeconds(): number {
    return this.cfg.warmTtlSeconds ?? 0;
  }

  private buildConnectionConfig() {
    const normalizedBase = normalizeSandboxBaseUrl(this.cfg.domain);
    const parsed = new URL(normalizedBase);
    const protocol: "http" | "https" = parsed.protocol === "https:" ? "https" : "http";
    const extraHeaders = buildSandboxHeaders(this.cfg);
    delete extraHeaders["OPEN-SANDBOX-API-KEY"];
    return {
      protocol,
      domain: `${parsed.host}${parsed.pathname === "/" ? "" : parsed.pathname}`,
      apiKey: this.cfg.apiKey,
      useServerProxy: this.cfg.useServerProxy ?? (!this.cfg.templateId && protocol === "https"),
      ...(Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
    };
  }

  async control(action: Control, sandboxId: string) {
    const manager = SandboxManager.create({ connectionConfig: this.buildConnectionConfig() });
    try {
      if (action === "kill") return await manager.killSandbox(sandboxId);
      if (this.cfg.templateId) return await this.controlTemplate(manager, action, sandboxId);
      const state = (await manager.getSandboxInfo(sandboxId)).status.state;
      if (action === "resume") {
        if (state !== "Running") await manager.resumeSandbox(sandboxId);
        return;
      }
      if (state !== "Paused") {
        if (action !== "pause") throw new Error("Running computer cannot receive a sleep lease");
        await manager.pauseSandbox(sandboxId);
      }
      // If every coordinator dies, the provider will reclaim the computer.
      await manager.renewSandbox(sandboxId, 900);
    } catch (error) {
      if (action === "renew-paused" && isNetworkFailure(error)) throw new SandboxOfflineError();
      throw error;
    } finally {
      await manager.close();
    }
  }

  private async controlTemplate(manager: SandboxManager, action: Exclude<Control, "kill">, id: string) {
    // A checkpoint can already be resumed locally while the artifact store
    // upload is in progress. A later failed publication invalidates it.
    const deadline = Date.now() + 120_000;
    const observe = async () => {
      const { state, reason } = (await manager.getSandboxInfo(id)).status;
      if (state === "Terminated" || (state === "Failed" && reason === "CheckpointPublishLost")) {
        // Only a confirmed terminal state authorizes a new computer. A slow
        // transition or temporary network failure must preserve the binding.
        await manager.killSandbox(id);
        throw Object.assign(new Error("Computer checkpoint expired"), { code: "sandbox_checkpoint_lost" });
      }
      if (state === "Failed" || state === "Stopping") throw new Error(`Computer is ${state}`);
      return state;
    };
    let state = await observe();
    const waitFor = async (target: "Paused" | "Running") => {
      for (let ms = 100; state !== target; ms = Math.min(1500, ms * 2)) {
        if (Date.now() >= deadline) throw new Error(`Computer did not reach ${target} (last state ${state})`);
        await delay(ms);
        state = await observe();
      }
    };
    if (state === "Pausing") await waitFor("Paused");
    if (state === "Resuming" || state === "Pending") await waitFor("Running");
    if (action === "resume") {
      if (state === "Paused") await manager.resumeSandbox(id, this.cfg.timeoutSeconds ?? 600);
      await waitFor("Running");
    } else if (state !== "Paused") {
      // Expiry is suspended on pause. Renewing a checkpoint returns 409.
      if (action !== "pause" || state !== "Running") throw new Error(`Cannot park computer in state ${state}`);
      await manager.pauseSandbox(id);
      await waitFor("Paused");
    }
  }

  async connect(sandboxId: string): Promise<SandboxInstance> {
    await this.ensureReachable();
    const sandbox = await Sandbox.connect({
      connectionConfig: this.buildConnectionConfig(),
      sandboxId,
    });
    return new OpenSandboxInstanceHandle(sandbox, this.nodeId, Boolean(this.cfg.disk || this.cfg.templateId));
  }

  private probeUrl(): string {
    return `${normalizeSandboxBaseUrl(this.cfg.domain)}/health`;
  }

  private async runProbe(): Promise<void> {
    const headers: Record<string, string> = {
      accept: "application/json",
      ...buildSandboxHeaders(this.cfg),
    };
    let response: Response;
    try {
      response = await this.fetchFn(this.probeUrl(), {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(this.probeTimeoutMs),
      });
    } catch (error) {
      throw new Error(
        error instanceof Error
          ? error.name === "TimeoutError" || error.name === "AbortError"
            ? `health probe timed out after ${this.probeTimeoutMs}ms`
            : error.message
          : String(error),
      );
    }
    if (!response.ok && response.status >= 500) {
      throw new Error(`health probe returned HTTP ${response.status}`);
    }
  }

  async ensureReachable(): Promise<void> {
    if (this.now() < this.offlineUntil) {
      throw new SandboxOfflineError(this.lastProbeError ?? "circuit breaker open");
    }
    if (this.probeInFlight) return this.probeInFlight;
    this.probeInFlight = (async () => {
      try {
        await this.runProbe();
        this.offlineUntil = 0;
        this.lastProbeError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.lastProbeError = message;
        this.offlineUntil = this.now() + this.offlineCooldownMs;
        throw new SandboxOfflineError(message);
      } finally {
        this.probeInFlight = null;
      }
    })();
    return this.probeInFlight;
  }

  async create(opts: SandboxCreateOptions): Promise<SandboxInstance> {
    await this.ensureReachable();
    if (!opts.skipLocalLimit && !this.canCreate) {
      throw new Error("OpenSandbox max active sandboxes reached");
    }
    this.active += 1;
    try {
      const options = {
        connectionConfig: this.buildConnectionConfig(),
        timeoutSeconds: opts.timeoutSeconds ?? this.cfg.timeoutSeconds ?? 600,
        metadata: { [this.cfg.templateId ? "workspace-id" : "workspaceId"]: sanitizeSandboxMetadataValue(opts.workspaceId) },
        env: opts.env,
        networkPolicy: buildSandboxNetworkPolicy(),
      };
      if (this.cfg.templateId && opts.image) throw new Error("Cannot override a Fast Sandbox template image");
      // A template owns its resource shape and boots a prebuilt microVM.
      // Runtime-init applies per-instance environment variables after restore.
      const sandbox = this.cfg.templateId
        ? await Sandbox.createFromTemplate({
            ...options, templateId: this.cfg.templateId,
            extensions: { "bootstrap.execd.runtime-init": "enable" },
          })
        : await Sandbox.create({
            ...options, image: opts.image ?? this.cfg.image,
            resource: {
              cpu: this.cfg.cpu ?? "1",
              memory: this.cfg.memory ?? "1Gi",
              ...(this.cfg.disk && { disk: this.cfg.disk }),
            },
          });
      this.offlineUntil = 0;
      this.lastProbeError = undefined;
      const handle = new OpenSandboxInstanceHandle(sandbox, this.nodeId, Boolean(this.cfg.disk || this.cfg.templateId));
      try {
        await handle.reserveScratch();
      } catch (error) {
        await handle.kill().catch(() => console.warn("[sandbox] failed to retire unusable computer"));
        await handle.close().catch(() => console.warn("[sandbox] failed to close unusable computer"));
        throw error;
      }
      const originalKill = handle.kill.bind(handle);
      const originalClose = handle.close.bind(handle);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        this.active = Math.max(0, this.active - 1);
      };
      handle.kill = async () => {
        try {
          await originalKill();
        } finally {
          release();
        }
      };
      handle.close = async () => {
        try {
          await originalClose();
        } finally {
          release();
        }
      };
      return handle;
    } catch (error) {
      this.active = Math.max(0, this.active - 1);
      if (isNetworkFailure(error)) {
        this.lastProbeError =
          error instanceof Error ? error.message : String(error);
        this.offlineUntil = this.now() + this.offlineCooldownMs;
      }
      throw error;
    }
  }
}

export interface OpenSandboxPoolDeps {
  warmTtlSeconds?: number;
  getNodeLoads?: (nodeIds: readonly string[]) => Promise<Map<string, number>>;
  tryReserveNode?: (nodeId: string, maxActive: number, token: string) => Promise<boolean>;
  releaseNodeReservation?: (nodeId: string, token: string) => Promise<void>;
}

/**
 * Capacity-aware OpenSandbox pool: orders healthy nodes by
 * `(priority ASC, utilization ASC, remaining DESC, declaration index ASC)`,
 * reserves slots atomically in Redis when `skipLocalLimit` (global cap) is on,
 * and rejects unknown `nodeId` reconnects instead of routing to the wrong host.
 */
export class OpenSandboxPoolProvider implements SandboxProvider {
  readonly enabled = true;
  readonly kind = "opensandbox" as const;
  private readonly nodesById = new Map<string, OpenSandboxProvider>();
  private readonly configuredWarmTtlSeconds?: number;
  private readonly getNodeLoads: (nodeIds: readonly string[]) => Promise<Map<string, number>>;
  private readonly tryReserveNode: (nodeId: string, maxActive: number, token: string) => Promise<boolean>;
  private readonly releaseNodeReservation: (nodeId: string, token: string) => Promise<void>;

  constructor(
    private readonly nodes: OpenSandboxProvider[],
    deps: OpenSandboxPoolDeps = {},
  ) {
    if (nodes.length === 0) {
      throw new Error("OpenSandboxPoolProvider requires at least one node");
    }
    this.configuredWarmTtlSeconds = deps.warmTtlSeconds;
    this.getNodeLoads = deps.getNodeLoads ?? getSandboxNodeLoads;
    this.tryReserveNode = deps.tryReserveNode ?? tryReserveSandboxNodeSlot;
    this.releaseNodeReservation = deps.releaseNodeReservation ?? releaseSandboxNodeReservation;
    for (const node of nodes) {
      this.nodesById.set(node.nodeId, node);
    }
  }

  get maxActive(): number {
    return this.nodes.reduce((sum, n) => sum + Math.max(0, n.maxActive), 0);
  }

  get warmTtlSeconds(): number {
    return this.configuredWarmTtlSeconds ?? this.nodes[0]!.warmTtlSeconds;
  }

  private rankNodes(loads: Map<string, number>, excludedIds: ReadonlySet<string>) {
    return this.nodes
      .map((node, index) => ({
        node,
        index,
        load: loads.get(node.nodeId) ?? 0,
        priority: node.priority ?? 0,
      }))
      .filter(({ node, load }) => {
        if (excludedIds.has(node.nodeId) || node.isOffline) return false;
        return node.maxActive <= 0 || load < node.maxActive;
      })
      .sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const aUtil = a.node.maxActive > 0 ? a.load / a.node.maxActive : 0;
        const bUtil = b.node.maxActive > 0 ? b.load / b.node.maxActive : 0;
        if (aUtil !== bUtil) return aUtil - bUtil;
        const aRem = a.node.maxActive > 0 ? a.node.maxActive - a.load : Number.MAX_SAFE_INTEGER;
        const bRem = b.node.maxActive > 0 ? b.node.maxActive - b.load : Number.MAX_SAFE_INTEGER;
        if (aRem !== bRem) return bRem - aRem;
        return a.index - b.index;
      })
      .map((entry) => entry.node);
  }

  async ensureReachable(): Promise<void> {
    let lastError: unknown;
    for (const node of this.nodes) {
      try {
        await node.ensureReachable();
        return;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SandboxOfflineError("all sandbox nodes offline");
  }

  private nodeById(nodeId?: string) {
    const target = nodeId ? this.nodesById.get(nodeId) : this.nodes[0];
    if (!target) throw Object.assign(new Error('Unknown OpenSandbox node "' + nodeId + '"'), {
      code: "sandbox_node_removed",
    });
    return target;
  }

  async control(action: Control, sandboxId: string, nodeId?: string) {
    return this.nodeById(nodeId).control(action, sandboxId);
  }

  async connect(sandboxId: string, nodeId?: string) {
    return this.nodeById(nodeId).connect(sandboxId);
  }

  async create(opts: SandboxCreateOptions): Promise<SandboxInstance> {
    const nodeIds = this.nodes.map((n) => n.nodeId);
    const excludedIds = new Set<string>();
    let lastError: unknown;
    let evictionAttempts = 0;

    while (true) {
      const loads = opts.skipLocalLimit
        ? await this.getNodeLoads(nodeIds)
        : new Map(this.nodes.map((n) => [n.nodeId, n.activeCount ?? 0]));
      const candidates = this.rankNodes(loads, excludedIds);

      for (const node of candidates) {
        let reservationToken: string | null = null;
        if (opts.skipLocalLimit) {
          const token = crypto.randomUUID();
          const reserved = await this.tryReserveNode(node.nodeId, node.maxActive, token);
          if (!reserved) continue;
          reservationToken = token;
        }
        try {
          if (node.ensureReachable) await node.ensureReachable();
          const instance = await node.create(opts);
          if (reservationToken) {
            const boundToken = reservationToken;
            let released = false;
            const release = async () => {
              if (released) return;
              released = true;
              await this.releaseNodeReservation(node.nodeId, boundToken);
            };
            if (opts.onReserved) {
              opts.onReserved(release, boundToken);
            } else {
              await release();
            }
          }
          return instance;
        } catch (err) {
          if (reservationToken) {
            await this.releaseNodeReservation(node.nodeId, reservationToken);
          }
          lastError = err;
          excludedIds.add(node.nodeId);
        }
      }

      if (opts.skipLocalLimit && opts.evictIdleOnNodes && evictionAttempts < this.nodes.length + 2) {
        const healthyIds = this.nodes
          .filter((n) => !excludedIds.has(n.nodeId) && !n.isOffline)
          .map((n) => n.nodeId);
        if (healthyIds.length > 0) {
          evictionAttempts += 1;
          const evictedNodeId = await opts.evictIdleOnNodes(healthyIds);
          if (evictedNodeId) continue;
        }
      }

      if (excludedIds.size >= this.nodes.length) {
        throw lastError instanceof Error
          ? lastError
          : new SandboxOfflineError("all sandbox nodes unavailable");
      }
      throw new Error("OpenSandbox max active sandboxes reached");
    }
  }
}

const disabledProvider: SandboxProvider = {
  enabled: false,
  kind: "disabled",
  async create() {
    throw new SandboxDisabledError();
  },
};

export function createSandboxProvider(cfg: AppConfig = config): SandboxProvider {
  return OpenSandboxProvider.fromConfig(cfg) ?? disabledProvider;
}

export const sandboxProvider: SandboxProvider = createSandboxProvider();
