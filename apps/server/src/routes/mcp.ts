import { Hono } from "hono";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { members, mcpServers } from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { assertSafeOutboundUrl } from "../lib/safe-fetch.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import {
  listUserConnectedOAuthServerIds,
  routeMcpOAuthCallback,
  startMcpOAuth,
} from "../mcp/oauth.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";
import {
  getOrgRole,
  listSharedResourceIds,
  requireOrgMember,
  resolveResourceRole,
} from "../security/access.js";

export const mcpRoutes = new Hono();

const createServerSchema = z.object({
  name: z.string().min(1).max(120),
  url: z.string().url(),
  transport: z.enum(["http", "sse"]),
  authType: z.enum(["none", "bearer", "oauth"]),
  secret: z.string().optional(),
  clientId: z.string().trim().min(1).max(256).optional(),
  clientSecret: z.string().trim().min(1).max(512).optional(),
  orgId: z.string().optional(),
});

function sanitizeServer(
  row: typeof mcpServers.$inferSelect,
  connectedOAuthIds?: Set<string>,
  extra?: { isShared?: boolean; shareRole?: string },
) {
  const meta = (row.oauthMetadataJson ?? {}) as { clientId?: unknown };
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    transport: row.transport,
    authType: row.authType,
    hasSecret: Boolean(row.encryptedSecret),
    oauthConnected: row.authType === "oauth" ? Boolean(connectedOAuthIds?.has(row.id)) : undefined,
    hasClientId: typeof meta.clientId === "string" && meta.clientId.length > 0,
    orgId: row.orgId,
    userId: row.ownerUserId,
    enabled: row.enabled,
    ...(extra?.isShared ? { isShared: true, shareRole: extra.shareRole } : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

mcpRoutes.get("/api/mcp/servers", async (c) => {
  try {
    const user = await requireUser(c);
    const scope = c.req.query("scope") ?? "personal";
    const connectedIds = await listUserConnectedOAuthServerIds(user.id);
    if (scope === "personal") {
      const ownRows = await db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.ownerUserId, user.id));
      const sharedRoles = await listSharedResourceIds(user.id, "mcp_server");
      const ownIds = new Set(ownRows.map((r) => r.id));
      const extraIds = [...sharedRoles.keys()].filter((id) => !ownIds.has(id));
      const sharedRows =
        extraIds.length > 0
          ? await db.select().from(mcpServers).where(inArray(mcpServers.id, extraIds))
          : [];
      return c.json({
        servers: [
          ...ownRows.map((r) => sanitizeServer(r, connectedIds)),
          ...sharedRows.map((r) =>
            sanitizeServer(r, connectedIds, {
              isShared: true,
              shareRole: sharedRoles.get(r.id) ?? "viewer",
            }),
          ),
        ],
      });
    }
    if (!(await requireOrgMember(user.id, scope))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member of that organization" } }, 403);
    }
    const rows = await db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.orgId, scope));
    return c.json({ servers: rows.map((r) => sanitizeServer(r, connectedIds)) });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

mcpRoutes.post("/api/mcp/servers", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, createServerSchema);
    assertSafeOutboundUrl(body.url);
    if (body.orgId && !(await requireOrgMember(user.id, body.orgId))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member of that organization" } }, 403);
    }
    const oauthMetadataJson =
      body.authType === "oauth" && (body.clientId || body.clientSecret)
        ? {
            ...(body.clientId ? { clientId: body.clientId } : {}),
            ...(body.clientSecret
              ? { encryptedClientSecret: encryptAtRest(body.clientSecret) }
              : {}),
          }
        : null;
    const [created] = await db
      .insert(mcpServers)
      .values({
        ownerUserId: body.orgId ? null : user.id,
        orgId: body.orgId ?? null,
        name: body.name,
        url: body.url,
        transport: body.transport,
        authType: body.authType,
        oauthMetadataJson,
        encryptedSecret:
          body.authType === "none" || body.authType === "oauth" || !body.secret
            ? null
            : encryptAtRest(body.secret),
      })
      .returning();
    return c.json(sanitizeServer(created!, new Set()), 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

mcpRoutes.post("/api/mcp/:id/oauth/start", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [server] = await db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.id, id))
      .limit(1);
    if (!server) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "MCP server not found" } }, 404);
    }
    const role = await resolveResourceRole(user.id, "mcp_server", server.id);
    if (!role) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "MCP server not accessible" } }, 403);
    }
    if (server.authType !== "oauth") {
      return c.json(
        { error: { code: ErrorCodes.VALIDATION_ERROR, message: "MCP server does not use OAuth authentication" } },
        400,
      );
    }
    const orgRole = server.orgId ? await getOrgRole(user.id, server.orgId) : null;
    const canConfigureMetadata =
      server.ownerUserId === user.id || orgRole === "owner" || orgRole === "admin";
    const redirectUri = `${config.publicBaseUrl.replace(/\/+$/, "")}/api/mcp/oauth/callback`;
    const { authorizeUrl } = await startMcpOAuth({
      userId: user.id,
      server,
      redirectUri,
      allowMetadataUpdate: canConfigureMetadata,
    });
    return c.json({ authorizeUrl });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

mcpRoutes.get("/api/mcp/oauth/callback", async (c) => {
  const base = config.publicBaseUrl.replace(/\/+$/, "");
  let user;
  try {
    user = await requireUser(c);
  } catch {
    const reqUrl = new URL(c.req.url);
    const nextPath = `/api/mcp/oauth/callback${reqUrl.search}`;
    return c.redirect(`${base}/auth?next=${encodeURIComponent(nextPath)}`, 302);
  }
  try {
    const state = c.req.query("state") ?? "";
    const code = c.req.query("code") ?? "";
    const oauthErr = c.req.query("error");
    if (oauthErr) {
      return c.redirect(`${base}/mcp?oauth=error&reason=${encodeURIComponent(oauthErr)}`, 302);
    }
    if (!state || !code) {
      return c.redirect(`${base}/mcp?oauth=error&reason=missing_params`, 302);
    }
    const outcome = await routeMcpOAuthCallback({
      userId: user.id,
      state,
      code,
    });
    if (outcome.kind === "device_offline") {
      return c.html(
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>helloovo</title><style>body{background:#0b0f12;color:#f8fafc;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0}main{max-width:460px;padding:28px;border-radius:14px;border:1px solid #243038;background:#10161a}h1{margin:0 0 10px;font-size:18px;color:#f59e0b}p{margin:0;color:#9fb0bb;line-height:1.55;font-size:13px}</style></head><body><main><h1>Device offline</h1><p>The target device went offline before authorization could finish for "${outcome.serverName.replace(/[<>&"']/g, "")}". Bring the device back online and restart authorization from Devices.</p></main></body></html>`,
        503,
      );
    }
    if (outcome.kind === "device") {
      return c.redirect(
        `${base}/devices?oauth=connected&device=${encodeURIComponent(outcome.deviceId)}&server=${encodeURIComponent(outcome.serverName)}`,
        302,
      );
    }
    return c.redirect(`${base}/mcp?oauth=connected&server=${encodeURIComponent(outcome.serverId)}`, 302);
  } catch (error) {
    const msg = error instanceof Error ? error.message : "oauth_failed";
    return c.redirect(`${base}/mcp?oauth=error&reason=${encodeURIComponent(msg.slice(0, 120))}`, 302);
  }
});

mcpRoutes.delete("/api/mcp/servers/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [row] = await db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.id, id))
      .limit(1);
    if (!row) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "MCP server not found" } }, 404);
    }
    if (row.ownerUserId !== user.id) {
      if (!row.orgId) {
        return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Forbidden" } }, 403);
      }
      const [member] = await db
        .select({ role: members.role })
        .from(members)
        .where(and(eq(members.userId, user.id), eq(members.organizationId, row.orgId)))
        .limit(1);
      if (!member || !["owner", "admin"].includes(member.role)) {
        return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Organization admin required" } }, 403);
      }
    }
    await db.delete(mcpServers).where(eq(mcpServers.id, id));
    await cloudMcpHub.invalidateServer(id);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
