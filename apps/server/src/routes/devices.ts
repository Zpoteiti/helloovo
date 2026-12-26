import { Hono } from "hono";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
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
} from "../db/schema.js";
import { generateOpaqueCode, sha256Hex } from "../lib/crypto.js";
import { getServerFingerprint } from "../security/server-identity.js";
import { closeDeviceConnection, getDeviceConnections } from "../mcp/device-gateway.js";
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

function sanitizeDevice(row: typeof devices.$inferSelect) {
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
    const rows = await db
      .select()
      .from(devices)
      .where(and(eq(devices.ownerUserId, user.id), isNull(devices.revokedAt)));
    return c.json({
      devices: rows.map(sanitizeDevice),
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
    if (body.name !== undefined && isReservedCloudTarget(body.name)) {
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
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name;
    const [updated] = await db
      .update(devices)
      .set(updates)
      .where(eq(devices.id, id))
      .returning();
    if (body.sharedShares) {
      await db
        .delete(resourceShares)
        .where(
          and(
            eq(resourceShares.resourceType, "device"),
            eq(resourceShares.resourceId, id),
          ),
        );
      for (const share of body.sharedShares) {
        await db.insert(resourceShares).values({
          resourceType: "device",
          resourceId: id,
          ownerUserId: user.id,
          targetType: share.targetType,
          targetId: share.targetId,
          role: share.role ?? "operator",
          createdByUserId: user.id,
        });
      }
    }
    return c.json(sanitizeDevice(updated!));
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
    closeDeviceConnection(id);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
