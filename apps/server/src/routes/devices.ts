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
  orgGroups,
  organizations,
  providerCredentials,
  resourceShares,
  users,
} from "../db/schema.js";
import { generateOpaqueCode, sha256Hex } from "../lib/crypto.js";
import { listAccessibleDeviceIds, requireOrgMember } from "../security/access.js";
import { getServerFingerprint } from "../security/server-identity.js";
import {
  closeDeviceConnection,
  getDeviceConnections,
  updateLiveDeviceName,
} from "../mcp/device-gateway.js";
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
    const dedupedShares = body.sharedShares
      ? [
          ...new Map(
            body.sharedShares.map((share) => [`${share.targetType}:${share.targetId}`, share]),
          ).values(),
        ]
      : undefined;
    if (dedupedShares) {
      let callerOrgIds: Set<string> | null = null;
      for (const share of dedupedShares) {
        if (share.targetType === "org") {
          const [org] = await db
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, share.targetId))
            .limit(1);
          if (!org || !(await requireOrgMember(user.id, share.targetId))) {
            return c.json(
              {
                error: {
                  code: ErrorCodes.FORBIDDEN,
                  message: `Invalid or inaccessible organization share target: ${share.targetId}`,
                },
              },
              403,
            );
          }
        } else if (share.targetType === "org_group") {
          const [group] = await db
            .select({ id: orgGroups.id, orgId: orgGroups.orgId })
            .from(orgGroups)
            .where(eq(orgGroups.id, share.targetId))
            .limit(1);
          if (!group || !(await requireOrgMember(user.id, group.orgId))) {
            return c.json(
              {
                error: {
                  code: ErrorCodes.FORBIDDEN,
                  message: `Invalid or inaccessible group share target: ${share.targetId}`,
                },
              },
              403,
            );
          }
        } else {
          if (!callerOrgIds) {
            const rows = await db
              .select({ orgId: members.organizationId })
              .from(members)
              .where(eq(members.userId, user.id));
            callerOrgIds = new Set(rows.map((r) => r.orgId));
          }
          const [sharedMember] =
            callerOrgIds.size > 0
              ? await db
                  .select({ userId: members.userId })
                  .from(members)
                  .where(
                    and(
                      eq(members.userId, share.targetId),
                      inArray(members.organizationId, [...callerOrgIds]),
                    ),
                  )
                  .limit(1)
              : [];
          if (!sharedMember) {
            return c.json(
              {
                error: {
                  code: ErrorCodes.FORBIDDEN,
                  message: `Invalid or inaccessible user share target: ${share.targetId}`,
                },
              },
              403,
            );
          }
        }
      }
    }
    let updated: typeof devices.$inferSelect | undefined;
    try {
      updated = await db.transaction(async (tx) => {
        const [row] = await tx
          .update(devices)
          .set(updates)
          .where(eq(devices.id, id))
          .returning();
        if (dedupedShares) {
          await tx
            .delete(resourceShares)
            .where(
              and(
                eq(resourceShares.resourceType, "device"),
                eq(resourceShares.resourceId, id),
              ),
            );
          for (const share of dedupedShares) {
            await tx.insert(resourceShares).values({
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
