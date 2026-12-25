import { readFile } from "node:fs/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { stripOvoTargetDevice } from "@helloovo/shared";
import { z } from "zod";
import { defaultLocalMcpConfigPath } from "./config.js";
import { buildSanitizedEnv } from "./security.js";

export type LocalMcpTransport = "http" | "sse" | "stdio";

export interface LocalMcpServerConfig {
  name: string;
  transport: LocalMcpTransport;
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

const EntrySchema = z.object({
  name: z.string().optional(),
  transport: z.enum(["http", "sse", "stdio"]).optional(),
  type: z.enum(["http", "sse", "stdio"]).optional(),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).optional(),
  cwd: z.string().optional(),
});

function normalizeEntry(name: string, raw: unknown, errors: string[]): LocalMcpServerConfig | null {
  const parsed = EntrySchema.safeParse(raw);
  if (!parsed.success) {
    errors.push(`Server "${name}": ${parsed.error.message}`);
    return null;
  }
  const e = parsed.data;
  const transport: LocalMcpTransport =
    e.transport ?? e.type ?? (e.url ? "http" : e.command ? "stdio" : "http");
  if (transport === "stdio") {
    if (!e.command) {
      errors.push(`Server "${name}": stdio server requires "command"`);
      return null;
    }
    return {
      name,
      transport,
      command: e.command,
      args: e.args,
      ...(e.env ? { env: e.env } : {}),
      ...(e.cwd ? { cwd: e.cwd } : {}),
    };
  }
  if (!e.url) {
    errors.push(`Server "${name}": ${transport} server requires "url"`);
    return null;
  }
  return {
    name,
    transport,
    url: e.url,
    args: e.args,
    ...(e.headers ? { headers: e.headers } : {}),
  };
}

export interface LocalMcpConfigResult {
  servers: LocalMcpServerConfig[];
  errors: string[];
}

/** Load `~/.helloovo/mcp.json`; missing file or invalid entries degrade gracefully. */
export async function loadLocalMcpConfig(configPath = defaultLocalMcpConfigPath()): Promise<LocalMcpConfigResult> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return { servers: [], errors: [] };
    return { servers: [], errors: [`Cannot read ${configPath}: ${(err as Error).message}`] };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (err) {
    return { servers: [], errors: [`Invalid JSON in ${configPath}: ${(err as Error).message}`] };
  }
  const errors: string[] = [];
  const servers: LocalMcpServerConfig[] = [];
  if (Array.isArray(json)) {
    json.forEach((item, i) => {
      const name = typeof (item as { name?: unknown })?.name === "string" ? (item as { name: string }).name : `server-${i}`;
      const server = normalizeEntry(name, item, errors);
      if (server) servers.push(server);
    });
  } else if (json && typeof json === "object") {
    const record = json as Record<string, unknown>;
    const container = (record.mcpServers ?? record.servers ?? record) as unknown;
    if (container && typeof container === "object" && !Array.isArray(container)) {
      for (const [name, value] of Object.entries(container as Record<string, unknown>)) {
        if (name === "mcpServers" || name === "servers") continue;
        const server = normalizeEntry(name, value, errors);
        if (server) servers.push(server);
      }
    } else {
      errors.push("Expected an object/map of MCP servers");
    }
  } else {
    errors.push("Expected a JSON object or array of MCP servers");
  }
  return { servers, errors };
}

interface ConnectedServer {
  client: Client;
  transport: Transport;
}

export class LocalMcpManager {
  private clients = new Map<string, ConnectedServer>();
  private configPath: string;

  constructor(configPath: string | (() => string) = defaultLocalMcpConfigPath()) {
    this.configPath = typeof configPath === "string" ? configPath : configPath();
  }

  setConfigPath(p: string): void {
    this.configPath = p;
  }

  private async connect(server: LocalMcpServerConfig): Promise<Client> {
    const existing = this.clients.get(server.name);
    if (existing) return existing.client;
    let transport: Transport;
    if (server.transport === "stdio") {
      transport = new StdioClientTransport({
        command: server.command!,
        args: server.args,
        env: { ...buildSanitizedEnv(), ...server.env },
        ...(server.cwd ? { cwd: server.cwd } : {}),
      });
    } else if (server.transport === "sse") {
      transport = new SSEClientTransport(new URL(server.url!), {
        ...(server.headers ? { requestInit: { headers: server.headers } } : {}),
      });
    } else {
      transport = new StreamableHTTPClientTransport(new URL(server.url!), {
        ...(server.headers ? { requestInit: { headers: server.headers } } : {}),
      });
    }
    const client = new Client({ name: "helloovo-daemon", version: "0.1.0" });
    try {
      await client.connect(transport);
    } catch (err) {
      await transport.close().catch(() => {});
      throw err;
    }
    this.clients.set(server.name, { client, transport });
    return client;
  }

  async list() {
    const { servers, errors } = await loadLocalMcpConfig(this.configPath);
    const results = [];
    for (const server of servers) {
      try {
        const client = await this.connect(server);
        const listed = await client.listTools();
        results.push({ name: server.name, transport: server.transport, tools: listed.tools });
      } catch (err) {
        results.push({
          name: server.name,
          transport: server.transport,
          tools: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return { servers: results, errors };
  }

  async call(serverName: string, toolName: string, args: Record<string, unknown> = {}) {
    const { servers, errors } = await loadLocalMcpConfig(this.configPath);
    const server = servers.find((s) => s.name === serverName);
    if (!server) {
      throw new Error(`Unknown local MCP server "${serverName}"${errors.length ? ` (${errors.join("; ")})` : ""}`);
    }
    const client = await this.connect(server);
    return await client.callTool({
      name: toolName,
      arguments: stripOvoTargetDevice(args),
    });
  }

  async close(): Promise<void> {
    for (const { client, transport } of this.clients.values()) {
      await transport.close().catch(() => {});
      await client.close().catch(() => {});
    }
    this.clients.clear();
  }
}
