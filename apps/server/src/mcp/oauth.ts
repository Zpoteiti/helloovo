import { createHash, randomBytes } from "node:crypto";
import { and, eq, gt, inArray, or } from "drizzle-orm";
import { db } from "../db/index.js";
import { mcpOauthStates, mcpOauthTokens, mcpServers } from "../db/schema.js";
import { decryptAtRest, encryptAtRest, generateToken, sha256Hex } from "../lib/crypto.js";
import { assertSafeHttpsCredentialUrl, safeFetch } from "../lib/safe-fetch.js";
import {
  AccessDeniedError,
  listSharedResourceIds,
  loadAccessContext,
} from "../security/access.js";
import {
  callDeviceTool,
  getDeviceConnections,
  refreshDeviceLocalMcpTools,
  unwrapMcpJsonResult,
} from "./device-gateway.js";
import { cloudMcpHub } from "./cloud-hub.js";

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_SKEW_MS = 60 * 1000;

export interface OAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  clientId?: string;
  encryptedClientSecret?: string;
}

export type SafeFetchLike = (
  input: string | URL,
  init?: { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown>; text: () => Promise<string> }>;

export function createPkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge };
}

export async function discoverOAuthMetadata(
  serverUrl: string,
  fetcher: SafeFetchLike = safeFetch as unknown as SafeFetchLike,
  resolver?: (hostname: string) => Promise<Array<{ address: string; family: number }>>,
): Promise<OAuthMetadata> {
  const parsedServer = await assertSafeHttpsCredentialUrl(serverUrl, {
    requireHttps: true,
    resolver: resolver as never,
  });
  let authServerBase = parsedServer.origin;

  // Step 1: RFC 9728 Protected Resource Metadata (best-effort)
  const prmUrl = new URL("/.well-known/oauth-protected-resource", parsedServer.origin);
  try {
    const prmRes = await fetcher(prmUrl.toString(), { timeoutMs: 10_000 });
    if (prmRes.ok) {
      const prm = (await prmRes.json()) as { authorization_servers?: unknown };
      if (
        Array.isArray(prm.authorization_servers) &&
        typeof prm.authorization_servers[0] === "string"
      ) {
        const candidate = await assertSafeHttpsCredentialUrl(prm.authorization_servers[0], {
          requireHttps: true,
          resolver: resolver as never,
        });
        authServerBase = candidate.origin;
      }
    }
  } catch {
    // Fall back to the MCP server origin.
  }

  // Step 2: RFC 8414 Authorization Server Metadata
  const asUrl = new URL("/.well-known/oauth-authorization-server", authServerBase);
  const asRes = await fetcher(asUrl.toString(), { timeoutMs: 10_000 });
  if (!asRes.ok) {
    throw new Error(`OAuth metadata discovery failed (${asRes.status}) at ${asUrl.origin}`);
  }
  const meta = (await asRes.json()) as {
    authorization_endpoint?: unknown;
    token_endpoint?: unknown;
    registration_endpoint?: unknown;
    scopes_supported?: unknown;
  };
  if (
    typeof meta.authorization_endpoint !== "string" ||
    typeof meta.token_endpoint !== "string"
  ) {
    throw new Error("OAuth authorization server metadata is missing required endpoints");
  }
  const authEp = await assertSafeHttpsCredentialUrl(meta.authorization_endpoint, {
    requireHttps: true,
    resolver: resolver as never,
  });
  const tokenEp = await assertSafeHttpsCredentialUrl(meta.token_endpoint, {
    requireHttps: true,
    resolver: resolver as never,
  });
  let registrationEndpoint: string | undefined;
  if (typeof meta.registration_endpoint === "string") {
    const regEp = await assertSafeHttpsCredentialUrl(meta.registration_endpoint, {
      requireHttps: true,
      resolver: resolver as never,
    });
    registrationEndpoint = regEp.toString();
  }
  return {
    authorizationEndpoint: authEp.toString(),
    tokenEndpoint: tokenEp.toString(),
    ...(registrationEndpoint ? { registrationEndpoint } : {}),
    ...(Array.isArray(meta.scopes_supported)
      ? { scopesSupported: meta.scopes_supported.filter((s): s is string => typeof s === "string") }
      : {}),
  };
}

async function registerDynamicOAuthClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetcher: SafeFetchLike = safeFetch as unknown as SafeFetchLike,
): Promise<{ clientId: string; clientSecret?: string }> {
  await assertSafeHttpsCredentialUrl(registrationEndpoint, { requireHttps: true });
  const res = await fetcher(registrationEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      client_name: "helloovo",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    timeoutMs: 10_000,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`Dynamic OAuth registration failed (${res.status}): ${body.slice(0, 200)}`);
  }
  const json = (await res.json()) as { client_id?: unknown; client_secret?: unknown };
  if (typeof json.client_id !== "string" || !json.client_id) {
    throw new Error("Dynamic OAuth registration did not return a client_id");
  }
  return {
    clientId: json.client_id,
    ...(typeof json.client_secret === "string" && json.client_secret
      ? { clientSecret: json.client_secret }
      : {}),
  };
}

export async function startMcpOAuth(input: {
  userId: string;
  server: typeof mcpServers.$inferSelect;
  redirectUri: string;
  allowMetadataUpdate?: boolean;
}): Promise<{ authorizeUrl: string }> {
  const canUpdateMeta = input.allowMetadataUpdate ?? true;
  const existingMeta = (input.server.oauthMetadataJson ?? {}) as Partial<OAuthMetadata>;
  const hasEndpoints = Boolean(existingMeta.authorizationEndpoint && existingMeta.tokenEndpoint);
  if (!canUpdateMeta && (!hasEndpoints || !existingMeta.clientId)) {
    throw new AccessDeniedError(
      "OAuth metadata must be configured by the MCP server owner or org admin first.",
    );
  }
  const discovered = hasEndpoints
    ? (existingMeta as OAuthMetadata)
    : await discoverOAuthMetadata(input.server.url);

  let clientId = existingMeta.clientId;
  let encryptedClientSecret = existingMeta.encryptedClientSecret;
  let metadataChanged = !hasEndpoints;
  if (!clientId) {
    if (!canUpdateMeta) {
      throw new AccessDeniedError(
        "OAuth client registration must be completed by the MCP server owner or org admin first.",
      );
    }
    if (!discovered.registrationEndpoint) {
      throw new Error(
        "MCP OAuth server does not support dynamic client registration; please configure a Client ID.",
      );
    }
    const registered = await registerDynamicOAuthClient(
      discovered.registrationEndpoint,
      input.redirectUri,
    );
    clientId = registered.clientId;
    if (registered.clientSecret) {
      encryptedClientSecret = encryptAtRest(registered.clientSecret);
    }
    metadataChanged = true;
  }

  if (canUpdateMeta && metadataChanged) {
    await db
      .update(mcpServers)
      .set({
        oauthMetadataJson: {
          ...discovered,
          clientId,
          ...(encryptedClientSecret ? { encryptedClientSecret } : {}),
        },
        updatedAt: new Date(),
      })
      .where(eq(mcpServers.id, input.server.id));
  }

  const state = generateToken(32);
  const { codeVerifier, codeChallenge } = createPkcePair();
  await db.insert(mcpOauthStates).values({
    id: crypto.randomUUID(),
    stateHash: sha256Hex(state),
    mcpServerId: input.server.id,
    userId: input.userId,
    encryptedCodeVerifier: encryptAtRest(codeVerifier),
    tokenEndpoint: discovered.tokenEndpoint,
    clientId,
    encryptedClientSecret: encryptedClientSecret ?? null,
    redirectUri: input.redirectUri,
    expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
  });

  const authorizeUrl = new URL(discovered.authorizationEndpoint);
  authorizeUrl.searchParams.set("response_type", "code");
  authorizeUrl.searchParams.set("client_id", clientId);
  authorizeUrl.searchParams.set("redirect_uri", input.redirectUri);
  authorizeUrl.searchParams.set("state", state);
  authorizeUrl.searchParams.set("code_challenge", codeChallenge);
  authorizeUrl.searchParams.set("code_challenge_method", "S256");
  if (discovered.scopesSupported && discovered.scopesSupported.length > 0) {
    authorizeUrl.searchParams.set("scope", discovered.scopesSupported.join(" "));
  }
  return { authorizeUrl: authorizeUrl.toString() };
}

export async function registerDeviceOAuthRelayState(input: {
  userId: string;
  deviceId: string;
  serverName: string;
  redirectUri: string;
}): Promise<{ state: string; ttlMs: number }> {
  const state = generateToken(24);
  await db.insert(mcpOauthStates).values({
    id: crypto.randomUUID(),
    stateHash: sha256Hex(state),
    mcpServerId: null,
    targetDeviceId: input.deviceId,
    targetServerName: input.serverName,
    userId: input.userId,
    encryptedCodeVerifier: null,
    tokenEndpoint: null,
    clientId: null,
    encryptedClientSecret: null,
    redirectUri: input.redirectUri,
    expiresAt: new Date(Date.now() + OAUTH_STATE_TTL_MS),
  });
  return { state, ttlMs: OAUTH_STATE_TTL_MS };
}

export type OAuthCallbackOutcome =
  | { kind: "cloud"; serverId: string }
  | { kind: "device"; deviceId: string; serverName: string; tools: string[] }
  | { kind: "device_offline"; deviceId: string; serverName: string };

async function exchangeCloudOAuthState(
  consumed: typeof mcpOauthStates.$inferSelect,
  input: { userId: string; code: string; now: Date },
): Promise<{ serverId: string }> {
  if (
    !consumed.mcpServerId ||
    !consumed.tokenEndpoint ||
    !consumed.clientId ||
    !consumed.encryptedCodeVerifier
  ) {
    throw new Error("Malformed cloud OAuth state");
  }
  await assertSafeHttpsCredentialUrl(consumed.tokenEndpoint, { requireHttps: true });
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code: input.code,
    redirect_uri: consumed.redirectUri,
    client_id: consumed.clientId,
    code_verifier: decryptAtRest(consumed.encryptedCodeVerifier),
  });
  if (consumed.encryptedClientSecret) {
    form.set("client_secret", decryptAtRest(consumed.encryptedClientSecret));
  }
  const tokenRes = await safeFetch(consumed.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
    timeoutMs: 15_000,
  });
  if (!tokenRes.ok) {
    throw new Error(`OAuth token exchange failed (${tokenRes.status})`);
  }
  const tokenJson = (await tokenRes.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    token_type?: unknown;
    scope?: unknown;
    expires_in?: unknown;
  };
  if (typeof tokenJson.access_token !== "string" || !tokenJson.access_token) {
    throw new Error("OAuth token response missing access_token");
  }
  const expiresAt =
    typeof tokenJson.expires_in === "number" && Number.isFinite(tokenJson.expires_in)
      ? new Date(Date.now() + tokenJson.expires_in * 1000)
      : null;

  await db
    .insert(mcpOauthTokens)
    .values({
      id: crypto.randomUUID(),
      mcpServerId: consumed.mcpServerId,
      userId: input.userId,
      encryptedAccessToken: encryptAtRest(tokenJson.access_token),
      encryptedRefreshToken:
        typeof tokenJson.refresh_token === "string" && tokenJson.refresh_token
          ? encryptAtRest(tokenJson.refresh_token)
          : null,
      tokenType:
        typeof tokenJson.token_type === "string" && tokenJson.token_type
          ? tokenJson.token_type
          : "Bearer",
      scope: typeof tokenJson.scope === "string" ? tokenJson.scope : null,
      expiresAt,
      updatedAt: input.now,
    })
    .onConflictDoUpdate({
      target: [mcpOauthTokens.mcpServerId, mcpOauthTokens.userId],
      set: {
        encryptedAccessToken: encryptAtRest(tokenJson.access_token),
        ...(typeof tokenJson.refresh_token === "string" && tokenJson.refresh_token
          ? { encryptedRefreshToken: encryptAtRest(tokenJson.refresh_token) }
          : {}),
        tokenType:
          typeof tokenJson.token_type === "string" && tokenJson.token_type
            ? tokenJson.token_type
            : "Bearer",
        scope: typeof tokenJson.scope === "string" ? tokenJson.scope : null,
        expiresAt,
        updatedAt: input.now,
      },
    });
  await cloudMcpHub.invalidateUserServer(input.userId, consumed.mcpServerId);
  return { serverId: consumed.mcpServerId };
}

export async function routeMcpOAuthCallback(input: {
  userId: string;
  state: string;
  code: string;
}): Promise<OAuthCallbackOutcome> {
  const now = new Date();
  const [consumed] = await db
    .delete(mcpOauthStates)
    .where(
      and(
        eq(mcpOauthStates.stateHash, sha256Hex(input.state)),
        eq(mcpOauthStates.userId, input.userId),
        gt(mcpOauthStates.expiresAt, now),
      ),
    )
    .returning();
  if (!consumed) {
    throw new Error("Invalid, mismatched, or expired OAuth state");
  }
  if (consumed.targetDeviceId && consumed.targetServerName) {
    const conn = getDeviceConnections().get(consumed.targetDeviceId);
    if (!conn || conn.userId !== input.userId) {
      return {
        kind: "device_offline",
        deviceId: consumed.targetDeviceId,
        serverName: consumed.targetServerName,
      };
    }
    const raw = await callDeviceTool(consumed.targetDeviceId, "local_mcp_oauth_callback", {
      state: input.state,
      code: input.code,
    });
    const parsed = unwrapMcpJsonResult(raw);
    if (parsed.ok === false || parsed.status !== "connected") {
      throw new Error(String(parsed.error ?? "Device failed to finish OAuth authorization"));
    }
    await refreshDeviceLocalMcpTools(consumed.targetDeviceId);
    return {
      kind: "device",
      deviceId: consumed.targetDeviceId,
      serverName: consumed.targetServerName,
      tools: Array.isArray(parsed.tools) ? parsed.tools.map(String) : [],
    };
  }
  const cloud = await exchangeCloudOAuthState(consumed, {
    userId: input.userId,
    code: input.code,
    now,
  });
  return { kind: "cloud", serverId: cloud.serverId };
}

export async function completeMcpOAuth(input: {
  userId: string;
  state: string;
  code: string;
}): Promise<{ serverId: string }> {
  const outcome = await routeMcpOAuthCallback(input);
  if (outcome.kind !== "cloud") {
    throw new Error("OAuth state belongs to a device relay flow");
  }
  return { serverId: outcome.serverId };
}

export async function refreshOAuthTokenRow(
  server: typeof mcpServers.$inferSelect,
  row: typeof mcpOauthTokens.$inferSelect,
  fetcher: SafeFetchLike = safeFetch as unknown as SafeFetchLike,
): Promise<string> {
  if (!row.encryptedRefreshToken) {
    throw new Error("OAuth access token expired and no refresh token is available");
  }
  const meta = (server.oauthMetadataJson ?? {}) as Partial<OAuthMetadata>;
  if (!meta.tokenEndpoint || !meta.clientId) {
    throw new Error("OAuth metadata incomplete for token refresh");
  }
  await assertSafeHttpsCredentialUrl(meta.tokenEndpoint, { requireHttps: true });
  const form = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: decryptAtRest(row.encryptedRefreshToken),
    client_id: meta.clientId,
  });
  if (meta.encryptedClientSecret) {
    form.set("client_secret", decryptAtRest(meta.encryptedClientSecret));
  }
  const res = await fetcher(meta.tokenEndpoint, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: form.toString(),
    timeoutMs: 15_000,
  });
  if (!res.ok) {
    throw new Error(`OAuth token refresh failed (${res.status})`);
  }
  const json = (await res.json()) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
    scope?: unknown;
  };
  if (typeof json.access_token !== "string" || !json.access_token) {
    throw new Error("OAuth refresh response missing access_token");
  }
  const expiresAt =
    typeof json.expires_in === "number" && Number.isFinite(json.expires_in)
      ? new Date(Date.now() + json.expires_in * 1000)
      : null;
  await db
    .update(mcpOauthTokens)
    .set({
      encryptedAccessToken: encryptAtRest(json.access_token),
      ...(typeof json.refresh_token === "string" && json.refresh_token
        ? { encryptedRefreshToken: encryptAtRest(json.refresh_token) }
        : {}),
      ...(typeof json.scope === "string" ? { scope: json.scope } : {}),
      expiresAt,
      updatedAt: new Date(),
    })
    .where(eq(mcpOauthTokens.id, row.id));
  await cloudMcpHub.invalidateUserServer(row.userId, server.id);
  return json.access_token;
}

export async function resolveUserMcpBearerToken(
  userId: string,
  server: typeof mcpServers.$inferSelect,
): Promise<string | undefined> {
  if (server.authType === "none") return undefined;
  if (server.authType === "bearer") {
    return server.encryptedSecret ? decryptAtRest(server.encryptedSecret) : undefined;
  }
  const [tokenRow] = await db
    .select()
    .from(mcpOauthTokens)
    .where(
      and(eq(mcpOauthTokens.mcpServerId, server.id), eq(mcpOauthTokens.userId, userId)),
    )
    .limit(1);
  if (!tokenRow) return undefined;
  if (
    tokenRow.expiresAt &&
    tokenRow.expiresAt.getTime() <= Date.now() + TOKEN_REFRESH_SKEW_MS
  ) {
    return refreshOAuthTokenRow(server, tokenRow);
  }
  return decryptAtRest(tokenRow.encryptedAccessToken);
}

export async function listAccessibleMcpServers(
  userId: string,
): Promise<Array<typeof mcpServers.$inferSelect>> {
  const accessCtx = await loadAccessContext(userId);
  const sharedRoles = await listSharedResourceIds(userId, "mcp_server");
  const sharedIds = [...sharedRoles.keys()];
  const conds = [eq(mcpServers.ownerUserId, userId)];
  if (accessCtx.orgIds.length > 0) {
    conds.push(inArray(mcpServers.orgId, accessCtx.orgIds));
  }
  if (sharedIds.length > 0) {
    conds.push(inArray(mcpServers.id, sharedIds));
  }
  return db
    .select()
    .from(mcpServers)
    .where(and(eq(mcpServers.enabled, true), or(...conds)));
}

export async function listUserConnectedOAuthServerIds(
  userId: string,
): Promise<Set<string>> {
  const rows = await db
    .select({ serverId: mcpOauthTokens.mcpServerId })
    .from(mcpOauthTokens)
    .where(eq(mcpOauthTokens.userId, userId));
  return new Set(rows.map((r) => r.serverId));
}
