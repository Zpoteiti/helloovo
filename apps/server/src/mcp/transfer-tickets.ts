import { randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { devices } from "../db/schema.js";
import { sha256Hex } from "../lib/crypto.js";
import { getRedisClient } from "../infra/redis.js";
import { workspaceStorage } from "../storage/index.js";
import {
  WorkspaceQuotaExceededError,
  assertWorkspaceQuota,
} from "../storage/quota.js";
import { invalidateWorkspaceArchive } from "../agent/workspace-archive-cache.js";

export const TRANSFER_TICKET_TTL_MS = 5 * 60 * 1000;
export const TRANSFER_MAX_FILE_BYTES = 10 * 1024 * 1024;
export const TRANSFER_MAX_FILES = 500;
export const TRANSFER_MAX_TOTAL_BYTES = 50 * 1024 * 1024;

export type TransferTicketDirection = "download" | "upload";

export interface TransferTicketInput {
  deviceId: string;
  direction: TransferTicketDirection;
  storageKey: string;
  maxBytes?: number;
  /** Persistent destination owner enforced against the user's storage quota on upload. */
  ownerUserId?: string | null;
  /** Destination workspace prefix to invalidate archive cache on upload. */
  workspacePrefix?: string | null;
}

interface TransferTicketRecord {
  deviceId: string;
  direction: TransferTicketDirection;
  storageKey: string;
  maxBytes: number;
  expiresAt: number;
  ownerUserId?: string | null;
  workspacePrefix?: string | null;
}

const TRANSFER_TICKET_TTL_SECONDS = Math.ceil(TRANSFER_TICKET_TTL_MS / 1000);

function transferTicketKey(ticket: string): string {
  return `ovo:transfer:${ticket}`;
}

export async function issueTransferTicketAsync(
  input: TransferTicketInput,
): Promise<string> {
  const client = getRedisClient();
  const ticket = randomBytes(24).toString("base64url");
  const record: TransferTicketRecord = {
    deviceId: input.deviceId,
    direction: input.direction,
    storageKey: input.storageKey,
    maxBytes: input.maxBytes ?? TRANSFER_MAX_FILE_BYTES,
    expiresAt: Date.now() + TRANSFER_TICKET_TTL_MS,
    ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
    ...(input.workspacePrefix ? { workspacePrefix: input.workspacePrefix } : {}),
  };
  await client.set(
    transferTicketKey(ticket),
    JSON.stringify(record),
    "EX",
    TRANSFER_TICKET_TTL_SECONDS,
  );
  return ticket;
}

export async function consumeTransferTicketAsync(
  ticket: string,
  expectedDeviceId: string,
  expectedDirection: TransferTicketDirection,
): Promise<TransferTicketRecord | null> {
  const client = getRedisClient();
  const raw = await client.getdel(transferTicketKey(ticket));
  if (!raw) return null;
  let rec: TransferTicketRecord;
  try {
    rec = JSON.parse(raw) as TransferTicketRecord;
  } catch {
    return null;
  }
  if (!rec || typeof rec.expiresAt !== "number" || rec.expiresAt <= Date.now()) {
    return null;
  }
  if (rec.deviceId !== expectedDeviceId || rec.direction !== expectedDirection) {
    return null;
  }
  return rec;
}

async function authenticateDeviceBearer(
  authHeader: string | undefined,
): Promise<{ deviceId: string } | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  const [row] = await db
    .select({ id: devices.id })
    .from(devices)
    .where(and(eq(devices.deviceTokenHash, tokenHash), isNull(devices.revokedAt)))
    .limit(1);
  return row ? { deviceId: row.id } : null;
}

async function readBoundedStream(request: Request, maxBytes: number): Promise<Buffer | null> {
  const lenHeader = request.headers.get("content-length");
  if (lenHeader) {
    const len = Number.parseInt(lenHeader, 10);
    if (Number.isFinite(len) && len > maxBytes) return null;
  }
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

export const deviceTransferRoutes = new Hono();

deviceTransferRoutes.get("/api/internal/device-transfer/:ticket", async (c) => {
  const device = await authenticateDeviceBearer(c.req.header("authorization"));
  if (!device) {
    return c.json({ error: { code: ErrorCodes.UNAUTHORIZED, message: "Invalid device token" } }, 401);
  }
  const ticket = await consumeTransferTicketAsync(c.req.param("ticket"), device.deviceId, "download");
  if (!ticket) {
    return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Invalid, used, or expired transfer ticket" } }, 404);
  }
  const data = await workspaceStorage.read(ticket.storageKey);
  if (!data) {
    return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Source object not found" } }, 404);
  }
  if (data.byteLength > ticket.maxBytes) {
    return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: "Object exceeds transfer limit" } }, 413);
  }
  c.header("Content-Type", "application/octet-stream");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "no-store");
  return c.body(new Uint8Array(data));
});

deviceTransferRoutes.put("/api/internal/device-transfer/:ticket", async (c) => {
  const device = await authenticateDeviceBearer(c.req.header("authorization"));
  if (!device) {
    return c.json({ error: { code: ErrorCodes.UNAUTHORIZED, message: "Invalid device token" } }, 401);
  }
  const ticket = await consumeTransferTicketAsync(c.req.param("ticket"), device.deviceId, "upload");
  if (!ticket) {
    return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Invalid, used, or expired transfer ticket" } }, 404);
  }
  const bytes = await readBoundedStream(c.req.raw, ticket.maxBytes);
  if (!bytes) {
    return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: `Upload exceeds ${ticket.maxBytes} bytes limit` } }, 413);
  }
  if (ticket.ownerUserId) {
    try {
      await assertWorkspaceQuota({
        ownerUserId: ticket.ownerUserId,
        storage: workspaceStorage,
        existingKey: ticket.storageKey,
        newBytes: bytes.byteLength,
      });
    } catch (error) {
      if (error instanceof WorkspaceQuotaExceededError) {
        return c.json({ error: { code: error.code, message: error.message } }, 413);
      }
      throw error;
    }
  }
  await workspaceStorage.write(ticket.storageKey, bytes, "application/octet-stream");
  if (ticket.workspacePrefix) {
    await invalidateWorkspaceArchive(ticket.workspacePrefix).catch(() => undefined);
  }
  return c.json({ ok: true, bytes: bytes.byteLength });
});
