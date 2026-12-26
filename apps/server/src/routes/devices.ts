import { Hono } from "hono";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ErrorCodes,
  ShareTargetTypeSchema,
  ResourceRoleSchema,
  isReservedCloudTarget,
} from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  devicePairingCodes,
  devices,
  members,
  providerCredentials,
  resourceShares,
  users,
} from "../db/schema.js";
import { generateOpaqueCode, sha256Hex } from "../lib/crypto.js";
import {
  listAccessibleDeviceIds,
  replaceResourceSharesInTx,
  validateResourceShareTargets,
} from "../security/access.js";
import { getServerFingerprint } from "../security/server-identity.js";
import {
  callDeviceTool,
  closeDeviceConnection,
  getDeviceConnections,
  refreshDeviceLocalMcpTools,
  unwrapMcpJsonResult,
  updateLiveDeviceName,
} from "../mcp/device-gateway.js";
import { registerDeviceOAuthRelayState } from "../mcp/oauth.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const deviceRoutes = new Hono();

const pairingSchema = z.object({ deviceName: z.string().optional() }).optional();

const sharedShareSchema = z.object({
  targetType: ShareTargetTypeSchema,
  targetId: z.string().min(1),
  role: ResourceRoleSchema.optional(),
});

const patchDeviceSchema = z.object({
  name: z.string().min(1).max(100).optional(),
  sharedShares: z.array(sharedShareSchema).optional(),
});

function formatOwnerLabel(name?: string | null, email?: string | null): string {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  const local = email?.split("@")[0]?.trim();
  return local || "member";
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; cause?: { code?: unknown } };
  return rec.code === "23505" || rec.cause?.code === "23505";
}

function sanitizeDevice(
  row: typeof devices.$inferSelect,
  opts?: { ownerName?: string | null; isShared?: boolean },
) {
  const online = getDeviceConnections().has(row.id);
  return {
    id: row.id,
    name: row.name,
    platform: row.platform,
    capabilities: row.capabilitiesJson,
    appVersion: row.appVersion,
    lastSeenAt: row.lastSeenAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    online,
    status: online ? "online" : "offline",
    ownerUserId: row.ownerUserId,
    ownerName: opts?.ownerName ?? null,
    isShared: Boolean(opts?.isShared),
  };
}

async function hasCapabilityCredential(userId: string, capability: "voice_realtime" | "fast_decision"): Promise<boolean> {
  const memberRows = await db
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  const orgIds = memberRows.map((row) => row.orgId);
  const conditions = [
    eq(providerCredentials.userId, userId),
    ...(orgIds.length > 0 ? [inArray(providerCredentials.orgId, orgIds)] : []),
  ];
  const rows = await db
    .select({ id: providerCredentials.id })
    .from(providerCredentials)
    .where(and(eq(providerCredentials.capability, capability), or(...conditions)))
    .limit(1);
  return rows.length > 0;
}

deviceRoutes.get("/api/devices", async (c) => {
  try {
    const user = await requireUser(c);
    const accessibleIds = await listAccessibleDeviceIds(user.id);
    const rows =
      accessibleIds.size > 0
        ? await db
            .select({
              device: devices,
              ownerName: users.name,
              ownerEmail: users.email,
            })
            .from(devices)
            .leftJoin(users, eq(devices.ownerUserId, users.id))
            .where(and(inArray(devices.id, [...accessibleIds]), isNull(devices.revokedAt)))
        : [];
    const formatted = rows
      .map(({ device, ownerName, ownerEmail }) =>
        sanitizeDevice(device, {
          ownerName: formatOwnerLabel(ownerName, ownerEmail),
          isShared: device.ownerUserId !== user.id,
        }),
      )
      .sort(
        (a, b) =>
          Number(a.isShared) - Number(b.isShared) ||
          a.name.localeCompare(b.name) ||
          a.id.localeCompare(b.id),
      );
    return c.json({
      devices: formatted,
      serverUrl: config.desktopServerUrl,
      serverFingerprint: await getServerFingerprint(),
      capabilitiesAvailable: {
        voiceRealtime: await hasCapabilityCredential(user.id, "voice_realtime"),
        fastDecision: await hasCapabilityCredential(user.id, "fast_decision"),
      },
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

deviceRoutes.post("/api/devices/pairing-codes", async (c) => {
  try {
    const user = await requireUser(c);
    let body: { deviceName?: string } = {};
    try {
      body = (await c.req.json()) ?? {};
    } catch {
      body = {};
    }
    const parsed = pairingSchema.safeParse(body);
    const code = generateOpaqueCode(8);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    await db.insert(devicePairingCodes).values({
      userId: user.id,
      codeHash: sha256Hex(code),
      deviceName: parsed.success ? parsed.data?.deviceName ?? null : null,
      expiresAt,
    });
    return c.json({
      code,
      expiresAt,
      command: `curl -fsSL ${config.publicBaseUrl}/install.sh | bash -s -- --code ${code}`,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

deviceRoutes.patch("/api/devices/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const body = await parseJsonBody(c, patchDeviceSchema);
    const [device] = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.ownerUserId, user.id)))
      .limit(1);
    if (!device) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Device not found" } }, 404);
    }
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) {
      const trimmedName = body.name.trim();
      if (!trimmedName) {
        return c.json(
          {
            error: {
              code: ErrorCodes.VALIDATION_ERROR,
              message: "Device name cannot be empty",
            },
          },
          422,
        );
      }
      if (isReservedCloudTarget(trimmedName)) {
        return c.json(
          {
            error: {
              code: ErrorCodes.RESERVED_DEVICE_NAME,
              message: "Device name is reserved (server, cloud, sandbox)",
            },
          },
          422,
        );
      }
      const [conflict] = await db
        .select({ id: devices.id })
        .from(devices)
        .where(
          and(
            eq(devices.ownerUserId, user.id),
            ne(devices.id, id),
            isNull(devices.revokedAt),
            sql`lower(${devices.name}) = ${trimmedName.toLowerCase()}`,
          ),
        )
        .limit(1);
      if (conflict) {
        return c.json(
          {
            error: {
              code: ErrorCodes.CONFLICT,
              message: `You already have a device named "${trimmedName}"`,
            },
          },
          409,
        );
      }
      updates.name = trimmedName;
    }
    let validatedShares: Array<{ targetType: "user" | "org" | "org_group"; targetId: string; role?: "viewer" | "editor" | "operator" | "admin" }> | undefined;
    if (body.sharedShares) {
      const validation = await validateResourceShareTargets(user.id, body.sharedShares);
      if (!validation.ok) {
        return c.json(
          { error: { code: ErrorCodes.FORBIDDEN, message: validation.message } },
          403,
        );
      }
      validatedShares = validation.deduped;
    }
    let updated: typeof devices.$inferSelect | undefined;
    try {
      updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(devices)
          .set(updates)
          .where(eq(devices.id, id))
          .returning();
        if (validatedShares) {
          await replaceResourceSharesInTx(tx, {
            actorUserId: user.id,
            ownerUserId: device.ownerUserId,
            resourceType: "device",
            resourceId: id,
            shares: validatedShares,
            defaultRole: "operator",
          });
        }
        return row;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        return c.json(
          {
            error: {
              code: ErrorCodes.CONFLICT,
              message: "A device with this name already exists",
            },
          },
          409,
        );
      }
      throw error;
    }
    if (updated && body.name !== undefined) {
      updateLiveDeviceName(id, updated.name);
    }
    return c.json(
      sanitizeDevice(updated!, {
        ownerName: formatOwnerLabel(user.name, user.email),
        isShared: false,
      }),
    );
  } catch (error) {
    return handleRouteError(c, error);
  }
});

const localMcpUpsertSchema = z.object({
  name: z.string().trim().min(1).max(64),
  transport: z.enum(["stdio", "http", "sse"]),
  command: z.string().min(1).optional(),
  args: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  url: z.string().url().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  oauth: z.boolean().optional(),
  disabled: z.boolean().optional(),
});

function parseMcpToolJson(raw: unknown): Record<string, unknown> {
  return unwrapMcpJsonResult(raw);
}

deviceRoutes.get("/api/devices/:id/local-mcp", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [device] = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), isNull(devices.revokedAt)))
      .limit(1);
    if (!device) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Device not found" } }, 404);
    }
    if (device.ownerUserId !== user.id) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Only the device owner can view local MCP servers" } }, 403);
    }
    if (!getDeviceConnections().has(id)) {
      return c.json({ error: { code: ErrorCodes.CONFLICT, message: "Device is offline" } }, 409);
    }
    const raw = await callDeviceTool(id, "local_mcp_list", {});
    return c.json(parseMcpToolJson(raw));
  } catch (error) {
    return handleRouteError(c, error);
  }
});

deviceRoutes.put("/api/devices/:id/local-mcp", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [device] = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), isNull(devices.revokedAt)))
      .limit(1);
    if (!device) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Device not found" } }, 404);
    }
    if (device.ownerUserId !== user.id) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Only the device owner can configure local MCP servers" } }, 403);
    }
    if (!getDeviceConnections().has(id)) {
      return c.json({ error: { code: ErrorCodes.CONFLICT, message: "Device is offline" } }, 409);
    }
    const body = await parseJsonBody(c, localMcpUpsertSchema);
    const raw = await callDeviceTool(id, "local_mcp_upsert", body);
    const parsed = parseMcpToolJson(raw);
    if (parsed.ok === false || (raw as { isError?: boolean })?.isError) {
      return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: String((raw as { content?: Array<{ text?: string }> })?.content?.[0]?.text ?? "Failed to update local MCP server") } }, 400);
    }
    await refreshDeviceLocalMcpTools(id);
    return c.json(parsed);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

deviceRoutes.post("/api/devices/:id/local-mcp/:name/oauth/start", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const name = c.req.param("name");
    const [device] = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), isNull(devices.revokedAt)))
      .limit(1);
    if (!device) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Device not found" } }, 404);
    }
    if (device.ownerUserId !== user.id) {
      return c.json(
        { error: { code: ErrorCodes.FORBIDDEN, message: "Only the device owner can authorize local MCP servers" } },
        403,
      );
    }
    if (!getDeviceConnections().has(id)) {
      return c.json({ error: { code: ErrorCodes.CONFLICT, message: "Device is offline" } }, 409);
    }
    const redirectUrl = `${config.publicBaseUrl.replace(/\/+$/, "")}/api/mcp/oauth/callback`;
    const { state, ttlMs } = await registerDeviceOAuthRelayState({
      userId: user.id,
      deviceId: id,
      serverName: name,
      redirectUri: redirectUrl,
    });
    const raw = await callDeviceTool(id, "local_mcp_oauth_start", {
      name,
      redirectUrl,
      state,
      ttlMs,
    });
    const parsed = parseMcpToolJson(raw);
    if (parsed.status === "connected") {
      await refreshDeviceLocalMcpTools(id);
    }
    if (parsed.ok === false || (raw as { isError?: boolean })?.isError) {
      return c.json(
        {
          error: {
            code: ErrorCodes.VALIDATION_ERROR,
            message: String(parsed.error ?? "Failed to start local MCP OAuth"),
          },
        },
        400,
      );
    }
    return c.json(parsed);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

deviceRoutes.delete("/api/devices/:id/local-mcp/:name", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const name = c.req.param("name");
    const [device] = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), isNull(devices.revokedAt)))
      .limit(1);
    if (!device) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Device not found" } }, 404);
    }
    if (device.ownerUserId !== user.id) {
      return c.json({ error: { code: ErrorCodes.FORBIDDEN, message: "Only the device owner can remove local MCP servers" } }, 403);
    }
    if (!getDeviceConnections().has(id)) {
      return c.json({ error: { code: ErrorCodes.CONFLICT, message: "Device is offline" } }, 409);
    }
    const raw = await callDeviceTool(id, "local_mcp_remove", { name });
    const parsed = parseMcpToolJson(raw);
    await refreshDeviceLocalMcpTools(id);
    return c.json(parsed);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

deviceRoutes.delete("/api/devices/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [device] = await db
      .select()
      .from(devices)
      .where(and(eq(devices.id, id), eq(devices.ownerUserId, user.id)))
      .limit(1);
    if (!device) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Device not found" } }, 404);
    }
    await db
      .update(devices)
      .set({
        revokedAt: new Date(),
        deviceTokenHash: sha256Hex(`revoked:${id}:${Date.now()}`),
        updatedAt: new Date(),
      })
      .where(eq(devices.id, id));
    closeDeviceConnection(id, 4001, "device_revoked");
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
