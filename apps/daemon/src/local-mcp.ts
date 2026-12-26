import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { stripOvoTargetDevice } from "@helloovo/shared";
import { z } from "zod";
import { defaultLocalMcpConfigPath, defaultOAuthTokensPath } from "./config.js";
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
  /** Remote StreamableHTTP / SSE servers may opt into loopback OAuth 2.1. */
  oauth?: boolean;
  disabled?: boolean;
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
  oauth: z.boolean().optional(),
  disabled: z.boolean().optional(),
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
    if (e.oauth === true) {
      errors.push(
        `Server "${name}": "oauth" is only supported for remote http/sse servers`,
      );
      return null;
    }
    return {
      name,
      transport,
      command: e.command,
      args: e.args,
      ...(e.env ? { env: e.env } : {}),
      ...(e.cwd ? { cwd: e.cwd } : {}),
      ...(e.disabled ? { disabled: true } : {}),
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
    ...(e.oauth ? { oauth: true } : {}),
    ...(e.disabled ? { disabled: true } : {}),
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

// ---------------------------------------------------------------------------
// Loopback OAuth 2.1 (RFC 8252) for local StreamableHTTP / SSE MCP servers.
// Built on the official SDK OAuthClientProvider — no hand-rolled OAuth protocol.
// ---------------------------------------------------------------------------

/** Stored per-server OAuth state (never projected into public server info). */
export interface PersistedOAuthEntry {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  updatedAt?: string;
}

export interface OAuthSecretStore {
  load(): Promise<Record<string, PersistedOAuthEntry>>;
  save(data: Record<string, PersistedOAuthEntry>): Promise<void>;
}

/** Sentinel thrown when an interactive browser redirect is required. */
export class AuthRequiredError extends Error {
  readonly authUrl?: string;
  constructor(message = "MCP server requires OAuth authorization", authUrl?: string) {
    super(message);
    this.name = "AuthRequiredError";
    this.authUrl = authUrl;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function writeSecretFileAtomic(filePath: string, payload: string): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tempPath, 0o600);
    await rename(tempPath, filePath);
    await chmod(filePath, 0o600);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Plain JSON token store (mode 0600) — kept for tests and explicit fallbacks. */
export class FileOAuthSecretStore implements OAuthSecretStore {
  readonly filePath: string;

  constructor(filePath = defaultOAuthTokensPath()) {
    this.filePath = filePath;
  }

  async load(): Promise<Record<string, PersistedOAuthEntry>> {
    let text: string;
    try {
      text = await readFile(this.filePath, "utf8");
    } catch {
      return {};
    }
    if (text.trim().length === 0) return {};
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isPlainObject(parsed)) return {};
      return parsed as Record<string, PersistedOAuthEntry>;
    } catch {
      return {};
    }
  }

  async save(data: Record<string, PersistedOAuthEntry>): Promise<void> {
    await writeSecretFileAtomic(this.filePath, `${JSON.stringify(data, null, 2)}\n`);
  }
}

const TOKEN_CIPHER_ALGO = "aes-256-gcm";
const TOKEN_IV_BYTES = 12;
const TOKEN_TAG_BYTES = 16;

/**
 * Encrypted token store: AES-256-GCM with a locally generated 32-byte key.
 * Both the key file and the encrypted envelope are written atomically with
 * mode 0600. Tokens are never stored in plaintext on disk or logged.
 */
export class EncryptedFileOAuthSecretStore implements OAuthSecretStore {
  readonly filePath: string;
  readonly keyPath: string;

  constructor(filePath = defaultOAuthTokensPath(), keyPath?: string) {
    this.filePath = filePath;
    this.keyPath = keyPath ?? `${filePath}.key`;
  }

  private async loadOrCreateKey(): Promise<Buffer> {
    try {
      const existing = await readFile(this.keyPath);
      if (existing.length === 32) return existing;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        // Corrupt/unreadable key store: regenerate below; old tokens become unreadable.
      }
    }
    await mkdir(path.dirname(this.keyPath), { recursive: true, mode: 0o700 });
    const key = randomBytes(32);
    const tempPath = `${this.keyPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tempPath, key, { mode: 0o600 });
      await chmod(tempPath, 0o600);
      await rename(tempPath, this.keyPath);
      await chmod(this.keyPath, 0o600);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      throw error;
    }
    return key;
  }

  async load(): Promise<Record<string, PersistedOAuthEntry>> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch {
      return {};
    }
    if (raw.trim().length === 0) return {};
    try {
      const envelope = JSON.parse(raw) as unknown;
      if (!isPlainObject(envelope) || typeof envelope.ciphertext !== "string") return {};
      const key = await this.loadOrCreateKey();
      const iv = Buffer.from(String(envelope.iv ?? ""), "base64");
      const tag = Buffer.from(String(envelope.tag ?? ""), "base64");
      if (iv.length !== TOKEN_IV_BYTES || tag.length !== TOKEN_TAG_BYTES) return {};
      const decipher = createDecipheriv(TOKEN_CIPHER_ALGO, key, iv, {
        authTagLength: TOKEN_TAG_BYTES,
      });
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([
        decipher.update(Buffer.from(envelope.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
      const parsed: unknown = JSON.parse(plain);
      if (!isPlainObject(parsed)) return {};
      return parsed as Record<string, PersistedOAuthEntry>;
    } catch {
      return {};
    }
  }

  async save(data: Record<string, PersistedOAuthEntry>): Promise<void> {
    const key = await this.loadOrCreateKey();
    const iv = randomBytes(TOKEN_IV_BYTES);
    const cipher = createCipheriv(TOKEN_CIPHER_ALGO, key, iv, {
      authTagLength: TOKEN_TAG_BYTES,
    });
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(data), "utf8"),
      cipher.final(),
    ]);
    const envelope = {
      version: 1,
      alg: TOKEN_CIPHER_ALGO,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
    await writeSecretFileAtomic(this.filePath, `${JSON.stringify(envelope, null, 2)}\n`);
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderCallbackPage(title: string, message: string, ok: boolean): string {
  const accent = ok ? "#14b8a6" : "#f97316";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  html, body { height: 100%; margin: 0; }
  body {
    background: #0e1113;
    color: #e6edf3;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  main {
    max-width: 520px;
    padding: 32px 36px;
    border: 1px solid #232a2f;
    border-radius: 14px;
    background: #14191c;
    box-shadow: 0 20px 60px rgba(0, 0, 0, 0.45);
  }
  h1 { margin: 0 0 12px; font-size: 20px; color: ${accent}; }
  p { margin: 0; line-height: 1.55; color: #b6c2cc; white-space: pre-wrap; word-break: break-word; }
</style>
</head>
<body>
<main>
<h1>${escapeHtml(title)}</h1>
<p>${escapeHtml(message)}</p>
</main>
</body>
</html>`;
}

interface CallbackResult {
  code: string;
  state?: string;
}

interface Waiter {
  expectedState?: string;
  resolve: (result: CallbackResult) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  settled: boolean;
}

/**
 * RFC 8252 ephemeral loopback redirect listener. Binds strictly to
 * 127.0.0.1 port 0 and closes as soon as the callback resolves / times out.
 */
export class LoopbackCallbackServer {
  private readonly server: Server;
  private readonly listenPromise: Promise<void>;
  private port: number | null = null;
  private waiter: Waiter | null = null;
  private earlyResult: { result?: CallbackResult; error?: Error } | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor() {
    this.server = createServer((req, res) => {
      this.handleRequest(req, res);
    });
    this.listenPromise = new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      this.server.once("error", onError);
      this.server.listen(0, "127.0.0.1", () => {
        this.server.removeListener("error", onError);
        const address = this.server.address();
        if (address && typeof address === "object") {
          this.port = address.port;
        }
        resolve();
      });
    });
    this.listenPromise.catch(() => undefined);
  }

  async start(): Promise<void> {
    await this.listenPromise;
  }

  get redirectUrl(): string {
    if (this.port === null) {
      throw new Error("Loopback callback server is not listening yet; call start() first");
    }
    return `http://127.0.0.1:${this.port}/callback`;
  }

  waitForCallback(
    expectedState?: string,
    timeoutMs = 180_000,
  ): Promise<{ code: string; state?: string }> {
    const promise = this.runWaitForCallback(expectedState, timeoutMs);
    promise.catch(() => undefined);
    return promise;
  }

  private async runWaitForCallback(
    expectedState: string | undefined,
    timeoutMs: number,
  ): Promise<{ code: string; state?: string }> {
    await this.start();
    if (this.closed) throw new Error("Loopback callback server is closed");
    if (this.earlyResult) {
      const early = this.earlyResult;
      this.earlyResult = null;
      if (early.error) throw early.error;
      if (!early.result) throw new Error("OAuth callback failed");
      if (expectedState !== undefined && early.result.state !== expectedState) {
        throw new Error("OAuth state mismatch");
      }
      return { code: early.result.code, state: early.result.state };
    }
    if (this.waiter) throw new Error("Another OAuth callback is already pending");
    try {
      return await new Promise<CallbackResult>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (!this.waiter || this.waiter.settled) return;
          this.settleWaiter(undefined, new Error(`OAuth callback timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
        this.waiter = { expectedState, resolve, reject, timer, settled: false };
      });
    } finally {
      await this.close();
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    if (this.waiter && !this.waiter.settled) {
      this.settleWaiter(undefined, new Error("Loopback callback server closed"));
    }
    this.closePromise = (async () => {
      try {
        await this.listenPromise;
      } catch {
        return;
      }
      if (!this.server.listening) return;
      await new Promise<void>((resolve) => {
        this.server.close(() => resolve());
        this.server.closeAllConnections?.();
      });
    })();
    return this.closePromise;
  }

  private settleWaiter(result?: CallbackResult, error?: Error): void {
    const waiter = this.waiter;
    if (!waiter || waiter.settled) return;
    waiter.settled = true;
    clearTimeout(waiter.timer);
    this.waiter = null;
    if (error) waiter.reject(error);
    else if (result) waiter.resolve(result);
  }

  private respond(res: ServerResponse, status: number, html: string, onDone: () => void): void {
    res.statusCode = status;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Connection", "close");
    res.end(html, onDone);
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== "GET") {
      this.respond(
        res,
        405,
        renderCallbackPage("Method not allowed", "Use GET for the OAuth callback.", false),
        () => undefined,
      );
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      this.respond(
        res,
        400,
        renderCallbackPage("Invalid request", "Malformed callback URL.", false),
        () => undefined,
      );
      return;
    }
    if (url.pathname !== "/callback") {
      this.respond(
        res,
        404,
        renderCallbackPage("Not found", "Unknown callback path.", false),
        () => undefined,
      );
      return;
    }
    const params = url.searchParams;
    const state = params.get("state") ?? undefined;
    const fail = (status: number, title: string, message: string, error: Error): void => {
      const deliver = () => {
        if (this.waiter && !this.waiter.settled) this.settleWaiter(undefined, error);
        else if (!this.waiter) this.earlyResult = { error };
      };
      this.respond(res, status, renderCallbackPage(title, message, false), deliver);
    };
    if (params.has("error")) {
      const errorCode = params.get("error") ?? "authorization_error";
      const description = params.get("error_description") ?? "";
      const message = description
        ? `The authorization server returned: ${errorCode} (${description})`
        : `The authorization server returned: ${errorCode}`;
      fail(
        400,
        "Authorization failed",
        message,
        new Error(`OAuth authorization error: ${errorCode}${description ? ` (${description})` : ""}`),
      );
      return;
    }
    const waiter = this.waiter;
    if (waiter && waiter.expectedState !== undefined && state !== waiter.expectedState) {
      fail(
        400,
        "Authorization failed",
        "The OAuth state parameter did not match this authorization request.",
        new Error("OAuth state mismatch"),
      );
      return;
    }
    const code = params.get("code");
    if (!code) {
      fail(
        400,
        "Authorization failed",
        "The callback did not include an authorization code.",
        new Error("OAuth callback missing authorization code"),
      );
      return;
    }
    const result: CallbackResult = { code, ...(state !== undefined ? { state } : {}) };
    const deliver = () => {
      if (this.waiter && !this.waiter.settled) this.settleWaiter(result);
      else if (!this.waiter) this.earlyResult = { result };
    };
    this.respond(
      res,
      200,
      renderCallbackPage(
        "Authorization complete",
        "helloovo daemon can now close this tab and continue connecting to your MCP server.",
        true,
      ),
      deliver,
    );
  }
}

export interface LocalOAuthClientProviderOptions {
  serverKey: string;
  serverName: string;
  redirectUrl: string;
  store: OAuthSecretStore;
  openUrl?: (url: string) => void | Promise<void>;
  onAuthUrl?: (url: string) => void;
}

export class LocalOAuthClientProvider implements OAuthClientProvider {
  private readonly serverKey: string;
  private readonly serverName: string;
  private readonly _redirectUrl: string;
  private readonly store: OAuthSecretStore;
  private readonly openUrl?: (url: string) => void | Promise<void>;
  private readonly onAuthUrl?: (url: string) => void;
  private cachedState: string | null = null;

  constructor(options: LocalOAuthClientProviderOptions) {
    this.serverKey = options.serverKey;
    this.serverName = options.serverName;
    this._redirectUrl = options.redirectUrl;
    this.store = options.store;
    this.openUrl = options.openUrl;
    this.onAuthUrl = options.onAuthUrl;
  }

  get redirectUrl(): string {
    return this._redirectUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      redirect_uris: [this._redirectUrl],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      client_name: "helloovo Daemon",
    };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    const all = await this.store.load();
    return all[this.serverKey]?.clientInformation;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    await this.updateEntry((entry) => ({ ...entry, clientInformation }));
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    const all = await this.store.load();
    return all[this.serverKey]?.tokens;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    await this.updateEntry((entry) => ({ ...entry, tokens }));
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    const url = authorizationUrl.toString();
    this.onAuthUrl?.(url);
    if (this.openUrl) await this.openUrl(url);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    await this.updateEntry((entry) => ({ ...entry, codeVerifier }));
  }

  async codeVerifier(): Promise<string> {
    const all = await this.store.load();
    const verifier = all[this.serverKey]?.codeVerifier;
    if (!verifier) {
      throw new Error(`missing PKCE code verifier for MCP server "${this.serverName}"`);
    }
    return verifier;
  }

  state(): string {
    if (!this.cachedState) this.cachedState = randomBytes(24).toString("base64url");
    return this.cachedState;
  }

  private async updateEntry(
    mutate: (entry: PersistedOAuthEntry) => PersistedOAuthEntry,
  ): Promise<void> {
    const all = await this.store.load();
    const current = all[this.serverKey] ?? {};
    const next: PersistedOAuthEntry = {
      ...mutate(current),
      updatedAt: new Date().toISOString(),
    };
    all[this.serverKey] = next;
    await this.store.save(all);
  }
}

// ---------------------------------------------------------------------------
// Local MCP manager
// ---------------------------------------------------------------------------

export interface LocalMcpToolInfo {
  name: string;
  description: string;
  /** Full JSON Schema preserved exactly as advertised by the MCP server. */
  inputSchema: Record<string, unknown>;
}

export interface LocalMcpServerListResult {
  name: string;
  transport: LocalMcpTransport;
  status: "connected" | "error" | "auth_required" | "disabled";
  error?: string;
  authUrl?: string;
  tools: LocalMcpToolInfo[];
}

export interface LocalMcpAuthorizeResult {
  ok: boolean;
  status: string;
  tools?: string[];
  authUrl?: string;
  error?: string;
}

interface ConnectedServer {
  client: Client;
  transport: Transport;
  configFingerprint: string;
  authProvider?: LocalOAuthClientProvider;
}

export interface LocalMcpManagerOptions {
  configPath?: string | (() => string);
  env?: Record<string, string>;
  oauthSecretStore?: OAuthSecretStore;
  oauthTokensPath?: string;
  openExternalUrl?: (url: string) => void | Promise<void>;
  authTimeoutMs?: number;
}

/** Ensure every discovered tool carries a valid JSON Schema object. */
export function normalizeLocalMcpTools(
  tools: ReadonlyArray<{ name: string; description?: string; inputSchema?: unknown }> | undefined,
): LocalMcpToolInfo[] {
  return (tools ?? []).map((tool) => {
    const schema =
      tool.inputSchema && typeof tool.inputSchema === "object" && !Array.isArray(tool.inputSchema)
        ? (tool.inputSchema as Record<string, unknown>)
        : { type: "object", properties: {} };
    return {
      name: tool.name,
      description: tool.description ?? "",
      inputSchema: schema,
    };
  });
}

const LOCAL_MCP_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const RESERVED_LOCAL_MCP_NAMES = new Set([
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "glob",
  "grep",
  "exec",
  "exec_poll",
  "exec_kill",
  "file_manifest",
  "file_pull_batch",
  "file_push_batch",
]);

export function validateLocalMcpServerName(name: string): string {
  const trimmed = name.trim();
  if (!LOCAL_MCP_NAME_RE.test(trimmed)) {
    throw new Error(
      `Invalid local MCP server name "${name}": use 1-64 characters of letters, digits, ".", "_", or "-"`,
    );
  }
  const lower = trimmed.toLowerCase();
  if (
    RESERVED_LOCAL_MCP_NAMES.has(lower) ||
    lower.startsWith("local_mcp_") ||
    lower.startsWith("cobrowser_") ||
    lower.startsWith("ovo_")
  ) {
    throw new Error(`Reserved local MCP server name "${name}" is not allowed`);
  }
  return trimmed;
}

export function fingerprintLocalMcpConfig(server: LocalMcpServerConfig): string {
  const canonical = JSON.stringify({
    transport: server.transport,
    url: server.url ?? null,
    headers: server.headers
      ? Object.entries(server.headers).sort(([a], [b]) => a.localeCompare(b))
      : null,
    command: server.command ?? null,
    args: server.args ?? [],
    env: server.env
      ? Object.entries(server.env).sort(([a], [b]) => a.localeCompare(b))
      : null,
    cwd: server.cwd ?? null,
    oauth: Boolean(server.oauth),
    disabled: Boolean(server.disabled),
  });
  return createHash("sha256").update(canonical).digest("hex").slice(0, 16);
}

async function readRawMcpJsonMap(
  configPath: string,
): Promise<{ root: Record<string, unknown>; servers: Record<string, unknown> }> {
  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { root: {}, servers: {} };
    }
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${configPath}: ${(err as Error).message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Expected JSON object in ${configPath}`);
  }
  if (isPlainObject(parsed.mcpServers)) {
    return { root: parsed, servers: { ...parsed.mcpServers } };
  }
  if (isPlainObject(parsed.servers)) {
    const rest = { ...parsed };
    delete rest.servers;
    return { root: rest, servers: { ...parsed.servers } };
  }
  return { root: {}, servers: { ...parsed } };
}

export async function upsertLocalMcpEntry(
  configPath: string,
  entry: Record<string, unknown> & { name: string },
): Promise<LocalMcpServerConfig> {
  const safeName = validateLocalMcpServerName(entry.name);
  const errors: string[] = [];
  const normalized = normalizeEntry(safeName, entry, errors);
  if (!normalized) {
    throw new Error(errors.join("; ") || `Invalid local MCP server entry "${safeName}"`);
  }
  const { root, servers } = await readRawMcpJsonMap(configPath);
  const stored: Record<string, unknown> = {
    transport: normalized.transport,
    ...(normalized.transport === "stdio"
      ? {
          command: normalized.command,
          args: normalized.args,
          ...(normalized.env ? { env: normalized.env } : {}),
          ...(normalized.cwd ? { cwd: normalized.cwd } : {}),
        }
      : {
          url: normalized.url,
          ...(normalized.headers ? { headers: normalized.headers } : {}),
          ...(normalized.oauth ? { oauth: true } : {}),
        }),
    ...(normalized.disabled ? { disabled: true } : {}),
  };
  servers[safeName] = stored;
  const nextDoc = { ...root, mcpServers: servers };
  await writeSecretFileAtomic(configPath, `${JSON.stringify(nextDoc, null, 2)}\n`);
  return normalized;
}

export async function removeLocalMcpEntry(
  configPath: string,
  name: string,
): Promise<boolean> {
  const safeName = validateLocalMcpServerName(name);
  const { root, servers } = await readRawMcpJsonMap(configPath);
  if (!(safeName in servers)) return false;
  delete servers[safeName];
  const nextDoc = { ...root, mcpServers: servers };
  await writeSecretFileAtomic(configPath, `${JSON.stringify(nextDoc, null, 2)}\n`);
  return true;
}

function safeMcpError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class LocalMcpManager {
  private clients = new Map<string, ConnectedServer>();
  private authUrls = new Map<string, string>();
  private configPath: string;
  private readonly env?: Record<string, string>;
  private readonly oauthStore: OAuthSecretStore;
  private readonly openExternalUrl?: (url: string) => void | Promise<void>;
  private readonly authTimeoutMs: number;

  constructor(configPathOrOptions: string | (() => string) | LocalMcpManagerOptions = defaultLocalMcpConfigPath()) {
    if (typeof configPathOrOptions === "string" || typeof configPathOrOptions === "function") {
      this.configPath =
        typeof configPathOrOptions === "string" ? configPathOrOptions : configPathOrOptions();
      this.oauthStore = new EncryptedFileOAuthSecretStore(defaultOAuthTokensPath());
      this.authTimeoutMs = 180_000;
      return;
    }
    const options = configPathOrOptions;
    const pathOption = options.configPath ?? defaultLocalMcpConfigPath();
    this.configPath = typeof pathOption === "function" ? pathOption() : pathOption;
    this.env = options.env;
    this.openExternalUrl = options.openExternalUrl;
    this.oauthStore =
      options.oauthSecretStore ??
      new EncryptedFileOAuthSecretStore(options.oauthTokensPath ?? defaultOAuthTokensPath());
    this.authTimeoutMs = options.authTimeoutMs ?? 180_000;
  }

  setConfigPath(p: string): void {
    this.configPath = p;
  }

  private createTransport(
    server: LocalMcpServerConfig,
    authProvider?: LocalOAuthClientProvider,
  ): Transport {
    if (server.transport === "stdio") {
      const baseEnv = this.env ?? buildSanitizedEnv();
      return new StdioClientTransport({
        command: server.command!,
        args: server.args,
        env: { ...baseEnv, ...server.env },
        ...(server.cwd ? { cwd: server.cwd } : {}),
      });
    }
    const requestInit = server.headers ? { requestInit: { headers: server.headers } } : {};
    if (server.transport === "sse") {
      return new SSEClientTransport(new URL(server.url!), {
        ...requestInit,
        ...(authProvider ? { authProvider } : {}),
      });
    }
    return new StreamableHTTPClientTransport(new URL(server.url!), {
      ...requestInit,
      ...(authProvider ? { authProvider } : {}),
    });
  }

  private createOAuthProvider(
    server: LocalMcpServerConfig,
    options: {
      redirectUrl: string;
      interactive: boolean;
      openExternalUrl?: (url: string) => void | Promise<void>;
      onAuthUrl?: (url: string) => void;
    },
  ): LocalOAuthClientProvider {
    return new LocalOAuthClientProvider({
      serverKey: server.name,
      serverName: server.name,
      redirectUrl: options.redirectUrl,
      store: this.oauthStore,
      onAuthUrl: (url) => {
        this.authUrls.set(server.name, url);
        options.onAuthUrl?.(url);
      },
      openUrl: options.interactive
        ? async (url) => {
            const opener = options.openExternalUrl ?? this.openExternalUrl;
            if (opener) await opener(url);
          }
        : () => {
            const authUrl = this.authUrls.get(server.name);
            throw new AuthRequiredError(
              `MCP server "${server.name}" requires OAuth authorization`,
              authUrl,
            );
          },
    });
  }

  private async evictClient(name: string): Promise<void> {
    const existing = this.clients.get(name);
    if (!existing) return;
    this.clients.delete(name);
    await existing.transport.close().catch(() => {});
    await existing.client.close().catch(() => {});
  }

  private async connect(server: LocalMcpServerConfig): Promise<Client> {
    const fp = fingerprintLocalMcpConfig(server);
    const existing = this.clients.get(server.name);
    if (existing && existing.configFingerprint === fp) return existing.client;
    if (existing) {
      await this.evictClient(server.name);
    }
    if (server.disabled) throw new Error(`Local MCP server "${server.name}" is disabled`);
    const authProvider = server.oauth
      ? this.createOAuthProvider(server, {
          redirectUrl: "http://127.0.0.1/callback",
          interactive: false,
        })
      : undefined;
    const transport = this.createTransport(server, authProvider);
    const client = new Client({ name: "helloovo-daemon", version: "0.1.0" });
    try {
      await client.connect(transport);
    } catch (err) {
      await transport.close().catch(() => {});
      await client.close().catch(() => {});
      if (server.oauth && (err instanceof AuthRequiredError || err instanceof UnauthorizedError)) {
        const authUrl = err instanceof AuthRequiredError ? err.authUrl : this.authUrls.get(server.name);
        throw new AuthRequiredError(
          `MCP server "${server.name}" requires OAuth authorization`,
          authUrl ?? this.authUrls.get(server.name),
        );
      }
      throw err;
    }
    this.clients.set(server.name, { client, transport, configFingerprint: fp, authProvider });
    return client;
  }

  async list(): Promise<{ servers: LocalMcpServerListResult[]; errors: string[] }> {
    const { servers, errors } = await loadLocalMcpConfig(this.configPath);
    const activeNames = new Set(servers.filter((s) => !s.disabled).map((s) => s.name));
    for (const cachedName of [...this.clients.keys()]) {
      if (!activeNames.has(cachedName)) {
        await this.evictClient(cachedName);
      }
    }
    const results: LocalMcpServerListResult[] = [];
    for (const server of servers) {
      if (server.disabled) {
        results.push({
          name: server.name,
          transport: server.transport,
          status: "disabled",
          tools: [],
        });
        continue;
      }
      try {
        const client = await this.connect(server);
        const listed = await client.listTools();
        results.push({
          name: server.name,
          transport: server.transport,
          status: "connected",
          tools: normalizeLocalMcpTools(listed.tools),
        });
      } catch (err) {
        if (err instanceof AuthRequiredError) {
          results.push({
            name: server.name,
            transport: server.transport,
            status: "auth_required",
            error: err.message,
            ...(err.authUrl || this.authUrls.get(server.name)
              ? { authUrl: err.authUrl ?? this.authUrls.get(server.name) }
              : {}),
            tools: [],
          });
        } else {
          results.push({
            name: server.name,
            transport: server.transport,
            status: "error",
            error: safeMcpError(err),
            tools: [],
          });
        }
      }
    }
    return { servers: results, errors };
  }

  async upsertServer(
    entry: Record<string, unknown> & { name: string },
  ): Promise<{ ok: true; server: LocalMcpServerListResult }> {
    const normalized = await upsertLocalMcpEntry(this.configPath, entry);
    await this.evictClient(normalized.name);
    if (normalized.disabled) {
      return {
        ok: true,
        server: {
          name: normalized.name,
          transport: normalized.transport,
          status: "disabled",
          tools: [],
        },
      };
    }
    try {
      const client = await this.connect(normalized);
      const listed = await client.listTools();
      return {
        ok: true,
        server: {
          name: normalized.name,
          transport: normalized.transport,
          status: "connected",
          tools: normalizeLocalMcpTools(listed.tools),
        },
      };
    } catch (err) {
      if (err instanceof AuthRequiredError) {
        return {
          ok: true,
          server: {
            name: normalized.name,
            transport: normalized.transport,
            status: "auth_required",
            error: err.message,
            ...(err.authUrl || this.authUrls.get(normalized.name)
              ? { authUrl: err.authUrl ?? this.authUrls.get(normalized.name) }
              : {}),
            tools: [],
          },
        };
      }
      return {
        ok: true,
        server: {
          name: normalized.name,
          transport: normalized.transport,
          status: "error",
          error: safeMcpError(err),
          tools: [],
        },
      };
    }
  }

  async removeServer(name: string): Promise<{ ok: true; removed: boolean; name: string }> {
    const safeName = validateLocalMcpServerName(name);
    const removed = await removeLocalMcpEntry(this.configPath, safeName);
    await this.evictClient(safeName);
    this.authUrls.delete(safeName);
    return { ok: true, removed, name: safeName };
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

  /**
   * Run the interactive loopback OAuth 2.1 authorization flow for one remote
   * server declared with `"oauth": true` in mcp.json.
   */
  async authorizeServer(
    name: string,
    options: {
      timeoutMs?: number;
      openExternalUrl?: (url: string) => void | Promise<void>;
    } = {},
  ): Promise<LocalMcpAuthorizeResult> {
    const { servers, errors } = await loadLocalMcpConfig(this.configPath);
    const server = servers.find((s) => s.name === name);
    if (!server) {
      return {
        ok: false,
        status: "error",
        error: `MCP server "${name}" not found${errors.length ? ` (${errors.join("; ")})` : ""}`,
      };
    }
    if (server.disabled) {
      return { ok: false, status: "disabled", error: `MCP server "${name}" is disabled` };
    }
    if (server.transport === "stdio") {
      return {
        ok: false,
        status: "error",
        error: `MCP server "${name}" is not a remote (http/sse) server`,
      };
    }
    if (server.oauth !== true) {
      return {
        ok: false,
        status: "error",
        error: `MCP server "${name}" does not enable OAuth (set "oauth": true)`,
      };
    }

    const existing = this.clients.get(name);
    if (existing) {
      await existing.transport.close().catch(() => undefined);
      await existing.client.close().catch(() => undefined);
      this.clients.delete(name);
    }

    const loopback = new LoopbackCallbackServer();
    let callbackPromise: Promise<{ code: string; state?: string }> | null = null;
    let authUrl: string | undefined;
    const timeoutMs = options.timeoutMs ?? this.authTimeoutMs;
    try {
      await loopback.start();
      const provider = this.createOAuthProvider(server, {
        redirectUrl: loopback.redirectUrl,
        interactive: true,
        openExternalUrl: options.openExternalUrl ?? this.openExternalUrl,
        onAuthUrl: (url) => {
          authUrl = url;
        },
      });
      const expectedState = provider.state();
      callbackPromise = loopback.waitForCallback(expectedState, timeoutMs);
      callbackPromise.catch(() => undefined);

      const transport = this.createTransport(server, provider);
      const client = new Client({ name: "helloovo-daemon", version: "0.1.0" });
      let needsAuth = false;
      try {
        await client.connect(transport);
      } catch (err) {
        if (err instanceof AuthRequiredError || err instanceof UnauthorizedError) {
          needsAuth = true;
          authUrl = authUrl ?? (err instanceof AuthRequiredError ? err.authUrl : undefined) ?? this.authUrls.get(name);
        } else {
          await transport.close().catch(() => undefined);
          await client.close().catch(() => undefined);
          return { ok: false, status: "error", error: safeMcpError(err), ...(authUrl ? { authUrl } : {}) };
        }
      }

      if (!needsAuth) {
        const listed = await client.listTools();
        const tools = normalizeLocalMcpTools(listed.tools);
        this.clients.set(name, {
          client,
          transport,
          configFingerprint: fingerprintLocalMcpConfig(server),
          authProvider: provider,
        });
        return {
          ok: true,
          status: "connected",
          tools: tools.map((tool) => tool.name),
          ...(authUrl ? { authUrl } : {}),
        };
      }

      let callback: { code: string; state?: string };
      try {
        callback = await callbackPromise;
      } catch (err) {
        await transport.close().catch(() => undefined);
        await client.close().catch(() => undefined);
        const message = safeMcpError(err);
        return {
          ok: false,
          status: /timed out/i.test(message) ? "auth_required" : "error",
          error: message,
          ...(authUrl ? { authUrl } : {}),
        };
      }

      try {
        const finishAuth = (transport as { finishAuth?: (code: string) => Promise<void> }).finishAuth;
        if (typeof finishAuth !== "function") {
          throw new Error("Transport does not support OAuth finishAuth");
        }
        await finishAuth.call(transport, callback.code);
      } catch (err) {
        await transport.close().catch(() => undefined);
        await client.close().catch(() => undefined);
        return { ok: false, status: "error", error: safeMcpError(err), ...(authUrl ? { authUrl } : {}) };
      }

      await transport.close().catch(() => undefined);
      await client.close().catch(() => undefined);

      const freshTransport = this.createTransport(server, provider);
      const freshClient = new Client({ name: "helloovo-daemon", version: "0.1.0" });
      try {
        await freshClient.connect(freshTransport);
        const listed = await freshClient.listTools();
        const tools = normalizeLocalMcpTools(listed.tools);
        this.clients.set(name, {
          client: freshClient,
          transport: freshTransport,
          configFingerprint: fingerprintLocalMcpConfig(server),
          authProvider: provider,
        });
        return {
          ok: true,
          status: "connected",
          tools: tools.map((tool) => tool.name),
          ...(authUrl ? { authUrl } : {}),
        };
      } catch (err) {
        await freshTransport.close().catch(() => undefined);
        await freshClient.close().catch(() => undefined);
        return { ok: false, status: "error", error: safeMcpError(err), ...(authUrl ? { authUrl } : {}) };
      }
    } finally {
      await loopback.close().catch(() => undefined);
      await callbackPromise?.catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    for (const { client, transport } of this.clients.values()) {
      await transport.close().catch(() => {});
      await client.close().catch(() => {});
    }
    this.clients.clear();
  }
}
