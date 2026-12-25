import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { members, mcpServers } from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { assertSafeOutboundUrl } from "../lib/safe-fetch.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const mcpRoutes = new Hono();

const createServerSchema = z.object({
  name: z.string().min(1).max(120),
  url: z.string().url(),
  transport: z.enum(["http", "sse"]),
  authType: z.enum(["none", "bearer", "oauth"]),
  secret: z.string().optional(),
  orgId: z.string().optional(),
});

function sanitizeServer(row: typeof mcpServers.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    url: row.url,
    transport: row.transport,
    authType: row.authType,
    hasSecret: Boolean(row.encryptedSecret),
    orgId: row.orgId,
    userId: row.ownerUserId,
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function requireOrgMember(userId: string, orgId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, orgId)))
    .limit(1);
  return Boolean(row);
}

mcpRoutes.get("/api/mcp/servers", async (c) => {
  try {
    const user = await requireUser(c);
    const scope = c.req.query("scope") ?? "personal";
    if (scope === "personal") {
      const rows = await db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.ownerUserId, user.id));
      return c.json({ servers: rows.map(sanitizeServer) });
    }
    if (!(await requireOrgMember(user.id, scope))) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Not a member of that organization" } }, 403);
    }
    const rows = await db
      .select()
      .from(mcpServers)
      .where(eq(mcpServers.orgId, scope));
    return c.json({ servers: rows.map(sanitizeServer) });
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
    const [created] = await db
      .insert(mcpServers)
      .values({
        ownerUserId: body.orgId ? null : user.id,
        orgId: body.orgId ?? null,
        name: body.name,
        url: body.url,
        transport: body.transport,
        authType: body.authType,
        encryptedSecret:
          body.authType === "none" || !body.secret
            ? null
            : encryptAtRest(body.secret),
      })
      .returning();
    return c.json(sanitizeServer(created!), 201);
  } catch (error) {
    return handleRouteError(c, error);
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
