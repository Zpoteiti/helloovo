import { and, eq, gt, isNull } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { upgradeWebSocket } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpWebSocketTransport, type WebSocketLike } from "@helloovo/mcp-ws-transport";
import {
  PairDeviceHandshakeSchema,
  ServerHandshakeAckSchema,
  isReservedCloudTarget,
  stripOvoTargetDevice,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { devicePairingCodes, deviceStatusEvents, devices } from "../db/schema.js";
import {
  buildDeviceHandshakePayload,
  generateToken,
  sha256Hex,
} from "../lib/crypto.js";
import {
  getServerIdentity,
  signServerChallenge,
} from "../security/server-identity.js";

export interface DeviceToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

interface DeviceConnection {
  deviceId: string;
  userId: string;
  name: string;
  client: Client;
  transport: McpWebSocketTransport;
  tools: DeviceToolInfo[];
  abort: AbortController;
  close: () => void;
}

const connections = new Map<string, DeviceConnection>();

async function recordDeviceStatusEvent(
  deviceId: string,
  deviceName: string,
  eventType: "online" | "offline",
): Promise<void> {
  try {
    await db
      .insert(deviceStatusEvents)
      .values({ deviceId, deviceName, eventType });
  } catch (error) {
    console.error("[device-gateway] failed to record status event", error);
  }
}

export function getDeviceConnections(): Map<string, DeviceConnection> {
  return connections;
}

export function closeDeviceConnection(deviceId: string): boolean {
  const conn = connections.get(deviceId);
  if (!conn) return false;
  connections.delete(deviceId);
  conn.abort.abort();
  void recordDeviceStatusEvent(deviceId, conn.name, "offline");
  try {
    conn.close();
  } catch {
    // best effort
  }
  void conn.client.close().catch(() => undefined);
  return true;
}

export async function listDeviceTools(
  query?: string,
  targetDevice?: string,
  allowedDeviceIds?: Set<string>,
): Promise<Array<DeviceToolInfo & { deviceId: string; deviceName: string; qualifiedName: string }>> {
  const needle = query?.trim().toLowerCase();
  const out: Array<DeviceToolInfo & { deviceId: string; deviceName: string; qualifiedName: string }> = [];
  for (const conn of connections.values()) {
    if (allowedDeviceIds && !allowedDeviceIds.has(conn.deviceId)) continue;
    if (targetDevice && conn.deviceId !== targetDevice && conn.name !== targetDevice) {
      continue;
    }
    for (const tool of conn.tools) {
      const haystack = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
      if (needle && !haystack.includes(needle)) continue;
      out.push({
        ...tool,
        deviceId: conn.deviceId,
        deviceName: conn.name,
        qualifiedName: `${conn.name}__${tool.name}`,
      });
    }
  }
  return out;
}

export function findConnectedDevice(
  deviceIdOrName: string,
  allowedDeviceIds?: Set<string>,
): { deviceId: string; name: string } | null {
  const needle = deviceIdOrName.trim();
  for (const conn of connections.values()) {
    if (allowedDeviceIds && !allowedDeviceIds.has(conn.deviceId)) continue;
    if (conn.deviceId === needle || conn.name.toLowerCase() === needle.toLowerCase()) {
      return { deviceId: conn.deviceId, name: conn.name };
    }
  }
  return null;
}

export async function refreshDeviceTools(deviceId: string): Promise<DeviceToolInfo[]> {
  const conn = connections.get(deviceId);
  if (!conn) return [];
  const result = await conn.client.listTools();
  conn.tools = (result.tools ?? []).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
  }));
  return conn.tools;
}

export async function callDeviceTool(
  deviceId: string,
  toolName: string,
  args: Record<string, unknown>,
): Promise<unknown> {
  const conn = connections.get(deviceId);
  if (!conn) {
    throw Object.assign(new Error("Device offline"), { code: "device_offline" });
  }
  try {
    return await conn.client.callTool(
      { name: toolName, arguments: stripOvoTargetDevice(args) },
      undefined,
      { signal: conn.abort.signal },
    );
  } catch (error) {
    if (conn.abort.signal.aborted || !connections.has(deviceId)) {
      throw Object.assign(new Error("Device offline"), { code: "device_offline" });
    }
    throw error;
  }
}

/**
 * WebSocket adapter bridging Hono's WSContext to the shared McpWebSocketTransport
 * `WebSocketLike` contract.
 */
class HonoWsLike implements WebSocketLike {
  readonly readyState = 1;
  private messageListeners = new Set<(data: Buffer | string | ArrayBuffer | Buffer[]) => void>();
  private closeListeners = new Set<(code: number, reason: Buffer) => void>();
  private errorListeners = new Set<(err: Error) => void>();

  constructor(private readonly ws: { send(data: string): void; close(code?: number, reason?: string): void }) {}

  send(data: string): void {
    this.ws.send(data);
  }

  close(code?: number, reason?: string): void {
    this.ws.close(code, reason);
  }

  on(event: string, listener: (...args: any[]) => void): unknown {
    if (event === "message") this.messageListeners.add(listener);
    else if (event === "close") this.closeListeners.add(listener);
    else if (event === "error") this.errorListeners.add(listener);
    return this;
  }

  off(event: string, listener: (...args: any[]) => void): unknown {
    if (event === "message") this.messageListeners.delete(listener);
    else if (event === "close") this.closeListeners.delete(listener);
    else if (event === "error") this.errorListeners.delete(listener);
    return this;
  }

  dispatchMessage(data: string): void {
    for (const listener of this.messageListeners) listener(data);
  }

  dispatchClose(code: number, reason: string): void {
    const buf = Buffer.from(reason, "utf8");
    for (const listener of this.closeListeners) listener(code, buf);
  }

  dispatchError(err: Error): void {
    for (const listener of this.errorListeners) listener(err);
  }
}

function frameToText(data: unknown): string {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  }
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString("utf8");
  return String(data);
}

/** Reject ?token= query auth explicitly; WSS auth is first-frame only. */
export const rejectDeviceQueryToken: MiddlewareHandler = async (c, next) => {
  if (new URL(c.req.url).searchParams.has("token")) {
    return c.json(
      {
        error: {
          code: "query_token_not_allowed",
          message: "WebSocket authentication must use the first-frame handshake, not ?token=",
        },
      },
      400,
    );
  }
  await next();
};

const HANDSHAKE_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 25_000;
const HEARTBEAT_TIMEOUT_MS = 90_000;
const MAX_HANDSHAKE_BYTES = 64 * 1024;

export const deviceWebSocketHandler = upgradeWebSocket(() => {
  let wsLike: HonoWsLike | null = null;
  let handshakeStarted = false;
  let handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  let lastFrameAt = Date.now();
  let transport: McpWebSocketTransport | null = null;
  let deviceId: string | null = null;
  let closed = false;

  const clearHandshakeTimer = () => {
    if (handshakeTimer) {
      clearTimeout(handshakeTimer);
      handshakeTimer = null;
    }
  };

  const clearHeartbeatTimer = () => {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  };

  const cleanup = () => {
    clearHandshakeTimer();
    clearHeartbeatTimer();
    if (closed) return;
    closed = true;
    if (deviceId) {
      const existing = connections.get(deviceId);
      if (existing?.transport === transport) {
        connections.delete(deviceId);
        existing.abort.abort();
        void recordDeviceStatusEvent(deviceId, existing.name, "offline");
      }
    }
    transport?.close().catch(() => undefined);
  };

  return {
    onOpen(_evt, ws) {
      wsLike = new HonoWsLike(ws);
      handshakeTimer = setTimeout(() => {
        if (!transport && !closed) {
          try {
            ws.close(4008, "handshake_timeout");
          } catch {
            // ignore
          }
          cleanup();
        }
      }, HANDSHAKE_TIMEOUT_MS);
      handshakeTimer.unref?.();
    },

    async onMessage(evt, ws) {
      lastFrameAt = Date.now();
      const text = frameToText(evt.data);
      if (transport && wsLike) {
        wsLike.dispatchMessage(text);
        return;
      }
      if (handshakeStarted) return;
      handshakeStarted = true;
      clearHandshakeTimer();
      if (Buffer.byteLength(text, "utf8") > MAX_HANDSHAKE_BYTES) {
        ws.close(4000, "handshake_too_large");
        return;
      }
      try {
        const parsed = PairDeviceHandshakeSchema.safeParse(JSON.parse(text));
        if (!parsed.success) {
          ws.close(4000, "invalid_handshake");
          return;
        }
        const hello = parsed.data;
        if (isReservedCloudTarget(hello.deviceName)) {
          ws.close(4003, "reserved_device_name");
          return;
        }
        let ownerUserId: string;
        let resolvedDeviceId: string;
        let issuedToken: string | undefined;

        if (hello.pairingCode) {
          const codeHash = sha256Hex(hello.pairingCode);
          const now = new Date();
          const [codeRow] = await db
            .update(devicePairingCodes)
            .set({ usedAt: now })
            .where(
              and(
                eq(devicePairingCodes.codeHash, codeHash),
                isNull(devicePairingCodes.usedAt),
                gt(devicePairingCodes.expiresAt, now),
              ),
            )
            .returning({
              id: devicePairingCodes.id,
              userId: devicePairingCodes.userId,
            });
          if (!codeRow) {
            ws.close(4001, "invalid_pairing_code");
            return;
          }
          ownerUserId = codeRow.userId;
          resolvedDeviceId = crypto.randomUUID();
          issuedToken = `ovo_dev_${generateToken(24)}`;
          await db.insert(devices).values({
            id: resolvedDeviceId,
            ownerUserId,
            name: hello.deviceName,
            platform: hello.platform,
            capabilitiesJson: hello.capabilities,
            appVersion: hello.appVersion,
            deviceTokenHash: sha256Hex(issuedToken),
            lastSeenAt: now,
          });
        } else if (hello.deviceToken) {
          const tokenHash = sha256Hex(hello.deviceToken);
          const [deviceRow] = await db
            .select()
            .from(devices)
            .where(
              and(
                eq(devices.deviceTokenHash, tokenHash),
                isNull(devices.revokedAt),
              ),
            )
            .limit(1);
          if (!deviceRow) {
            ws.close(4001, "invalid_device_token");
            return;
          }
          ownerUserId = deviceRow.ownerUserId;
          resolvedDeviceId = deviceRow.id;
          await db
            .update(devices)
            .set({
              name: hello.deviceName,
              platform: hello.platform,
              capabilitiesJson: hello.capabilities,
              appVersion: hello.appVersion,
              lastSeenAt: new Date(),
              updatedAt: new Date(),
            })
            .where(eq(devices.id, resolvedDeviceId));
        } else {
          ws.close(4001, "missing_credentials");
          return;
        }

        const identity = await getServerIdentity();
        const nonce = hello.nonce ?? generateToken(16);
        const payload = buildDeviceHandshakePayload({
          deviceId: resolvedDeviceId,
          nonce,
          serverFingerprint: identity.fingerprint,
        });
        const ack = ServerHandshakeAckSchema.parse({
          type: "welcome",
          deviceId: resolvedDeviceId,
          deviceToken: issuedToken,
          serverPublicKey: identity.publicKeyPem,
          serverFingerprint: identity.fingerprint,
          serverSignature: signServerChallenge(identity, payload),
          nonce,
        });
        ws.send(JSON.stringify(ack));

        const adapter = wsLike ?? new HonoWsLike(ws);
        transport = new McpWebSocketTransport(adapter, {
          onControlFrame: (frame) => {
            if (frame && typeof frame === "object" && "type" in frame) {
              const type = (frame as { type?: unknown }).type;
              return typeof type === "string" && !["request", "notification", "response"].includes(type);
            }
            return false;
          },
        });
        const client = new Client({ name: "helloovo-cloud", version: "1.0.0" });
        await client.connect(transport);
        const toolsResult = await client.listTools();
        const tools: DeviceToolInfo[] = (toolsResult.tools ?? []).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
        deviceId = resolvedDeviceId;
        const previous = connections.get(resolvedDeviceId);
        if (previous) {
          previous.abort.abort();
          try {
            previous.close();
          } catch {
            // best effort
          }
          void previous.client.close().catch(() => undefined);
        }
        connections.set(resolvedDeviceId, {
          deviceId: resolvedDeviceId,
          userId: ownerUserId,
          name: hello.deviceName,
          client,
          transport,
          tools,
          abort: new AbortController(),
          close: () => {
            ws.close(1000, "server_closed");
          },
        });
        await recordDeviceStatusEvent(resolvedDeviceId, hello.deviceName, "online");
        lastFrameAt = Date.now();
        clearHeartbeatTimer();
        heartbeatTimer = setInterval(() => {
          if (closed) {
            clearHeartbeatTimer();
            return;
          }
          if (Date.now() - lastFrameAt > HEARTBEAT_TIMEOUT_MS) {
            try {
              ws.close(4009, "heartbeat_timeout");
            } catch {
              // ignore
            }
            cleanup();
            return;
          }
          try {
            ws.send(JSON.stringify({ type: "ping" }));
          } catch {
            cleanup();
          }
        }, HEARTBEAT_INTERVAL_MS);
        heartbeatTimer.unref?.();
      } catch (error) {
        const reason = error instanceof Error ? error.message : "handshake_failed";
        ws.close(4002, reason.slice(0, 120));
        cleanup();
      }
    },

    onClose() {
      cleanup();
      wsLike?.dispatchClose(1000, "closed");
    },

    onError(evt) {
      const error =
        "error" in evt && evt.error instanceof Error
          ? evt.error
          : new Error("websocket error");
      wsLike?.dispatchError(error);
      cleanup();
    },
  };
});
