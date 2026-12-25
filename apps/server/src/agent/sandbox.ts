import { Sandbox, type Sandbox as OpenSandboxInstance } from "@alibaba-group/opensandbox";
import type { AppConfig } from "../config.js";
import { config } from "../config.js";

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
  exec(
    command: string,
    opts?: { workingDirectory?: string; timeoutSeconds?: number; env?: Record<string, string> },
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
}

export interface SandboxProvider {
  readonly enabled: boolean;
  readonly kind: "opensandbox" | "disabled";
  create(opts: SandboxCreateOptions): Promise<SandboxInstance>;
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

export function buildSandboxNetworkPolicy() {
  return {
    defaultAction: "allow" as const,
    egress: SANDBOX_BLOCKED_EGRESS_CIDRS.map((target) => ({
      action: "deny" as const,
      target,
    })),
  };
}

class OpenSandboxInstanceHandle implements SandboxInstance {
  readonly id: string;
  private disposed = false;

  constructor(private readonly sandbox: OpenSandboxInstance) {
    this.id = String(sandbox.id);
  }

  async exec(
    command: string,
    opts: { workingDirectory?: string; timeoutSeconds?: number; env?: Record<string, string> } = {},
  ): Promise<SandboxExecResult> {
    const execution = await this.sandbox.commands.run(command, {
      workingDirectory: opts.workingDirectory ?? "/workspace",
      timeoutSeconds: opts.timeoutSeconds ?? 120,
      envs: opts.env,
    });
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

export class OpenSandboxProvider implements SandboxProvider {
  readonly enabled = true;
  readonly kind = "opensandbox" as const;
  private active = 0;

  constructor(
    private readonly cfg: NonNullable<AppConfig["openSandbox"]>,
  ) {}

  static fromConfig(cfg: AppConfig = config): OpenSandboxProvider | null {
    return cfg.openSandbox ? new OpenSandboxProvider(cfg.openSandbox) : null;
  }

  get canCreate(): boolean {
    return this.cfg.maxActive <= 0 || this.active < this.cfg.maxActive;
  }

  async create(opts: SandboxCreateOptions): Promise<SandboxInstance> {
    if (!this.canCreate) {
      throw new Error("OpenSandbox max active sandboxes reached");
    }
    this.active += 1;
    try {
      const sandbox = await Sandbox.create({
        connectionConfig: {
          domain: this.cfg.domain,
          apiKey: this.cfg.apiKey,
        },
        image: opts.image ?? this.cfg.image,
        timeoutSeconds: this.cfg.timeoutSeconds,
        metadata: { workspaceId: opts.workspaceId },
        env: opts.env,
        resource: { cpu: "1", memory: "2Gi" },
        networkPolicy: buildSandboxNetworkPolicy(),
      });
      const handle = new OpenSandboxInstanceHandle(sandbox);
      const originalKill = handle.kill.bind(handle);
      handle.kill = async () => {
        try {
          await originalKill();
        } finally {
          this.active = Math.max(0, this.active - 1);
        }
      };
      return handle;
    } catch (error) {
      this.active = Math.max(0, this.active - 1);
      throw error;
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

/** Run a sandbox operation with paired kill()+close() cleanup. */
export async function withSandbox<T>(
  provider: SandboxProvider,
  opts: SandboxCreateOptions,
  fn: (sandbox: SandboxInstance) => Promise<T>,
): Promise<T> {
  if (!provider.enabled) throw new SandboxDisabledError();
  const sandbox = await provider.create(opts);
  try {
    return await fn(sandbox);
  } finally {
    try {
      await sandbox.kill();
    } catch {
      // best effort
    }
    try {
      await sandbox.close();
    } catch {
      // best effort
    }
  }
}
