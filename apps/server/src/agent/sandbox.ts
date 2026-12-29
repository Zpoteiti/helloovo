import { Sandbox, type Sandbox as OpenSandboxInstance } from "@alibaba-group/opensandbox";
import type { AppConfig } from "../config.js";
import { config } from "../config.js";
import { SANDBOX_DEFAULT_MOUNT_PATH } from "./sandbox-sync.js";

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
  readFile(path: string): Promise<Buffer>;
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
}

export interface SandboxProvider {
  readonly enabled: boolean;
  readonly kind: "opensandbox" | "disabled";
  readonly maxActive?: number;
  readonly warmTtlSeconds?: number;
  create(opts: SandboxCreateOptions): Promise<SandboxInstance>;
  /** Reconnect to an existing warm sandbox container by ID (and optional pool node ID). */
  connect?: (sandboxId: string, nodeId?: string) => Promise<SandboxInstance>;
  /** Optional fast reachability probe; throws SandboxOfflineError when unreachable. */
  ensureReachable?: () => Promise<void>;
  readonly createdAt?: number;
}

export class SandboxDisabledError extends Error {
  readonly code = "sandbox_disabled";
  readonly status = 503;
  constructor() {
    super("Cloud sandbox is disabled (OVO_OPENSANDBOX_DOMAIN is not configured)");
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
  const err = error as { code?: unknown; name?: unknown; status?: unknown; message?: unknown };
  const code = typeof err.code === "string" ? err.code.toUpperCase() : "";
  if (
    ["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_CONNECT_TIMEOUT"].includes(
      code,
    )
  ) {
    return true;
  }
  if (err.name === "TimeoutError" || err.name === "AbortError") return true;
  if (typeof err.status === "number" && err.status >= 500) return true;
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
    NonNullable<AppConfig["openSandbox"]>,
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

class OpenSandboxInstanceHandle implements SandboxInstance {
  readonly id: string;
  readonly nodeId?: string;
  private disposed = false;

  constructor(private readonly sandbox: OpenSandboxInstance, nodeId?: string) {
    this.id = String(sandbox.id);
    this.nodeId = nodeId;
  }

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
    let commandId: string | undefined;
    const interruptCommand = () => {
      if (commandId) {
        void this.sandbox.commands.interrupt(commandId).catch(() => undefined);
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
      return {
        exitCode,
        stdout,
        stderr,
        timedOut: execution.error?.name?.toLowerCase().includes("timeout") ?? false,
      };
    } finally {
      opts.signal?.removeEventListener("abort", interruptCommand);
    }
  }

  async readFile(path: string): Promise<Buffer> {
    const bytes = await this.sandbox.files.readBytes(path);
    return Buffer.from(bytes);
  }

  async writeFile(path: string, data: string | Uint8Array): Promise<void> {
    await this.sandbox.files.writeFiles([{ path, data }]);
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
    private readonly cfg: NonNullable<AppConfig["openSandbox"]>,
    deps: OpenSandboxProviderDeps = {},
  ) {
    this.fetchFn = deps.fetch ?? fetch;
    this.now = deps.now ?? Date.now;
    this.probeTimeoutMs = deps.probeTimeoutMs ?? SANDBOX_PROBE_TIMEOUT_MS;
    this.offlineCooldownMs = deps.offlineCooldownMs ?? SANDBOX_OFFLINE_COOLDOWN_MS;
  }

  static fromConfig(cfg: AppConfig = config): SandboxProvider | null {
    if (!cfg.openSandbox) return null;
    const nodes = cfg.openSandbox.nodes;
    if (nodes && nodes.length > 1) {
      return new OpenSandboxPoolProvider(
        nodes.map((node) => new OpenSandboxProvider(node)),
      );
    }
    if (nodes && nodes.length === 1) {
      return new OpenSandboxProvider(nodes[0]!);
    }
    return new OpenSandboxProvider(cfg.openSandbox);
  }

  get nodeId(): string {
    return this.cfg.id ?? "default";
  }

  get canCreate(): boolean {
    return this.cfg.maxActive <= 0 || this.active < this.cfg.maxActive;
  }

  get maxActive(): number {
    return this.cfg.maxActive;
  }

  get warmTtlSeconds(): number {
    return this.cfg.warmTtlSeconds;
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
      useServerProxy: this.cfg.useServerProxy ?? protocol === "https",
      ...(Object.keys(extraHeaders).length > 0 ? { headers: extraHeaders } : {}),
    };
  }

  async connect(sandboxId: string): Promise<SandboxInstance> {
    await this.ensureReachable();
    const sandbox = await Sandbox.connect({
      connectionConfig: this.buildConnectionConfig(),
      sandboxId,
    });
    return new OpenSandboxInstanceHandle(sandbox, this.nodeId);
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
      const sandbox = await Sandbox.create({
        connectionConfig: this.buildConnectionConfig(),
        image: opts.image ?? this.cfg.image,
        timeoutSeconds: opts.timeoutSeconds ?? this.cfg.timeoutSeconds,
        metadata: { workspaceId: sanitizeSandboxMetadataValue(opts.workspaceId) },
        env: opts.env,
        resource: {
          cpu: this.cfg.cpu ?? "1",
          memory: this.cfg.memory ?? "1Gi",
        },
        networkPolicy: buildSandboxNetworkPolicy(),
      });
      this.offlineUntil = 0;
      this.lastProbeError = undefined;
      const handle = new OpenSandboxInstanceHandle(sandbox, this.nodeId);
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

/**
 * Multi-node OpenSandbox pool with round-robin placement, per-node offline
 * circuit breaking, and sticky `nodeId` routing for warm reconnect/kill.
 */
export class OpenSandboxPoolProvider implements SandboxProvider {
  readonly enabled = true;
  readonly kind = "opensandbox" as const;
  private cursor = 0;
  private readonly nodesById = new Map<string, OpenSandboxProvider>();

  constructor(private readonly nodes: OpenSandboxProvider[]) {
    if (nodes.length === 0) {
      throw new Error("OpenSandboxPoolProvider requires at least one node");
    }
    for (const node of nodes) {
      this.nodesById.set(node.nodeId, node);
    }
  }

  get maxActive(): number {
    if (this.nodes.some((n) => n.maxActive <= 0)) return 0;
    return this.nodes.reduce((sum, n) => sum + n.maxActive, 0);
  }

  get warmTtlSeconds(): number {
    return this.nodes[0]!.warmTtlSeconds;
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

  async connect(sandboxId: string, nodeId?: string): Promise<SandboxInstance> {
    const target = (nodeId ? this.nodesById.get(nodeId) : undefined) ?? this.nodes[0]!;
    return target.connect(sandboxId);
  }

  async create(opts: SandboxCreateOptions): Promise<SandboxInstance> {
    const start = this.cursor % this.nodes.length;
    this.cursor = (this.cursor + 1) % this.nodes.length;
    let lastError: unknown;
    for (let i = 0; i < this.nodes.length; i += 1) {
      const node = this.nodes[(start + i) % this.nodes.length]!;
      try {
        return await node.create(opts);
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new SandboxOfflineError("all sandbox nodes unavailable");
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
