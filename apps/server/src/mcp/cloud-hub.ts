import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { assertSafeOutboundUrl, safeFetch } from "../lib/safe-fetch.js";

export interface CloudMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface CachedClient {
  key: string;
  tokenFingerprint: string;
  client: Client;
  transport: StreamableHTTPClientTransport | SSEClientTransport;
  tools: CloudMcpTool[];
  connectedAt: number;
}

export interface CloudMcpConnectionParams {
  userId: string;
  serverId: string;
  url: string;
  transport: "http" | "sse";
  bearerToken?: string;
  headers?: Record<string, string>;
}

const MAX_CLIENTS = 64;

function tokenFingerprint(token?: string): string {
  return token ? createHash("sha256").update(token).digest("hex").slice(0, 16) : "";
}

function cacheKey(params: CloudMcpConnectionParams): string {
  // Per-user key isolates OAuth/bearer tokens between users even for shared servers.
  return `${params.userId}:${params.serverId}:${params.transport}:${params.url}`;
}

async function createClient(params: CloudMcpConnectionParams): Promise<CachedClient> {
  const safeUrl = assertSafeOutboundUrl(params.url);
  const headers: Record<string, string> = { ...(params.headers ?? {}) };
  if (params.bearerToken) headers.authorization = `Bearer ${params.bearerToken}`;
  const fetchFn = ((input: string | URL, init?: { [key: string]: unknown }) =>
    safeFetch(input, {
      ...(init as object),
      timeoutMs: 20_000,
    })) as never;

  const transport =
    params.transport === "sse"
      ? new SSEClientTransport(safeUrl, {
          fetch: fetchFn,
          requestInit: { headers },
        })
      : new StreamableHTTPClientTransport(safeUrl, {
          fetch: fetchFn,
          requestInit: { headers },
        });
  const client = new Client({ name: "helloovo-cloud-hub", version: "1.0.0" });
  await client.connect(transport);
  const list = await client.listTools();
  const tools: CloudMcpTool[] = (list.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  return {
    key: cacheKey(params),
    tokenFingerprint: tokenFingerprint(params.bearerToken),
    client,
    transport,
    tools,
    connectedAt: Date.now(),
  };
}

export class CloudMcpHub {
  private readonly clients = new Map<string, CachedClient>();

  async connect(params: CloudMcpConnectionParams): Promise<CloudMcpTool[]> {
    const key = cacheKey(params);
    const fp = tokenFingerprint(params.bearerToken);
    const existing = this.clients.get(key);
    if (existing && existing.tokenFingerprint === fp) return existing.tools;
    if (existing) {
      this.clients.delete(key);
      await existing.client.close().catch(() => undefined);
      await existing.transport.close().catch(() => undefined);
    }
    const cached = await createClient(params);
    if (this.clients.size >= MAX_CLIENTS) {
      const oldest = [...this.clients.entries()].sort(
        (a, b) => a[1].connectedAt - b[1].connectedAt,
      )[0];
      if (oldest) {
        this.clients.delete(oldest[0]);
        await oldest[1].client.close().catch(() => undefined);
        await oldest[1].transport.close().catch(() => undefined);
      }
    }
    this.clients.set(key, cached);
    return cached.tools;
  }

  private async getOrConnect(params: CloudMcpConnectionParams): Promise<CachedClient> {
    const key = cacheKey(params);
    const fp = tokenFingerprint(params.bearerToken);
    const existing = this.clients.get(key);
    if (existing && existing.tokenFingerprint === fp) return existing;
    if (existing) {
      this.clients.delete(key);
      await existing.client.close().catch(() => undefined);
      await existing.transport.close().catch(() => undefined);
    }
    const cached = await createClient(params);
    this.clients.set(key, cached);
    return cached;
  }

  async listTools(params: CloudMcpConnectionParams): Promise<CloudMcpTool[]> {
    const entry = await this.getOrConnect(params);
    return entry.tools;
  }

  /** Return the cached tool count for a server without initiating a connection. */
  cachedToolCount(
    params: Pick<CloudMcpConnectionParams, "userId" | "serverId" | "url" | "transport">,
  ): number | null {
    const entry = this.clients.get(cacheKey(params as CloudMcpConnectionParams));
    return entry ? entry.tools.length : null;
  }

  async callTool(
    params: CloudMcpConnectionParams,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const entry = await this.getOrConnect(params);
    return entry.client.callTool({ name: toolName, arguments: args });
  }

  async invalidateUserServer(userId: string, serverId: string): Promise<void> {
    const prefix = `${userId}:${serverId}:`;
    for (const [key, entry] of this.clients.entries()) {
      if (!key.startsWith(prefix)) continue;
      this.clients.delete(key);
      await entry.client.close().catch(() => undefined);
      await entry.transport.close().catch(() => undefined);
    }
  }

  async invalidateServer(serverId: string): Promise<void> {
    for (const [key, entry] of this.clients.entries()) {
      if (!key.includes(`:${serverId}:`)) continue;
      this.clients.delete(key);
      await entry.client.close().catch(() => undefined);
      await entry.transport.close().catch(() => undefined);
    }
  }

  async invalidateUser(userId: string): Promise<void> {
    for (const [key, entry] of this.clients.entries()) {
      if (!key.startsWith(`${userId}:`)) continue;
      this.clients.delete(key);
      await entry.client.close().catch(() => undefined);
      await entry.transport.close().catch(() => undefined);
    }
  }

  async closeAll(): Promise<void> {
    for (const entry of this.clients.values()) {
      await entry.client.close().catch(() => undefined);
      await entry.transport.close().catch(() => undefined);
    }
    this.clients.clear();
  }

  size(): number {
    return this.clients.size;
  }
}

export const cloudMcpHub = new CloudMcpHub();
