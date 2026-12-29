import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { McpWebSocketTransport, type WebSocketLike } from "@helloovo/mcp-ws-transport";
import { PairDeviceHandshakeSchema, ServerHandshakeAckSchema, type PairDeviceHandshake, type ServerHandshakeAck } from "@helloovo/shared";
import { z } from "zod";
import { defaultConfig, defaultConfigPath, loadConfig, saveConfig, type DeviceConfig } from "./config.js";
import { JobManager, runCommand } from "./exec.js";
import * as fsTools from "./fs-tools.js";
import { LocalMcpManager } from "./local-mcp.js";
import { fileManifest, filePullBatch, filePushBatch } from "./transfer.js";
import { resolveSafePath, validateDeviceName, verifyServerHandshake } from "./security.js";

export const HANDSHAKE_TIMEOUT_MS = 5_000;

export function deviceWsUrl(serverUrl: string): string {
  const url = new URL(serverUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") {
    throw new Error(`Unsupported server URL protocol: ${url.protocol}`);
  }
  url.pathname = "/ws/device";
  url.search = "";
  url.hash = "";
  return url.toString();
}

function currentPlatform(): PairDeviceHandshake["platform"] {
  if (process.platform === "win32" || process.platform === "darwin") return process.platform;
  return "linux";
}

function handshakeFrame(config: DeviceConfig, pairingCode?: string): PairDeviceHandshake {
  return PairDeviceHandshakeSchema.parse({
    type: "hello",
    ...(pairingCode ? { pairingCode } : {}),
    ...(!pairingCode && config.deviceToken ? { deviceToken: config.deviceToken } : {}),
    deviceName: validateDeviceName(config.deviceName),
    platform: currentPlatform(),
    capabilities: ["fs_exec"],
    appVersion: "0.1.0",
    nonce: randomBytes(24).toString("base64url"),
  });
}

interface HandshakeConnection {
  socket: WebSocket;
  ack: ServerHandshakeAck;
  fingerprint: string;
}

/** Opens WSS (never with `?token=`) and sends the first-frame handshake within 5s. */
export async function openAndHandshake(
  serverUrl: string,
  handshake: PairDeviceHandshake,
  pinnedFingerprint?: string | null,
  timeoutMs = HANDSHAKE_TIMEOUT_MS,
): Promise<HandshakeConnection> {
  const socket = new WebSocket(deviceWsUrl(serverUrl), { handshakeTimeout: timeoutMs });
  return await new Promise<HandshakeConnection>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(new Error("Handshake timed out after 5s")), timeoutMs);
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("open", onOpen);
      socket.off("message", onMessage);
      socket.off("error", onError);
      socket.off("close", onClose);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.terminate();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onOpen = () => socket.send(JSON.stringify(PairDeviceHandshakeSchema.parse(handshake)));
    const onMessage = (data: WebSocket.RawData) => {
      let frame: unknown;
      try {
        frame = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object" || (frame as { type?: unknown }).type !== "welcome") return;
      let parsedAck: ServerHandshakeAck | null = null;
      try {
        parsedAck = ServerHandshakeAckSchema.parse(frame);
        const { fingerprint } = verifyServerHandshake(parsedAck, pinnedFingerprint, handshake.nonce);
        settled = true;
        cleanup();
        resolve({ socket, ack: parsedAck, fingerprint });
      } catch (err) {
        if (err && typeof err === "object" && parsedAck) {
          const record = err as { presentedFingerprint?: unknown; code?: unknown };
          if (record.presentedFingerprint === undefined) {
            record.presentedFingerprint = parsedAck.serverFingerprint;
          }
          if (record.code === "server_fingerprint_mismatch" && record.presentedFingerprint === undefined) {
            record.presentedFingerprint = parsedAck.serverFingerprint;
          }
        }
        fail(err);
      }
    };
    const onError = (err: Error) => fail(err);
    const onClose = (code: number, reason: Buffer) => {
      const reasonText = reason.toString();
      const err = Object.assign(
        new Error(`Connection closed during handshake (${code}${reasonText ? `: ${reasonText}` : ""})`),
        {
          closeCode: code,
          closeReason: reasonText,
          ...(code === 4001 &&
          (reasonText.includes("device_revoked") || reasonText.includes("invalid_device_token"))
            ? { code: "device_revoked" }
            : {}),
        },
      );
      fail(err);
    };
    socket.on("open", onOpen);
    socket.on("message", onMessage);
    socket.on("error", onError);
    socket.on("close", onClose);
  });
}

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

async function wrap(fn: () => Promise<unknown> | unknown): Promise<ToolResult> {
  try {
    const result = await fn();
    return { content: [{ type: "text", text: typeof result === "string" ? result : JSON.stringify(result ?? null) }] };
  } catch (err) {
    return { isError: true, content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }] };
  }
}

export interface DaemonToolDefinition {
  name: string;
  description: string;
  /** Zod raw shape used by McpServer.registerTool to emit a full JSON Schema. */
  inputSchema: Record<string, z.ZodTypeAny>;
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export function buildMcpServer(
  config: DeviceConfig,
  jobs: JobManager,
  localMcp: LocalMcpManager,
  extraTools: DaemonToolDefinition[] = [],
): McpServer {
  const server = new McpServer({ name: "helloovo-daemon", version: "0.1.0" });
  const roots = config.workspaceRoots;
  const pathOpts = { restrict: Boolean(config.restrictToWorkspaceRoots) };
  const resolveCwd = (cwd?: string) => resolveSafePath(roots, cwd ?? ".", pathOpts);
  if (config.serverUrl) {
    localMcp.setOAuthRedirectUrl(`${config.serverUrl.replace(/\/+$/, "")}/api/mcp/oauth/callback`);
  }

  server.registerTool(
    "read_file",
    {
      description: "Read a text file (line-paged), image, or native PDF (<= 20 MiB).",
      inputSchema: {
        path: z.string(),
        offset: z.number().int().optional(),
        limit: z.number().int().optional(),
        maxChars: z.number().int().optional(),
      },
    },
    (args) => wrap(() => fsTools.readFileTool(roots, args, pathOpts)),
  );
  server.registerTool(
    "write_file",
    {
      description: "Write a UTF-8 file inside the workspace roots.",
      inputSchema: { path: z.string(), content: z.string() },
    },
    (args) => wrap(() => fsTools.writeFileTool(roots, args, pathOpts)),
  );
  server.registerTool(
    "edit_file",
    {
      description: "Replace exact text in a file (must be unique unless replaceAll is true).",
      inputSchema: {
        path: z.string(),
        oldString: z.string(),
        newString: z.string(),
        replaceAll: z.boolean().optional(),
      },
    },
    (args) => wrap(() => fsTools.editFileTool(roots, args, pathOpts)),
  );
  server.registerTool(
    "list_dir",
    {
      description: "List directory entries inside the workspace roots.",
      inputSchema: { path: z.string().optional() },
    },
    (args) => wrap(() => fsTools.listDirTool(roots, args, pathOpts)),
  );
  server.registerTool(
    "glob",
    {
      description: "Find files by glob pattern relative to a workspace directory.",
      inputSchema: { pattern: z.string(), path: z.string().optional(), limit: z.number().int().optional() },
    },
    (args) => wrap(() => fsTools.globTool(roots, args, pathOpts)),
  );
  server.registerTool(
    "grep",
    {
      description: "Search text files with a regular expression.",
      inputSchema: {
        pattern: z.string(),
        path: z.string().optional(),
        glob: z.string().optional(),
        maxResults: z.number().int().optional(),
        caseSensitive: z.boolean().optional(),
      },
    },
    (args) => wrap(() => fsTools.grepTool(roots, args, pathOpts)),
  );
  server.registerTool(
    "exec",
    {
      description: "Run a shell command with a sanitized environment. Set background=true to get a jobId.",
      inputSchema: {
        command: z.string(),
        cwd: z.string().optional(),
        timeoutMs: z.number().int().positive().optional(),
        background: z.boolean().optional(),
      },
    },
    (args) =>
      wrap(async () => {
        const cwd = await resolveCwd(args.cwd);
        if (args.background) return jobs.start(args.command, { cwd, timeoutMs: args.timeoutMs });
        return await runCommand(args.command, { cwd, timeoutMs: args.timeoutMs });
      }),
  );
  server.registerTool(
    "exec_poll",
    {
      description: "Poll incremental stdout/stderr from a background exec job.",
      inputSchema: {
        jobId: z.string(),
        offset: z.union([z.number().int().nonnegative(), z.object({ stdout: z.number().int().nonnegative().optional(), stderr: z.number().int().nonnegative().optional() })]).optional(),
      },
    },
    (args) => wrap(() => jobs.poll(args.jobId, args.offset ?? 0)),
  );
  server.registerTool(
    "exec_kill",
    {
      description: "Kill a background exec job's process group.",
      inputSchema: { jobId: z.string() },
    },
    (args) => wrap(() => jobs.kill(args.jobId)),
  );
  server.registerTool(
    "local_mcp_list",
    { description: "List locally configured MCP servers (~/.helloovo/mcp.json) and their tools.", inputSchema: {} },
    () => wrap(() => localMcp.list()),
  );
  server.registerTool(
    "local_mcp_call",
    {
      description: "Call a tool on a locally configured MCP server.",
      inputSchema: {
        server: z.string(),
        tool: z.string(),
        arguments: z.record(z.string(), z.unknown()).optional(),
      },
    },
    (args) => wrap(() => localMcp.call(args.server, args.tool, args.arguments ?? {})),
  );
  server.registerTool(
    "local_mcp_upsert",
    {
      description: "Add or update a local MCP server in ~/.helloovo/mcp.json and probe its tools.",
      inputSchema: {
        name: z.string(),
        transport: z.enum(["stdio", "http", "sse"]),
        command: z.string().optional(),
        args: z.array(z.string()).optional(),
        cwd: z.string().optional(),
        env: z.record(z.string(), z.string()).optional(),
        url: z.string().url().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        oauth: z.boolean().optional(),
        disabled: z.boolean().optional(),
      },
    },
    (args) =>
      wrap(async () => {
        const res = await localMcp.upsertServer(args);
        try {
          server.sendToolListChanged();
        } catch {
          // best effort when notifying connected server
        }
        return res;
      }),
  );
  server.registerTool(
    "local_mcp_remove",
    {
      description: "Remove a local MCP server from ~/.helloovo/mcp.json and close its connection.",
      inputSchema: {
        name: z.string(),
      },
    },
    (args) =>
      wrap(async () => {
        const res = await localMcp.removeServer(args.name);
        try {
          server.sendToolListChanged();
        } catch {
          // best effort
        }
        return res;
      }),
  );
  server.registerTool(
    "local_mcp_oauth_start",
    {
      description: "Internal Server-Relayed OAuth RPC: start local PKCE authorization without leaving code_verifier off-device.",
      inputSchema: {
        name: z.string(),
        redirectUrl: z.string().url(),
        state: z.string().min(16),
        ttlMs: z.number().int().positive().max(3_600_000).optional(),
      },
    },
    (args) =>
      wrap(async () => {
        const res = await localMcp.startAuthorization(args.name, {
          redirectUrl: args.redirectUrl,
          state: args.state,
          ttlMs: args.ttlMs,
        });
        if (res.status === "connected") {
          try {
            server.sendToolListChanged();
          } catch {
            // best effort
          }
        }
        return res;
      }),
  );
  server.registerTool(
    "local_mcp_oauth_callback",
    {
      description: "Internal Server-Relayed OAuth RPC: exchange relayed code using local PKCE code_verifier.",
      inputSchema: {
        state: z.string().min(16),
        code: z.string().min(1),
      },
    },
    (args) =>
      wrap(async () => {
        const res = await localMcp.completeAuthorization(args.state, args.code);
        if (res.ok && res.status === "connected") {
          try {
            server.sendToolListChanged();
          } catch {
            // best effort
          }
        }
        return res;
      }),
  );
  server.registerTool(
    "file_manifest",
    {
      description: "Internal transfer RPC: inspect a regular file or recursive directory manifest.",
      inputSchema: {
        path: z.string(),
      },
    },
    (args) => wrap(() => fileManifest(roots, args.path, pathOpts)),
  );
  server.registerTool(
    "file_pull_batch",
    {
      description: "Internal transfer RPC: concurrently download files from server transfer tickets.",
      inputSchema: {
        dstPath: z.string(),
        kind: z.enum(["file", "dir"]),
        overwrite: z.boolean().optional(),
        items: z.array(z.object({ ticket: z.string(), relPath: z.string() })),
      },
    },
    (args) =>
      wrap(() => {
        if (!config.serverUrl || !config.deviceToken) {
          throw new Error("Server URL or device token missing for file transfer");
        }
        return filePullBatch(
          roots,
          {
            serverUrl: config.serverUrl,
            deviceToken: config.deviceToken,
            dstPath: args.dstPath,
            kind: args.kind,
            overwrite: args.overwrite,
            items: args.items,
          },
          pathOpts,
        );
      }),
  );
  server.registerTool(
    "file_push_batch",
    {
      description: "Internal transfer RPC: concurrently upload files to server transfer tickets.",
      inputSchema: {
        srcPath: z.string(),
        kind: z.enum(["file", "dir"]),
        items: z.array(z.object({ ticket: z.string(), relPath: z.string() })),
      },
    },
    (args) =>
      wrap(() => {
        if (!config.serverUrl || !config.deviceToken) {
          throw new Error("Server URL or device token missing for file transfer");
        }
        return filePushBatch(
          roots,
          {
            serverUrl: config.serverUrl,
            deviceToken: config.deviceToken,
            srcPath: args.srcPath,
            kind: args.kind,
            items: args.items,
          },
          pathOpts,
        );
      }),
  );
  for (const extra of extraTools) {
    server.registerTool(
      extra.name,
      {
        description: extra.description,
        inputSchema: extra.inputSchema,
      },
      (args) => wrap(() => extra.handler(args)),
    );
  }
  return server;
}

export interface PairOptions {
  serverUrl: string;
  code: string;
  deviceName?: string;
  workspaceRoots?: string[];
  restrictToWorkspaceRoots?: boolean;
  configPath?: string;
  /** Optional persistence hook so hosts can store the paired profile in their own encrypted store. */
  persist?: (config: DeviceConfig) => Promise<void>;
}

export async function pairDevice(options: PairOptions): Promise<DeviceConfig> {
  const configPath = options.configPath ?? defaultConfigPath();
  const config: DeviceConfig = {
    ...defaultConfig(),
    serverUrl: options.serverUrl,
    deviceName: validateDeviceName(options.deviceName ?? defaultConfig().deviceName),
    ...(options.workspaceRoots?.length ? { workspaceRoots: options.workspaceRoots } : {}),
    ...(options.restrictToWorkspaceRoots !== undefined
      ? { restrictToWorkspaceRoots: options.restrictToWorkspaceRoots }
      : {}),
  };
  const { socket, ack, fingerprint } = await openAndHandshake(options.serverUrl, handshakeFrame(config, options.code), null);
  socket.close(1000, "paired");
  if (!ack.deviceToken) throw new Error("Server did not issue a device token");
  config.deviceId = ack.deviceId;
  config.deviceToken = ack.deviceToken;
  config.serverFingerprint = fingerprint;
  if (options.persist) await options.persist(config);
  else await saveConfig(config, configPath);
  return config;
}

export interface DaemonConfigAdapter {
  load(): Promise<DeviceConfig>;
  save(config: DeviceConfig): Promise<void>;
}

export interface DaemonSecurityErrorInfo {
  code: string;
  message: string;
  serverUrl: string;
  presentedFingerprint?: string | null;
}

export interface DaemonClientOptions {
  configPath?: string;
  /** Optional host-provided per-server credential store (e.g. Electron safeStorage). */
  configAdapter?: DaemonConfigAdapter;
  /** Sanitized environment (preserving HOME) handed to local CLI / stdio MCP tools. */
  env?: Record<string, string>;
  /** Extra MCP tools registered on the daemon's MCP server (e.g. Co-Browser). */
  extraTools?: DaemonToolDefinition[];
  /** Optional shared LocalMcpManager (so the host can list/auth even while unpaired). */
  localMcp?: LocalMcpManager;
  log?: (message: string) => void;
  onStatus?: (status: "connecting" | "connected" | "disconnected", detail?: string) => void;
  /** Fired when the server explicitly revokes this device token (WS 4001). */
  onRevoked?: (info: { serverUrl: string; reason: string }) => void;
  /** Fired on a TOFU pin mismatch / bad server signature; connection is aborted, never retried. */
  onSecurityError?: (info: DaemonSecurityErrorInfo) => void;
}

const SECURITY_ERROR_CODES = new Set([
  "server_fingerprint_mismatch",
  "invalid_server_signature",
  "invalid_server_nonce",
  "invalid_server_fingerprint",
]);

function errorCode(err: unknown): string | null {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return null;
}

export class DaemonClient {
  private readonly configPath: string;
  private readonly configAdapter?: DaemonConfigAdapter;
  private readonly log: (message: string) => void;
  private readonly onStatus?: (status: "connecting" | "connected" | "disconnected", detail?: string) => void;
  private readonly onRevoked?: (info: { serverUrl: string; reason: string }) => void;
  private readonly onSecurityError?: (info: DaemonSecurityErrorInfo) => void;
  private readonly extraTools: DaemonToolDefinition[];
  private jobs = new JobManager();
  readonly localMcp: LocalMcpManager;
  private stopped = false;
  private server?: McpServer;
  private socket?: WebSocket;
  private sleepTimer?: NodeJS.Timeout;
  private wakeSleep?: () => void;
  private lastServerUrl = "";

  constructor(options: DaemonClientOptions = {}) {
    this.configPath = options.configPath ?? defaultConfigPath();
    this.configAdapter = options.configAdapter;
    this.log = options.log ?? ((msg) => console.error(`[ovo] ${msg}`));
    this.onStatus = options.onStatus;
    this.onRevoked = options.onRevoked;
    this.onSecurityError = options.onSecurityError;
    this.extraTools = options.extraTools ?? [];
    this.localMcp =
      options.localMcp ??
      new LocalMcpManager(
        options.env ? { env: options.env } : { configPath: () => this.configPath },
      );
  }

  private async loadDaemonConfig(): Promise<DeviceConfig> {
    if (this.configAdapter) return await this.configAdapter.load();
    return await loadConfig(this.configPath);
  }

  private async saveDaemonConfig(config: DeviceConfig): Promise<void> {
    if (this.configAdapter) {
      await this.configAdapter.save(config);
      return;
    }
    await saveConfig(config, this.configPath);
  }

  async start(): Promise<void> {
    this.stopped = false;
    let attempt = 0;
    while (!this.stopped) {
      let connected = false;
      try {
        await this.connectOnce(() => {
          connected = true;
          attempt = 0;
        });
      } catch (err) {
        const code = errorCode(err);
        const message = err instanceof Error ? err.message : String(err);
        if (code === "device_revoked") {
          this.stopped = true;
          this.onRevoked?.({ serverUrl: this.lastServerUrl, reason: message });
          this.onStatus?.("disconnected", `revoked: ${message}`);
          this.log(`device revoked by server: ${message}`);
          break;
        }
        if (code && SECURITY_ERROR_CODES.has(code)) {
          this.stopped = true;
          const presentedFingerprint =
            err && typeof err === "object" && "presentedFingerprint" in err
              ? (err as { presentedFingerprint?: unknown }).presentedFingerprint
              : undefined;
          this.onSecurityError?.({
            code,
            message,
            serverUrl: this.lastServerUrl,
            ...(typeof presentedFingerprint === "string" ? { presentedFingerprint } : {}),
          });
          this.onStatus?.("disconnected", `security_error: ${message}`);
          this.log(`security verification failed (${code}): ${message}`);
          break;
        }
        this.log(`connection failed: ${message}`);
      }
      if (this.stopped) break;
      const delay = connected ? 1_000 : Math.min(30_000, 1_000 * 2 ** attempt);
      attempt = connected ? 0 : Math.min(attempt + 1, 5);
      this.onStatus?.("disconnected");
      this.log(`reconnecting in ${delay}ms`);
      await this.sleep(delay);
    }
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.wakeSleep?.();
    this.jobs.killAll();
    void this.server?.close().catch(() => {});
    this.server = undefined;
    try {
      this.socket?.close(1000, "daemon stopping");
    } catch {
      // ignore
    }
    this.socket = undefined;
    void this.localMcp.close().catch(() => {});
    this.onStatus?.("disconnected");
  }

  private generation = 0;

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.wakeSleep = () => {
        if (this.sleepTimer) clearTimeout(this.sleepTimer);
        this.wakeSleep = undefined;
        resolve();
      };
      this.sleepTimer = setTimeout(() => {
        this.sleepTimer = undefined;
        resolve();
      }, ms);
    });
  }

  private async connectOnce(onConnected: () => void): Promise<void> {
    if (this.stopped) return;
    const gen = ++this.generation;
    const isStale = () => this.stopped || this.generation !== gen;
    const config = await this.loadDaemonConfig();
    if (isStale()) return;
    if (!config.serverUrl) throw new Error("Daemon is not paired; run `ovo pair` first");
    this.lastServerUrl = config.serverUrl;
    this.localMcp.setConfigPath(config.localMcpConfigPath);
    this.onStatus?.("connecting");

    const { socket, ack, fingerprint } = await openAndHandshake(
      config.serverUrl,
      handshakeFrame(config),
      config.serverFingerprint,
    );
    if (isStale()) {
      try {
        socket.close(1000, "daemon stopping");
      } catch {
        // ignore
      }
      return;
    }
    this.socket = socket;

    let changed = false;
    if (config.serverFingerprint !== fingerprint) {
      config.serverFingerprint = fingerprint;
      changed = true;
    }
    if (ack.deviceId && config.deviceId !== ack.deviceId) {
      config.deviceId = ack.deviceId;
      changed = true;
    }
    if (ack.deviceToken && config.deviceToken !== ack.deviceToken) {
      config.deviceToken = ack.deviceToken;
      changed = true;
    }
    if (changed) {
      if (isStale()) {
        if (this.socket === socket) this.socket = undefined;
        try {
          socket.close(1000, "daemon stopping");
        } catch {
          // ignore
        }
        return;
      }
      await this.saveDaemonConfig(config);
      if (isStale()) {
        if (this.socket === socket) this.socket = undefined;
        try {
          socket.close(1000, "daemon stopping");
        } catch {
          // ignore
        }
        return;
      }
    }

    const transport = new McpWebSocketTransport(socket as unknown as WebSocketLike, {
      onControlFrame: (frame) => {
        if (frame && typeof frame === "object" && "type" in frame && !("jsonrpc" in frame)) {
          if ((frame as { type?: unknown }).type === "ping" && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "pong" }));
          }
          return true;
        }
        return false;
      },
    });
    const mcp = buildMcpServer(config, this.jobs, this.localMcp, this.extraTools);
    this.server = mcp;
    let closed = false;
    let closeCode = 0;
    let closeReason = "";
    const closedPromise = new Promise<void>((resolve) => {
      const done = (code?: number, reason?: Buffer) => {
        if (closed) return;
        closed = true;
        if (typeof code === "number") closeCode = code;
        if (reason) closeReason = reason.toString();
        resolve();
      };
      socket.once("close", (code, reason) => done(code, reason));
      socket.once("error", () => done());
    });
    try {
      await mcp.connect(transport);
    } catch (err) {
      await mcp.close().catch(() => {});
      socket.terminate();
      if (this.server === mcp) this.server = undefined;
      if (this.socket === socket) this.socket = undefined;
      throw err;
    }
    if (isStale()) {
      await mcp.close().catch(() => {});
      try {
        socket.close(1000, "daemon stopping");
      } catch {
        // ignore
      }
      if (this.server === mcp) this.server = undefined;
      if (this.socket === socket) this.socket = undefined;
      return;
    }
    this.log(`connected to ${config.serverUrl} as ${config.deviceName} (${ack.deviceId})`);
    this.onStatus?.("connected");
    onConnected();
    await closedPromise;
    if (this.server === mcp) this.server = undefined;
    if (this.socket === socket) this.socket = undefined;
    await mcp.close().catch(() => {});
    if (
      closeCode === 4001 &&
      (closeReason.includes("device_revoked") || closeReason.includes("invalid_device_token"))
    ) {
      throw Object.assign(
        new Error(`Device was revoked (${closeReason || "4001"})`),
        { code: "device_revoked" },
      );
    }
  }
}
