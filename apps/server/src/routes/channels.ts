import { Hono } from "hono";
import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes, GroupPolicySchema } from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  channelConnections,
  channelConversationBindings,
  channelIdentities,
  conversations,
  members,
  organizations,
  type ChannelConnection as ChannelConnectionRow,
} from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { consumeBindTokenNonce, verifyBindToken } from "../channels/bind-token.js";
import { channelManager } from "../channels/manager.js";
import {
  decryptConnectionCredentials,
  wechatQrManager,
} from "../channels/adapters/wechat-ilink.js";
import {
  isChannelKind,
  requiredCredentialsForKind,
  sanitizeErrorMessage,
  type ChannelKind,
} from "../channels/types.js";
import {
  ApiHttpError,
  handleRouteError,
  parseJsonBody,
  requireUser,
} from "./helpers.js";

export const channelRoutes = new Hono();

const credentialsSchema = z.record(z.string(), z.unknown());

const channelConfigSchema = z.object({
  groupPolicy: GroupPolicySchema.optional(),
  cooldownSeconds: z.number().int().min(0).max(3600).optional(),
  smartAutoCooldownSeconds: z.number().int().min(0).max(3600).optional(),
  bindHintCooldownSeconds: z.number().int().min(0).max(86400).optional(),
  botUsername: z.string().max(120).optional(),
  botUserId: z.string().max(120).optional(),
});

const createOrgChannelSchema = z.object({
  channelType: z.enum(["discord", "telegram", "slack", "wecom"]),
  name: z.string().min(1).max(120),
  credentials: credentialsSchema,
  config: channelConfigSchema.optional(),
});

const updateOrgChannelSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  credentials: credentialsSchema.optional(),
  config: channelConfigSchema.optional(),
});

const bindingPatchSchema = z.object({
  groupPolicy: GroupPolicySchema.optional(),
  cooldownSeconds: z.number().int().min(0).max(3600).optional(),
  smartAutoCooldownSeconds: z.number().int().min(0).max(3600).optional(),
});

const createPersonalChannelSchema = z.object({
  channelType: z.enum(["wechat_ilink"]).default("wechat_ilink"),
  name: z.string().min(1).max(120).optional(),
});

const bindConfirmSchema = z.object({
  token: z.string().min(1),
});

const SECRET_CONFIG_KEY_RE =
  /(token|secret|password|api[_-]?key|credential|authorization|private[_-]?key)/i;

export function sanitizeChannelConfig(
  raw: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!raw) return out;
  for (const [key, value] of Object.entries(raw)) {
    if (SECRET_CONFIG_KEY_RE.test(key)) continue;
    out[key] = value;
  }
  return out;
}

function sanitizeConnection(row: ChannelConnectionRow) {
  return {
    id: row.id,
    userId: row.userId,
    orgId: row.orgId,
    channelType: row.channelType,
    name: row.name,
    status: row.status,
    config: sanitizeChannelConfig(row.configJson),
    hasCredentials: Boolean(row.encryptedCredentials),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

async function requireOrgAdmin(
  userId: string,
  orgId: string,
): Promise<string> {
  const [row] = await db
    .select({ role: members.role })
    .from(members)
    .where(
      and(eq(members.userId, userId), eq(members.organizationId, orgId)),
    )
    .limit(1);
  if (!row || !["owner", "admin"].includes(row.role)) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Organization admin or owner access required",
    );
  }
  return row.role;
}

function normalizeCredentials(
  kind: ChannelKind,
  credentials: Record<string, unknown>,
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...credentials };
  if (kind === "wecom" && !next.secret && next.bot_secret) {
    next.secret = next.bot_secret;
  }
  return next;
}

function assertRequiredCredentials(
  kind: ChannelKind,
  credentials: Record<string, unknown>,
): void {
  const missing = requiredCredentialsForKind(kind).filter((key) => {
    const value = credentials[key];
    return typeof value !== "string" || !value.trim();
  });
  if (missing.length > 0) {
    throw new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      `Missing required credentials for ${kind}: ${missing.join(", ")}`,
    );
  }
}

function defaultConfig(
  input: z.infer<typeof channelConfigSchema> | undefined,
): Record<string, unknown> {
  const cooldown = input?.cooldownSeconds ?? 60;
  return {
    ...(input ?? {}),
    groupPolicy: input?.groupPolicy ?? "mention_only",
    cooldownSeconds: cooldown,
    smartAutoCooldownSeconds: input?.smartAutoCooldownSeconds ?? cooldown,
    bindHintCooldownSeconds: input?.bindHintCooldownSeconds ?? 300,
  };
}

// ── Org-level channels (admin/owner only) ────────────────────────────────

channelRoutes.get("/api/orgs/:orgId/channels", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("orgId");
    await requireOrgAdmin(user.id, orgId);
    const rows = await db
      .select()
      .from(channelConnections)
      .where(eq(channelConnections.orgId, orgId))
      .orderBy(desc(channelConnections.createdAt));
    const bindings = await db
      .select()
      .from(channelConversationBindings)
      .where(eq(channelConversationBindings.orgId, orgId))
      .orderBy(desc(channelConversationBindings.createdAt));
    const conversationIds = bindings.map((binding) => binding.conversationId);
    const conversationRows =
      conversationIds.length > 0
        ? await db
            .select({
              id: conversations.id,
              title: conversations.title,
            })
            .from(conversations)
            .where(inArray(conversations.id, conversationIds))
        : [];
    const titleMap = new Map(conversationRows.map((row) => [row.id, row.title]));
    const connectionMap = new Map(rows.map((row) => [row.id, row]));
    return c.json({
      channels: rows.map(sanitizeConnection),
      bindings: bindings.map((binding) => {
        const connection = connectionMap.get(binding.channelConnectionId);
        const cfg = sanitizeChannelConfig(connection?.configJson ?? {});
        return {
          id: binding.id,
          conversationId: binding.conversationId,
          conversationTitle: titleMap.get(binding.conversationId) ?? null,
          channelConnectionId: binding.channelConnectionId,
          channelType: binding.channelType,
          platformConversationId: binding.platformConversationId,
          orgId: binding.orgId,
          groupPolicy: binding.groupPolicy,
          cooldownSeconds:
            cfg.smartAutoCooldownSeconds ?? cfg.cooldownSeconds ?? 60,
          createdAt: binding.createdAt,
          updatedAt: binding.updatedAt,
        };
      }),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.post("/api/orgs/:orgId/channels", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("orgId");
    await requireOrgAdmin(user.id, orgId);
    const body = await parseJsonBody(c, createOrgChannelSchema);
    const credentials = normalizeCredentials(body.channelType, body.credentials);
    assertRequiredCredentials(body.channelType, credentials);
    const cfg = defaultConfig(body.config);
    const [created] = await db
      .insert(channelConnections)
      .values({
        userId: user.id,
        orgId,
        channelType: body.channelType,
        name: body.name.trim(),
        status: "disconnected",
        configJson: cfg,
        encryptedCredentials: encryptAtRest(JSON.stringify(credentials)),
      })
      .returning();
    void channelManager.refreshConnection(created!.id);
    return c.json(sanitizeConnection(created!), 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.patch("/api/orgs/:orgId/channels/:connectionId", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("orgId");
    const connectionId = c.req.param("connectionId");
    await requireOrgAdmin(user.id, orgId);
    const [row] = await db
      .select()
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.id, connectionId),
          eq(channelConnections.orgId, orgId),
        ),
      )
      .limit(1);
    if (!row) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Channel connection not found");
    }
    const body = await parseJsonBody(c, updateOrgChannelSchema);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name.trim();
    if (!isChannelKind(row.channelType)) {
      throw new ApiHttpError(
        400,
        ErrorCodes.VALIDATION_ERROR,
        "Unsupported channel type",
      );
    }
    if (body.credentials !== undefined) {
      const existing = decryptConnectionCredentials(row.encryptedCredentials);
      const merged = normalizeCredentials(row.channelType, {
        ...existing,
        ...body.credentials,
      });
      assertRequiredCredentials(row.channelType, merged);
      updates.encryptedCredentials = encryptAtRest(JSON.stringify(merged));
    }
    let nextConfig = row.configJson ?? {};
    if (body.config !== undefined) {
      nextConfig = { ...nextConfig, ...body.config };
      updates.configJson = nextConfig;
      if (body.config.groupPolicy) {
        await db
          .update(channelConversationBindings)
          .set({
            groupPolicy: body.config.groupPolicy,
            updatedAt: new Date(),
          })
          .where(
            eq(channelConversationBindings.channelConnectionId, connectionId),
          );
      }
    }
    const [updated] = await db
      .update(channelConnections)
      .set(updates)
      .where(eq(channelConnections.id, connectionId))
      .returning();
    void channelManager.refreshConnection(connectionId);
    return c.json(sanitizeConnection(updated!));
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.delete("/api/orgs/:orgId/channels/:connectionId", async (c) => {
  try {
    const user = await requireUser(c);
    const orgId = c.req.param("orgId");
    const connectionId = c.req.param("connectionId");
    await requireOrgAdmin(user.id, orgId);
    const [row] = await db
      .select({ id: channelConnections.id })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.id, connectionId),
          eq(channelConnections.orgId, orgId),
        ),
      )
      .limit(1);
    if (!row) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Channel connection not found");
    }
    await channelManager.stopConnection(connectionId);
    await db
      .delete(channelConnections)
      .where(eq(channelConnections.id, connectionId));
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

async function patchBindingPolicy(
  c: Parameters<typeof handleRouteError>[0],
  orgId: string,
  bindingId: string,
  expectedConnectionId?: string,
): Promise<Response> {
  const user = await requireUser(c);
  await requireOrgAdmin(user.id, orgId);
  const [binding] = await db
    .select()
    .from(channelConversationBindings)
    .where(eq(channelConversationBindings.id, bindingId))
    .limit(1);
  if (
    !binding ||
    (expectedConnectionId &&
      binding.channelConnectionId !== expectedConnectionId)
  ) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Channel binding not found");
  }
  const [connection] = await db
    .select()
    .from(channelConnections)
    .where(eq(channelConnections.id, binding.channelConnectionId))
    .limit(1);
  if (!connection || connection.orgId !== orgId) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Channel binding not found");
  }
  const body = await parseJsonBody(c, bindingPatchSchema);
  const bindingUpdates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.groupPolicy !== undefined) {
    bindingUpdates.groupPolicy = body.groupPolicy;
  }
  const [updatedBinding] = await db
    .update(channelConversationBindings)
    .set(bindingUpdates)
    .where(eq(channelConversationBindings.id, bindingId))
    .returning();
  let nextConfig = connection.configJson ?? {};
  if (
    body.cooldownSeconds !== undefined ||
    body.smartAutoCooldownSeconds !== undefined
  ) {
    nextConfig = {
      ...nextConfig,
      ...(body.cooldownSeconds !== undefined
        ? { cooldownSeconds: body.cooldownSeconds }
        : {}),
      ...(body.smartAutoCooldownSeconds !== undefined
        ? { smartAutoCooldownSeconds: body.smartAutoCooldownSeconds }
        : {}),
    };
    await db
      .update(channelConnections)
      .set({ configJson: nextConfig, updatedAt: new Date() })
      .where(eq(channelConnections.id, connection.id));
  }
  return c.json({
    ok: true,
    binding: updatedBinding,
    config: sanitizeChannelConfig(nextConfig),
  });
}

channelRoutes.patch(
  "/api/orgs/:orgId/channels/:connectionId/bindings/:bindingId",
  async (c) => {
    try {
      const orgId = c.req.param("orgId");
      const connectionId = c.req.param("connectionId");
      const bindingId = c.req.param("bindingId");
      return await patchBindingPolicy(c, orgId, bindingId, connectionId);
    } catch (error) {
      return handleRouteError(c, error);
    }
  },
);

channelRoutes.patch(
  "/api/orgs/:orgId/channel-bindings/:bindingId",
  async (c) => {
    try {
      const orgId = c.req.param("orgId");
      const bindingId = c.req.param("bindingId");
      return await patchBindingPolicy(c, orgId, bindingId);
    } catch (error) {
      return handleRouteError(c, error);
    }
  },
);

// ── Personal-level channels (WeChat iLink 1:1) ───────────────────────────

channelRoutes.get("/api/channels/personal", async (c) => {
  try {
    const user = await requireUser(c);
    const connections = await db
      .select()
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.userId, user.id),
          isNull(channelConnections.orgId),
        ),
      )
      .orderBy(desc(channelConnections.createdAt));
    const connectionIds = connections.map((row) => row.id);
    const identityConditions = [eq(channelIdentities.userId, user.id)];
    if (connectionIds.length > 0) {
      identityConditions.push(
        inArray(channelIdentities.channelConnectionId, connectionIds),
      );
    }
    const identities = await db
      .select()
      .from(channelIdentities)
      .where(or(...identityConditions))
      .orderBy(desc(channelIdentities.updatedAt));
    const allConnectionIds = Array.from(
      new Set([
        ...connectionIds,
        ...identities.map((row) => row.channelConnectionId),
      ]),
    );
    const allConnections =
      allConnectionIds.length > 0
        ? await db
            .select()
            .from(channelConnections)
            .where(inArray(channelConnections.id, allConnectionIds))
        : [];
    const connectionMap = new Map(
      allConnections.map((row) => [row.id, row]),
    );
    return c.json({
      connections: connections.map(sanitizeConnection),
      identities: identities.map((identity) => {
        const connection = connectionMap.get(identity.channelConnectionId);
        return {
          id: identity.id,
          channelConnectionId: identity.channelConnectionId,
          channelType: connection?.channelType ?? null,
          connectionName: connection?.name ?? null,
          platformUserId: identity.platformUserId,
          displayName: identity.displayName,
          userId: identity.userId,
          linked: Boolean(identity.userId),
          createdAt: identity.createdAt,
          updatedAt: identity.updatedAt,
        };
      }),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.post("/api/channels/personal", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, createPersonalChannelSchema);
    const [existing] = await db
      .select()
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.userId, user.id),
          eq(channelConnections.channelType, body.channelType),
          isNull(channelConnections.orgId),
        ),
      )
      .orderBy(desc(channelConnections.createdAt))
      .limit(1);
    if (existing) {
      return c.json(sanitizeConnection(existing));
    }
    const [created] = await db
      .insert(channelConnections)
      .values({
        userId: user.id,
        orgId: null,
        channelType: body.channelType,
        name: body.name?.trim() || "Personal WeChat",
        status: "disconnected",
        configJson: {},
        encryptedCredentials: null,
      })
      .returning();
    return c.json(sanitizeConnection(created!), 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.delete("/api/channels/personal/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [row] = await db
      .select()
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.id, id),
          eq(channelConnections.userId, user.id),
          isNull(channelConnections.orgId),
        ),
      )
      .limit(1);
    if (!row) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Personal channel not found");
    }
    await channelManager.stopConnection(id);
    wechatQrManager.clearSessionsForUser(user.id);
    await db.delete(channelConnections).where(eq(channelConnections.id, id));
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.post("/api/channels/wechat/qr", async (c) => {
  try {
    const user = await requireUser(c);
    try {
      const result = await wechatQrManager.startQr(user.id);
      return c.json(result);
    } catch (error) {
      throw new ApiHttpError(
        502,
        ErrorCodes.INTERNAL_ERROR,
        `Failed to start WeChat QR login: ${sanitizeErrorMessage(error)}`,
      );
    }
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.get("/api/channels/wechat/qr/:sessionId", async (c) => {
  try {
    const user = await requireUser(c);
    const sessionId = c.req.param("sessionId");
    let result: Awaited<ReturnType<typeof wechatQrManager.pollQr>>;
    try {
      result = await wechatQrManager.pollQr(user.id, sessionId);
    } catch (error) {
      throw new ApiHttpError(
        502,
        ErrorCodes.INTERNAL_ERROR,
        `Failed to poll WeChat QR login: ${sanitizeErrorMessage(error)}`,
      );
    }
    if (result.status === "not_found") {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "QR session not found");
    }
    if (result.status === "confirmed" && result.connectionId) {
      void channelManager.refreshConnection(result.connectionId);
    }
    return c.json({
      status: result.status,
      connectionId: result.connectionId ?? null,
      connection: result.connection
        ? {
            ...result.connection,
            config: sanitizeChannelConfig(result.connection.configJson),
          }
        : null,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

// ── Signed bind confirmation (Web) ───────────────────────────────────────

function requireValidBindToken(token: string) {
  const verified = verifyBindToken(token, {
    secret: config.betterAuthSecret,
  });
  if (!verified.valid || !verified.payload) {
    throw new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      verified.reason === "expired"
        ? "This bind link has expired. DM the bot /bind for a new link."
        : "Invalid bind token",
    );
  }
  return verified.payload;
}

async function assertCanBindChannelConnection(
  userId: string,
  connection: ChannelConnectionRow,
  payloadOrgId?: string | null,
): Promise<void> {
  const requiredOrgId = connection.orgId ?? payloadOrgId ?? null;
  if (requiredOrgId) {
    const [member] = await db
      .select({ id: members.id })
      .from(members)
      .where(
        and(
          eq(members.userId, userId),
          eq(members.organizationId, requiredOrgId),
        ),
      )
      .limit(1);
    if (!member) {
      throw new ApiHttpError(
        403,
        ErrorCodes.FORBIDDEN,
        "You must be a member of this organization to bind this channel",
      );
    }
    return;
  }
  if (connection.userId !== userId) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Only the owner of this personal channel may bind it",
    );
  }
}

channelRoutes.get("/api/channels/bind", async (c) => {
  try {
    const user = await requireUser(c);
    const token = c.req.query("token") ?? "";
    const payload = requireValidBindToken(token);
    const [connection] = await db
      .select()
      .from(channelConnections)
      .where(eq(channelConnections.id, payload.connectionId))
      .limit(1);
    if (!connection) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Channel connection not found");
    }
    await assertCanBindChannelConnection(user.id, connection, payload.orgId);
    let orgName: string | null = null;
    if (payload.orgId) {
      const [org] = await db
        .select({ name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, payload.orgId))
        .limit(1);
      orgName = org?.name ?? null;
    }
    return c.json({
      valid: true,
      channelConnectionId: connection.id,
      channelType: payload.channelType ?? connection.channelType,
      connectionName: connection.name,
      orgId: payload.orgId ?? connection.orgId,
      orgName,
      platformUserId: payload.platformUserId,
      displayName: payload.displayName ?? null,
      expiresAt: new Date(payload.exp * 1000).toISOString(),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

channelRoutes.post("/api/channels/bind", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, bindConfirmSchema);
    const payload = requireValidBindToken(body.token);
    const [connection] = await db
      .select()
      .from(channelConnections)
      .where(eq(channelConnections.id, payload.connectionId))
      .limit(1);
    if (!connection) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Channel connection not found");
    }
    await assertCanBindChannelConnection(user.id, connection, payload.orgId);
    const [existing] = await db
      .select()
      .from(channelIdentities)
      .where(
        and(
          eq(channelIdentities.channelConnectionId, connection.id),
          eq(channelIdentities.platformUserId, payload.platformUserId),
        ),
      )
      .limit(1);
    if (existing && existing.userId !== user.id) {
      throw new ApiHttpError(
        409,
        ErrorCodes.CONFLICT,
        "This platform identity is already linked to another user",
      );
    }
    if (!consumeBindTokenNonce(payload.nonce, payload.exp)) {
      throw new ApiHttpError(
        409,
        ErrorCodes.CONFLICT,
        "Bind link has already been used",
      );
    }
    if (existing) {
      await db
        .update(channelIdentities)
        .set({
          userId: user.id,
          displayName:
            payload.displayName ?? existing.displayName ?? null,
          metadataJson: {
            ...(existing.metadataJson ?? {}),
            linkedAt: new Date().toISOString(),
            linkedVia: "bind_token",
          },
          updatedAt: new Date(),
        })
        .where(eq(channelIdentities.id, existing.id));
    } else {
      await db.insert(channelIdentities).values({
        channelConnectionId: connection.id,
        platformUserId: payload.platformUserId,
        displayName: payload.displayName ?? null,
        userId: user.id,
        metadataJson: {
          linkedAt: new Date().toISOString(),
          linkedVia: "bind_token",
        },
      });
    }
    return c.json({
      ok: true,
      channelConnectionId: connection.id,
      channelType: payload.channelType ?? connection.channelType,
      platformUserId: payload.platformUserId,
      orgId: payload.orgId ?? connection.orgId,
      linkedUserId: user.id,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
