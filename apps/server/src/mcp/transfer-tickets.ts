import { randomBytes } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import { Hono } from "hono";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { devices } from "../db/schema.js";
import type { FileMutation } from "../storage/quota.js";
import { sha256Hex } from "../lib/crypto.js";
import { getRedisClient } from "../infra/redis.js";
import { sanitizeStorageKey, workspaceStorage } from "../storage/index.js";
import { AccessDeniedError, assertResourceAccess } from "../security/access.js";
import { assertFolderAccess, assertFolderWrite, type FileRoot } from "../workspaces/folder-access.js";
import { ApiHttpError, handleRouteError } from "../routes/helpers.js";
import {
  withWorkspaceMutation,
  assertWorkspaceQuota,
} from "../storage/quota.js";
import { invalidateFileChanges } from "../skills/registry.js";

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
  /** Quota attribution for persistent uploads. Authorization is checked against the live root. */
  ownerUserId?: string;
  requireReceipt?: boolean;
  /** Only issued by the authorized coordinator. A ticket cannot expand a grant. */
  authorization?: {
    userId: string;
    deviceOwnerId: string;
    source: { kind: "file"; root: FileRoot; expected: string | null } | { kind: "relay"; prefix: string };
  };
}

type TransferTicketRecord = TransferTicketInput & { maxBytes: number; expiresAt: number };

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
    maxBytes: Math.min(input.maxBytes ?? TRANSFER_MAX_FILE_BYTES, TRANSFER_MAX_FILE_BYTES),
    expiresAt: Date.now() + TRANSFER_TICKET_TTL_MS,
    authorization: input.authorization,
    ownerUserId: input.ownerUserId,
    requireReceipt: input.requireReceipt,
  };
  await client.set(
    transferTicketKey(ticket),
    JSON.stringify(record),
    "EX",
    TRANSFER_TICKET_TTL_SECONDS,
  );
  return ticket;
}

export async function closeTransferBatch(tickets: string[], verifyReceipts = false) {
  if (tickets.length === 0) return;
  const client = getRedisClient();
  const keys = tickets.map(transferTicketKey);
  await client.del(...keys);
  if (verifyReceipts) {
    const receipts = keys.map(k => k + ":served");
    const delivered = await client.mget(...receipts);
    await client.del(...receipts);
    if (delivered.some(v => v !== "1")) throw new Error("Device did not download every file. Originals kept.");
  }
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
): Promise<{ deviceId: string; ownerUserId: string } | null> {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const rawToken = authHeader.slice(7).trim();
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  const [row] = await db
    .select({ id: devices.id, ownerUserId: devices.ownerUserId })
    .from(devices)
    .where(and(eq(devices.deviceTokenHash, tokenHash), isNull(devices.revokedAt)))
    .limit(1);
  return row ? { deviceId: row.id, ownerUserId: row.ownerUserId } : null;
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
deviceTransferRoutes.onError((error, c) => handleRouteError(c, error));

// Authenticate again after streaming. The device, organization or folder might
// have changed while waiting for the daemon to upload the body.
export async function authorizeTransfer(
  ticket: TransferTicketRecord, device: { deviceId: string; ownerUserId: string },
) {
  const auth = ticket.authorization;
  if (ticket.expiresAt <= Date.now() || !auth || !auth.deviceOwnerId || auth.deviceOwnerId !== device.ownerUserId ||
      ticket.deviceId !== device.deviceId || sanitizeStorageKey(ticket.storageKey) !== ticket.storageKey) {
    throw new AccessDeniedError("Transfer authorization expired.");
  }
  const upload = ticket.direction === "upload";
  await assertResourceAccess(auth.userId, "device", device.deviceId, upload ? "viewer" : "editor");
  const src = auth.source;
  if (src.kind === "relay") {
    if (!src.prefix.startsWith("transfers/") || !ticket.storageKey.startsWith(src.prefix + "/")) throw new AccessDeniedError();
    return;
  }
  if (!src.root.workspaceId || !ticket.storageKey.startsWith(src.root.storagePrefix + "/")) throw new AccessDeniedError();
  if (upload && ticket.ownerUserId !== src.root.ownerUserId) throw new AccessDeniedError();
  if (upload) await assertFolderWrite(auth.userId, src.root, ticket.storageKey.slice(src.root.storagePrefix.length + 1));
  else await assertFolderAccess(auth.userId, src.root);
  return src;
}

deviceTransferRoutes.get("/api/internal/device-transfer/:ticket", async (c) => {
  const device = await authenticateDeviceBearer(c.req.header("authorization"));
  if (!device) {
    return c.json({ error: { code: ErrorCodes.UNAUTHORIZED, message: "Invalid device token" } }, 401);
  }
  const ticket = await consumeTransferTicketAsync(c.req.param("ticket"), device.deviceId, "download");
  if (!ticket) {
    return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Invalid, used, or expired transfer ticket" } }, 404);
  }
  const src = await authorizeTransfer(ticket, device);
  const read = await workspaceStorage.readWithMeta?.(ticket.storageKey);
  const data = read === undefined ? await workspaceStorage.read(ticket.storageKey) : read?.data;
  if (src?.expected && src.expected !== read?.etag) {
    throw new ApiHttpError(412, "precondition_failed", "Source changed during transfer.");
  }
  if (!data) {
    return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Source object not found" } }, 404);
  }
  if (data.byteLength > ticket.maxBytes) {
    return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: "Object exceeds transfer limit" } }, 413);
  }
  const live = await authenticateDeviceBearer(c.req.header("authorization"));
  if (!live) throw new AccessDeniedError();
  await authorizeTransfer(ticket, live);
  if (data.byteLength !== ticket.maxBytes) throw new ApiHttpError(412, "precondition_failed", "Source size changed.");
  if (ticket.requireReceipt) {
    await getRedisClient().set(transferTicketKey(c.req.param("ticket")) + ":served", "1", "EX", TRANSFER_TICKET_TTL_SECONDS);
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
  await authorizeTransfer(ticket, device);
  const bytes = await readBoundedStream(c.req.raw, ticket.maxBytes);
  if (!bytes) {
    return c.json({ error: { code: ErrorCodes.VALIDATION_ERROR, message: `Upload exceeds ${ticket.maxBytes} bytes limit` } }, 413);
  }
  const save = async (usage?: FileMutation) => {
    const live = await authenticateDeviceBearer(c.req.header("authorization"));
    if (!live) throw new AccessDeniedError();
    const dst = await authorizeTransfer(ticket, live);
    if (bytes.byteLength !== ticket.maxBytes) throw new ApiHttpError(409, "conflict", "Upload size changed.");
    if (dst) {
      await assertWorkspaceQuota({
        ownerUserId: dst.root.ownerUserId, storage: workspaceStorage, existingKey: ticket.storageKey, newBytes: bytes.length, usage,
      });
      const current = await workspaceStorage.head?.(ticket.storageKey);
      if (dst.expected === null ? current !== null : current?.etag !== dst.expected) {
        throw new ApiHttpError(412, "precondition_failed", "Destination changed during transfer.");
      }
    }
    if (!workspaceStorage.writeWithMeta) throw new Error("Conditional transfer storage required");
    await workspaceStorage.writeWithMeta(ticket.storageKey, bytes, "application/octet-stream", dst?.expected ?? null);
    if (dst) await invalidateFileChanges(dst.root.ownerUserId, workspaceStorage, dst.root.storagePrefix,
      [ticket.storageKey.slice(dst.root.storagePrefix.length + 1)]);
  };
  const src = ticket.authorization?.source;
  if (src?.kind === "file") await withWorkspaceMutation(src.root.ownerUserId, save);
  else await save();
  return c.json({ ok: true, bytes: bytes.byteLength });
});
