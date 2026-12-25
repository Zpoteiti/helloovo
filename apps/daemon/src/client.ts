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
      try {
        const ack = ServerHandshakeAckSchema.parse(frame);
        const { fingerprint } = verifyServerHandshake(ack, pinnedFingerprint, handshake.nonce);
        settled = true;
        cleanup();
        resolve({ socket, ack, fingerprint });
      } catch (err) {
        fail(err);
      }
    };
    const onError = (err: Error) => fail(err);
    const onClose = (code: number, reason: Buffer) =>
      fail(new Error(`Connection closed during handshake (${code}${reason.length ? `: ${reason.toString()}` : ""})`));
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

export function buildMcpServer(config: DeviceConfig, jobs: JobManager, localMcp: LocalMcpManager): McpServer {
  const server = new McpServer({ name: "helloovo-daemon", version: "0.1.0" });
  const roots = config.workspaceRoots;
  const resolveCwd = (cwd?: string) => resolveSafePath(roots, cwd ?? ".");

  server.registerTool(
    "read_file",
    {
      description: "Read a text file (line-paged) or parse .xlsx/.xlsm/.pdf/.docx documents.",
      inputSchema: {
        path: z.string(),
        offset: z.number().int().optional(),
        limit: z.number().int().optional(),
        maxChars: z.number().int().optional(),
      },
    },
    (args) => wrap(() => fsTools.readFileTool(roots, args)),
  );
  server.registerTool(
    "write_file",
    {
      description: "Write a UTF-8 file inside the workspace roots.",
      inputSchema: { path: z.string(), content: z.string() },
    },
    (args) => wrap(() => fsTools.writeFileTool(roots, args)),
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
    (args) => wrap(() => fsTools.editFileTool(roots, args)),
  );
  server.registerTool(
    "list_dir",
    {
      description: "List directory entries inside the workspace roots.",
      inputSchema: { path: z.string().optional() },
    },
    (args) => wrap(() => fsTools.listDirTool(roots, args)),
  );
  server.registerTool(
    "glob",
    {
      description: "Find files by glob pattern relative to a workspace directory.",
      inputSchema: { pattern: z.string(), path: z.string().optional(), limit: z.number().int().optional() },
    },
    (args) => wrap(() => fsTools.globTool(roots, args)),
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
    (args) => wrap(() => fsTools.grepTool(roots, args)),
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
  return server;
}

export interface PairOptions {
  serverUrl: string;
  code: string;
  deviceName?: string;
  workspaceRoots?: string[];
  configPath?: string;
}

export async function pairDevice(options: PairOptions): Promise<DeviceConfig> {
  const configPath = options.configPath ?? defaultConfigPath();
  const config: DeviceConfig = {
    ...defaultConfig(),
    serverUrl: options.serverUrl,
    deviceName: validateDeviceName(options.deviceName ?? defaultConfig().deviceName),
    ...(options.workspaceRoots?.length ? { workspaceRoots: options.workspaceRoots } : {}),
  };
  const { socket, ack, fingerprint } = await openAndHandshake(options.serverUrl, handshakeFrame(config, options.code), null);
  socket.close(1000, "paired");
  if (!ack.deviceToken) throw new Error("Server did not issue a device token");
  config.deviceId = ack.deviceId;
  config.deviceToken = ack.deviceToken;
  config.serverFingerprint = fingerprint;
  await saveConfig(config, configPath);
  return config;
}

export interface DaemonClientOptions {
  configPath?: string;
  log?: (message: string) => void;
  onStatus?: (status: "connecting" | "connected" | "disconnected") => void;
}

export class DaemonClient {
  private readonly configPath: string;
  private readonly log: (message: string) => void;
  private readonly onStatus?: (status: "connecting" | "connected" | "disconnected") => void;
  private jobs = new JobManager();
  private localMcp = new LocalMcpManager();
  private stopped = false;
  private server?: McpServer;
  private socket?: WebSocket;
  private sleepTimer?: NodeJS.Timeout;
  private wakeSleep?: () => void;

  constructor(options: DaemonClientOptions = {}) {
    this.configPath = options.configPath ?? defaultConfigPath();
    this.log = options.log ?? ((msg) => console.error(`[ovo] ${msg}`));
    this.onStatus = options.onStatus;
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
        this.log(`connection failed: ${err instanceof Error ? err.message : String(err)}`);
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
    const config = await loadConfig(this.configPath);
    if (!config.serverUrl) throw new Error("Daemon is not paired; run `ovo pair` first");
    this.localMcp.setConfigPath(config.localMcpConfigPath);
    this.onStatus?.("connecting");

    const { socket, ack, fingerprint } = await openAndHandshake(
      config.serverUrl,
      handshakeFrame(config),
      config.serverFingerprint,
    );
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
    if (changed) await saveConfig(config, this.configPath);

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
    const mcp = buildMcpServer(config, this.jobs, this.localMcp);
    this.server = mcp;
    let closed = false;
    const closedPromise = new Promise<void>((resolve) => {
      const done = () => {
        if (closed) return;
        closed = true;
        resolve();
      };
      socket.once("close", done);
      socket.once("error", done);
    });
    try {
      await mcp.connect(transport);
    } catch (err) {
      await mcp.close().catch(() => {});
      socket.terminate();
      throw err;
    }
    this.log(`connected to ${config.serverUrl} as ${config.deviceName} (${ack.deviceId})`);
    this.onStatus?.("connected");
    onConnected();
    await closedPromise;
    this.server = undefined;
    this.socket = undefined;
    await mcp.close().catch(() => {});
  }
}
