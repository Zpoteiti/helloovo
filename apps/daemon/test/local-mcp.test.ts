import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  EncryptedFileOAuthSecretStore,
  FileOAuthSecretStore,
  LocalMcpManager,
  LoopbackCallbackServer,
  loadLocalMcpConfig,
  type PersistedOAuthEntry,
} from "../src/local-mcp.js";

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  const parsed: unknown = JSON.parse(raw);
  return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(payload));
}

interface FakeMcpServer {
  base: string;
  close: () => Promise<void>;
  lastToolArguments: () => Record<string, unknown> | null;
  authorizeUrls: () => string[];
}

async function startFakeMcpServer(options: {
  oauth?: boolean;
  toolName?: string;
} = {}): Promise<FakeMcpServer> {
  const oauth = options.oauth === true;
  const toolName = options.toolName ?? "remote_echo";
  let lastArgs: Record<string, unknown> | null = null;
  const authorizeUrls: string[] = [];

  const mcp = new McpServer({ name: "remote-oauth-test", version: "0.1.0" });
  mcp.registerTool(
    toolName,
    {
      description: "Echo text from the remote MCP server with a nested schema.",
      inputSchema: {
        text: z.string(),
        options: z
          .object({
            limit: z.number().int().optional(),
            tags: z.array(z.string()).optional(),
          })
          .optional(),
      },
    },
    async (args) => {
      lastArgs = args as Record<string, unknown>;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({ echo: args.text, received: args, remote: true }),
          },
        ],
      };
    },
  );
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
  });
  await mcp.connect(transport);

  let base = "";
  const httpServer = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", base || "http://127.0.0.1");
      if (oauth && url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
        sendJson(res, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
        return;
      }
      if (oauth && url.pathname === "/.well-known/oauth-authorization-server") {
        sendJson(res, 200, {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
        });
        return;
      }
      if (oauth && url.pathname === "/authorize") {
        authorizeUrls.push(url.toString());
        res.statusCode = 200;
        res.end("authorize");
        return;
      }
      if (oauth && url.pathname === "/register" && req.method === "POST") {
        const body = await readJson(req);
        sendJson(res, 201, {
          ...body,
          client_id: "daemon-test-client",
          client_id_issued_at: Math.floor(Date.now() / 1000),
        });
        return;
      }
      if (oauth && url.pathname === "/token" && req.method === "POST") {
        const params = new URLSearchParams(await readBody(req));
        const grant = params.get("grant_type");
        if (
          grant === "authorization_code" &&
          params.get("code") === "test-auth-code" &&
          Boolean(params.get("code_verifier"))
        ) {
          sendJson(res, 200, {
            access_token: "valid-access-token",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "valid-refresh-token",
          });
          return;
        }
        if (grant === "refresh_token") {
          sendJson(res, 200, {
            access_token: "valid-access-token",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "valid-refresh-token",
          });
          return;
        }
        sendJson(res, 400, { error: "invalid_grant" });
        return;
      }
      if (url.pathname === "/mcp") {
        if (oauth) {
          const authorization = req.headers.authorization ?? "";
          if (authorization !== "Bearer valid-access-token") {
            res.statusCode = 401;
            res.setHeader(
              "WWW-Authenticate",
              `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`,
            );
            res.end();
            return;
          }
        }
        if (req.method === "POST") {
          const parsed = await readJson(req);
          await transport.handleRequest(req, res, parsed);
          return;
        }
        await transport.handleRequest(req, res);
        return;
      }
      res.statusCode = 404;
      res.end();
    })().catch((error: unknown) => {
      if (!res.headersSent) res.statusCode = 500;
      res.end(error instanceof Error ? error.message : "server error");
    });
  });
  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  const address = httpServer.address();
  if (!address || typeof address === "string") throw new Error("fake server failed to bind");
  base = `http://127.0.0.1:${address.port}`;
  return {
    base,
    close: async () => {
      await transport.close().catch(() => undefined);
      await mcp.close().catch(() => undefined);
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections?.();
      });
    },
    lastToolArguments: () => lastArgs,
    authorizeUrls: () => [...authorizeUrls],
  };
}

describe("local mcp config parsing", () => {
  let dir: string;
  let configPath: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ovo-mcp-cfg-"));
    configPath = path.join(dir, "mcp.json");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("parses StreamableHTTP OAuth entries and rejects oauth on stdio", async () => {
    await writeFile(
      configPath,
      JSON.stringify({
        mcpServers: {
          docs: { url: "https://mcp.example.com/mcp", transport: "http", oauth: true },
          local: { command: "node", args: ["server.js"], oauth: true },
          disabled: { url: "https://mcp.example.com/off", disabled: true },
        },
      }),
      "utf8",
    );
    const loaded = await loadLocalMcpConfig(configPath);
    expect(loaded.servers).toEqual([
      {
        name: "docs",
        transport: "http",
        url: "https://mcp.example.com/mcp",
        args: [],
        oauth: true,
      },
      {
        name: "disabled",
        transport: "http",
        url: "https://mcp.example.com/off",
        args: [],
        disabled: true,
      },
    ]);
    expect(loaded.errors.join("\n")).toMatch(/oauth.*http\/sse/i);
  });

  it("does not hardcode any default remote server", async () => {
    const loaded = await loadLocalMcpConfig(path.join(dir, "missing.json"));
    expect(loaded).toEqual({ servers: [], errors: [] });
  });
});

describe("loopback OAuth callback server and encrypted token store", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "ovo-oauth-store-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("binds 127.0.0.1 ephemeral port and validates state", async () => {
    const server = new LoopbackCallbackServer();
    await server.start();
    try {
      expect(server.redirectUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
      const waiting = server.waitForCallback("expected-state");
      const response = await fetch(
        `${server.redirectUrl}?code=auth-code-123&state=expected-state`,
      );
      expect(response.status).toBe(200);
      await expect(waiting).resolves.toEqual({ code: "auth-code-123", state: "expected-state" });
      await expect(fetch(server.redirectUrl)).rejects.toThrow();
    } finally {
      await server.close();
    }
  });

  it("rejects a mismatched state with HTTP 400", async () => {
    const server = new LoopbackCallbackServer();
    await server.start();
    try {
      const waiting = server.waitForCallback("expected-state");
      const response = await fetch(`${server.redirectUrl}?code=c&state=wrong-state`);
      expect(response.status).toBe(400);
      await expect(waiting).rejects.toThrow(/state mismatch/i);
    } finally {
      await server.close();
    }
  });

  it("encrypts tokens at rest with mode 0600 and no plaintext secrets", async () => {
    const tokensPath = path.join(dir, "nested", "mcp-oauth-tokens.json");
    const store = new EncryptedFileOAuthSecretStore(tokensPath);
    expect(await store.load()).toEqual({});
    const data: Record<string, PersistedOAuthEntry> = {
      remote: {
        tokens: {
          access_token: "access-secret-token",
          token_type: "Bearer",
          refresh_token: "refresh-secret-token",
        },
        clientInformation: { client_id: "client-1", client_secret: "client-secret" },
        codeVerifier: "pkce-secret",
      },
    };
    await store.save(data);
    expect((await stat(tokensPath)).mode & 0o777).toBe(0o600);
    expect((await stat(store.keyPath)).mode & 0o777).toBe(0o600);
    const raw = await readFile(tokensPath, "utf8");
    for (const secret of [
      "access-secret-token",
      "refresh-secret-token",
      "client-secret",
      "pkce-secret",
    ]) {
      expect(raw).not.toContain(secret);
    }
    expect(await store.load()).toEqual(data);

    await writeFile(tokensPath, JSON.stringify({ version: 1, ciphertext: "garbage" }), "utf8");
    expect(await store.load()).toEqual({});
  });

  it("FileOAuthSecretStore also writes mode 0600", async () => {
    const tokensPath = path.join(dir, "plain.json");
    const store = new FileOAuthSecretStore(tokensPath);
    await store.save({ alpha: { codeVerifier: "v" } });
    expect((await stat(tokensPath)).mode & 0o777).toBe(0o600);
    expect(await store.load()).toEqual({ alpha: { codeVerifier: "v" } });
  });
});

describe("LocalMcpManager discovery and OAuth 2.1 flow", () => {
  let root: string;
  let configPath: string;
  let tokensPath: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "ovo-local-mcp-"));
    configPath = path.join(root, "mcp.json");
    tokensPath = path.join(root, "mcp-oauth-tokens.json");
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("preserves full JSON Schemas and strips ovo_target_device before calling", async () => {
    const fake = await startFakeMcpServer();
    const manager = new LocalMcpManager({
      configPath,
      oauthTokensPath: tokensPath,
    });
    try {
      await writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            remote: { url: `${fake.base}/mcp`, transport: "http" },
          },
        }),
        "utf8",
      );

      const listed = await manager.list();
      expect(listed.errors).toEqual([]);
      const server = listed.servers[0]!;
      expect(server.status).toBe("connected");
      expect(server.tools).toHaveLength(1);
      const tool = server.tools[0]!;
      expect(tool.name).toBe("remote_echo");
      expect(tool.description).toContain("nested schema");
      expect(tool.inputSchema).toMatchObject({
        type: "object",
        properties: {
          text: { type: "string" },
          options: {
            type: "object",
            properties: {
              limit: { type: "integer" },
              tags: { type: "array", items: { type: "string" } },
            },
          },
        },
        required: ["text"],
      });

      const result = await manager.call("remote", "remote_echo", {
        text: "hello",
        options: { limit: 2, tags: ["a", "b"] },
        ovo_target_device: "laptop-1",
      });
      expect(result).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining('"echo":"hello"') }],
      });
      expect(fake.lastToolArguments()).toEqual({
        text: "hello",
        options: { limit: 2, tags: ["a", "b"] },
      });
      expect(fake.lastToolArguments()).not.toHaveProperty("ovo_target_device");
    } finally {
      await manager.close();
      await fake.close();
    }
  });

  it("runs loopback PKCE OAuth 2.1 end-to-end and persists encrypted tokens", async () => {
    const fake = await startFakeMcpServer({ oauth: true });
    const manager = new LocalMcpManager({
      configPath,
      oauthTokensPath: tokensPath,
      authTimeoutMs: 10_000,
    });
    try {
      await writeFile(
        configPath,
        JSON.stringify({
          mcpServers: {
            remote: { url: `${fake.base}/mcp`, transport: "http", oauth: true },
          },
        }),
        "utf8",
      );

      const before = await manager.list();
      const beforeServer = before.servers[0]!;
      expect(beforeServer.status).toBe("auth_required");
      expect(beforeServer.tools).toEqual([]);
      expect(beforeServer.authUrl).toContain("state=");
      expect(beforeServer.authUrl).toContain("code_challenge=");
      expect(beforeServer.authUrl).toContain("code_challenge_method=S256");

      const outcome = await manager.authorizeServer("remote", {
        timeoutMs: 10_000,
        openExternalUrl: async (url) => {
          const authUrl = new URL(url);
          const state = authUrl.searchParams.get("state") ?? "";
          const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
          expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
          expect(authUrl.searchParams.get("code_challenge")).toBeTruthy();
          await fetch(`${redirectUri}?code=test-auth-code&state=${encodeURIComponent(state)}`);
        },
      });
      expect(outcome).toMatchObject({ ok: true, status: "connected", tools: ["remote_echo"] });
      expect(outcome.authUrl).toContain("/authorize?");

      const after = await manager.list();
      const afterServer = after.servers[0]!;
      expect(afterServer.status).toBe("connected");
      expect(afterServer.tools[0]!.inputSchema).toMatchObject({
        type: "object",
        required: ["text"],
      });

      const rawTokens = await readFile(tokensPath, "utf8");
      expect(rawTokens).not.toContain("valid-access-token");
      expect(rawTokens).not.toContain("valid-refresh-token");
      const store = new EncryptedFileOAuthSecretStore(tokensPath);
      const persisted = await store.load();
      expect(persisted.remote?.tokens?.access_token).toBe("valid-access-token");
      expect(persisted.remote?.clientInformation?.client_id).toBe("daemon-test-client");
      expect(JSON.stringify(after)).not.toContain("valid-access-token");

      const callResult = await manager.call("remote", "remote_echo", {
        text: "after-auth",
        ovo_target_device: "laptop-1",
      });
      expect(callResult).toMatchObject({
        content: [{ type: "text", text: expect.stringContaining('"echo":"after-auth"') }],
      });
      expect(fake.lastToolArguments()).toEqual({ text: "after-auth" });
    } finally {
      await manager.close();
      await fake.close();
    }
  });
});
