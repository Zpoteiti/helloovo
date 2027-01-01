import { and, eq, gt, isNull } from "drizzle-orm";
import type { MiddlewareHandler } from "hono";
import { upgradeWebSocket } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { McpWebSocketTransport, type WebSocketLike } from "@helloovo/mcp-ws-transport";
import {
  PairDeviceHandshakeSchema,
  ServerHandshakeAckSchema,
  isReservedCloudTarget,
  stripOvoTargetDevice,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { devicePairingCodes, deviceStatusEvents, devices, users } from "../db/schema.js";
import {
  REDIS_CHANNELS,
  REPLICA_ID,
  deviceRpcChannel,
  getRedisClient,
  isReplicaAlive,
  publishJson,
  registerHeartbeatCallback,
  registerRpcHandler,
  sendRpcToReplica,
  subscribeJson,
} from "../infra/redis.js";
import {
  buildDeviceHandshakePayload,
  generateToken,
  sha256Hex,
} from "../lib/crypto.js";
import { formatOwnerLabel, isUniqueViolation } from "../lib/pg-errors.js";
import {
  getServerIdentity,
  signServerChallenge,
} from "../security/server-identity.js";
import { scoreToolSearchMatch } from "../agent/tool-search.js";

export interface DeviceToolInfo {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface LocalMcpRoute {
  serverName: string;
  toolName: string;
  oauth?: boolean;
  description?: string;
  inputSchema?: unknown;
}

export const INTERNAL_DEVICE_RPC_TOOLS = new Set([
  "read_file",
  "write_file",
  "edit_file",
  "list_dir",
  "glob",
  "grep",
  "exec",
  "exec_poll",
  "exec_kill",
  "local_mcp_upsert",
  "local_mcp_remove",
  "local_mcp_oauth_start",
  "local_mcp_oauth_callback",
  "file_manifest",
  "file_pull_batch",
  "file_push_batch",
]);

interface DeviceConnection {
  deviceId: string;
  userId: string;
  ownerName: string;
  name: string;
  client: Client;
  transport: McpWebSocketTransport;
  tools: DeviceToolInfo[];
  localMcpTools: Map<string, LocalMcpRoute>;
  abort: AbortController;
  close: (code?: number, reason?: string) => void;
}

export interface ConnectedDeviceRef {
  deviceId: string;
  name: string;
  ownerUserId: string;
  ownerName: string;
}

export type DeviceResolveResult =
  | { status: "ok"; device: ConnectedDeviceRef }
  | { status: "not_found" }
  | { status: "ambiguous"; candidates: ConnectedDeviceRef[] };

async function loadOwnerName(userId: string): Promise<string> {
  const [owner] = await db
    .select({ name: users.name, email: users.email })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return formatOwnerLabel(owner?.name, owner?.email);
}

async function allocateUniqueDeviceName(
  ownerUserId: string,
  desiredName: string,
): Promise<string> {
  const base = desiredName.trim() || "device";
  const rows = await db
    .select({ name: devices.name })
    .from(devices)
    .where(and(eq(devices.ownerUserId, ownerUserId), isNull(devices.revokedAt)));
  const taken = new Set(rows.map((row) => row.name.toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let suffix = 2; suffix <= 999; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base}-${crypto.randomUUID().slice(0, 6)}`;
}

export function createAmbiguousDeviceError(
  target: string,
  candidates: ConnectedDeviceRef[],
): Error {
  const options = candidates
    .map((c) => `${c.ownerName}/${c.name} (id: ${c.deviceId})`)
    .join(", ");
  return Object.assign(
    new Error(
      `Multiple online devices match "${target}": ${options}. Retry with the exact deviceId or owner/name.`,
    ),
    { code: "device_ambiguous", candidates },
  );
}

export interface OnlineDeviceSnapshot {
  deviceId: string;
  userId: string;
  ownerName: string;
  name: string;
  tools: DeviceToolInfo[];
  localMcpTools: Map<string, LocalMcpRoute>;
  isLocal: boolean;
  replicaId: string;
}

interface RedisDeviceRecord {
  deviceId: string;
  userId: string;
  ownerName: string;
  name: string;
  replicaId: string;
  tools: DeviceToolInfo[];
  localMcpTools: Array<[string, LocalMcpRoute]>;
  updatedAt: string;
}

type DevicesSyncMessage =
  | { action: "upsert"; device: RedisDeviceRecord }
  | { action: "remove"; deviceId: string; replicaId: string };

type DeviceRpcCommand =
  | {
      action: "callDeviceTool";
      deviceId: string;
      expectedOwnerId?: string;
      toolName: string;
      args: Record<string, unknown>;
    }
  | {
      action: "closeDeviceConnection";
      deviceId: string;
      code?: number;
      reason?: string;
    }
  | {
      action: "refreshDeviceLocalMcpTools";
      deviceId: string;
    }
  | {
      action: "updateLiveDeviceName";
      deviceId: string;
      name: string;
    }
  | {
      action: "updateLiveDeviceOwner";
      deviceId: string;
      ownerUserId: string;
      ownerName: string;
      name?: string;
    };

const DEVICES_REDIS_HASH = "ovo:devices";
const connections = new Map<string, DeviceConnection>();
const remoteDevices = new Map<string, OnlineDeviceSnapshot>();
let deviceClusterInitialized = false;

function serializeDeviceConnection(conn: DeviceConnection): RedisDeviceRecord {
  return {
    deviceId: conn.deviceId,
    userId: conn.userId,
    ownerName: conn.ownerName,
    name: conn.name,
    replicaId: REPLICA_ID,
    tools: conn.tools,
    localMcpTools: [...conn.localMcpTools.entries()],
    updatedAt: new Date().toISOString(),
  };
}

function toLocalSnapshot(conn: DeviceConnection): OnlineDeviceSnapshot {
  return {
    deviceId: conn.deviceId,
    userId: conn.userId,
    ownerName: conn.ownerName,
    name: conn.name,
    tools: conn.tools,
    localMcpTools: conn.localMcpTools,
    isLocal: true,
    replicaId: REPLICA_ID,
  };
}

function deserializeRemoteDevice(raw: unknown): OnlineDeviceSnapshot | null {
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!obj || typeof obj !== "object") return null;
  const rec = obj as Partial<RedisDeviceRecord>;
  if (
    typeof rec.deviceId !== "string" ||
    !rec.deviceId ||
    typeof rec.userId !== "string" ||
    !rec.userId ||
    typeof rec.replicaId !== "string" ||
    !rec.replicaId ||
    rec.replicaId === REPLICA_ID
  ) {
    return null;
  }
  const localMcpTools = new Map<string, LocalMcpRoute>();
  if (Array.isArray(rec.localMcpTools)) {
    for (const pair of rec.localMcpTools) {
      if (
        Array.isArray(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "string" &&
        pair[1] &&
        typeof pair[1] === "object"
      ) {
        localMcpTools.set(pair[0], pair[1] as LocalMcpRoute);
      }
    }
  }
  return {
    deviceId: rec.deviceId,
    userId: rec.userId,
    ownerName: typeof rec.ownerName === "string" ? rec.ownerName : "",
    name: typeof rec.name === "string" ? rec.name : rec.deviceId,
    tools: Array.isArray(rec.tools) ? rec.tools : [],
    localMcpTools,
    isLocal: false,
    replicaId: rec.replicaId,
  };
}

async function syncDeviceToRedis(conn: DeviceConnection): Promise<void> {
  const redis = getRedisClient();
  try {
    const record = serializeDeviceConnection(conn);
    await redis.hset(DEVICES_REDIS_HASH, conn.deviceId, JSON.stringify(record));
    await publishJson(REDIS_CHANNELS.DEVICES_SYNC, {
      action: "upsert",
      device: record,
    } satisfies DevicesSyncMessage);
  } catch (error) {
    console.warn(
      "[device-gateway] failed to sync device to redis:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

const REMOVE_OWNED_DEVICE_LUA = `
local raw = redis.call("hget", KEYS[1], ARGV[1])
if not raw then return 0 end
local ok, parsed = pcall(cjson.decode, raw)
if ok and type(parsed) == "table" and parsed.replicaId and parsed.replicaId ~= ARGV[2] then
  return 0
end
return redis.call("hdel", KEYS[1], ARGV[1])
`;

async function removeDeviceFromRedis(deviceId: string): Promise<void> {
  const redis = getRedisClient();
  try {
    const deleted = await redis.eval(
      REMOVE_OWNED_DEVICE_LUA,
      1,
      DEVICES_REDIS_HASH,
      deviceId,
      REPLICA_ID,
    );
    if (Number(deleted) > 0) {
      await publishJson(REDIS_CHANNELS.DEVICES_SYNC, {
        action: "remove",
        deviceId,
        replicaId: REPLICA_ID,
      } satisfies DevicesSyncMessage);
    }
  } catch (error) {
    console.warn(
      "[device-gateway] failed to remove device from redis:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function refreshAllLocalDevicesToRedis(): Promise<void> {
  if (connections.size === 0) return;
  const redis = getRedisClient();
  for (const conn of connections.values()) {
    try {
      const record = serializeDeviceConnection(conn);
      await redis.hset(DEVICES_REDIS_HASH, conn.deviceId, JSON.stringify(record));
    } catch {
      // Best-effort heartbeat refresh.
    }
  }
}

async function refreshRemoteDevicesFromRedis(): Promise<void> {
  const redis = getRedisClient();
  try {
    const all = await redis.hgetall(DEVICES_REDIS_HASH);
    const aliveCache = new Map<string, boolean>();
    const next = new Map<string, OnlineDeviceSnapshot>();
    for (const raw of Object.values(all)) {
      const snap = deserializeRemoteDevice(raw);
      if (!snap) continue;
      let alive = aliveCache.get(snap.replicaId);
      if (alive === undefined) {
        alive = await isReplicaAlive(snap.replicaId);
        aliveCache.set(snap.replicaId, alive);
      }
      if (!alive) continue;
      next.set(snap.deviceId, snap);
    }
    remoteDevices.clear();
    for (const [id, snap] of next.entries()) {
      remoteDevices.set(id, snap);
    }
  } catch (error) {
    console.warn(
      "[device-gateway] failed to refresh remote devices:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function rpcIfRemote<T = unknown>(
  deviceId: string,
  cmd: DeviceRpcCommand,
): Promise<T> | null {
  const remote = remoteDevices.get(deviceId);
  if (!remote) return null;
  return sendRpcToReplica<DeviceRpcCommand, T>(
    remote.replicaId,
    deviceRpcChannel(remote.replicaId),
    cmd,
  );
}

export function isDeviceOnline(deviceId: string): boolean {
  return connections.has(deviceId) || remoteDevices.has(deviceId);
}

export function getOnlineDeviceSnapshot(deviceId: string): OnlineDeviceSnapshot | null {
  const local = connections.get(deviceId);
  if (local) return toLocalSnapshot(local);
  return remoteDevices.get(deviceId) ?? null;
}

export function listOnlineDevices(): OnlineDeviceSnapshot[] {
  const out = new Map<string, OnlineDeviceSnapshot>();
  for (const [id, snap] of remoteDevices.entries()) {
    out.set(id, snap);
  }
  for (const [id, conn] of connections.entries()) {
    out.set(id, toLocalSnapshot(conn));
  }
  return [...out.values()];
}

function updateLocalLiveDeviceName(deviceId: string, name: string): boolean {
  const conn = connections.get(deviceId);
  if (!conn) return false;
  conn.name = name;
  void syncDeviceToRedis(conn);
  return true;
}

export function updateLiveDeviceName(deviceId: string, name: string): void {
  if (updateLocalLiveDeviceName(deviceId, name)) return;
  const remote = remoteDevices.get(deviceId);
  const rpc = rpcIfRemote(deviceId, { action: "updateLiveDeviceName", deviceId, name });
  if (remote && rpc) {
    remote.name = name;
    void rpc.catch(() => undefined);
  }
}

function updateLocalLiveDeviceOwner(
  deviceId: string,
  ownerUserId: string,
  ownerName: string,
  name?: string,
): boolean {
  const conn = connections.get(deviceId);
  if (!conn) return false;
  conn.userId = ownerUserId;
  conn.ownerName = ownerName;
  if (name !== undefined) conn.name = name;
  void syncDeviceToRedis(conn);
  return true;
}

export function updateLiveDeviceOwner(
  deviceId: string,
  newOwnerUserId: string,
  newOwnerName: string,
  newName?: string,
): void {
  if (updateLocalLiveDeviceOwner(deviceId, newOwnerUserId, newOwnerName, newName)) return;
  const remote = remoteDevices.get(deviceId);
  const rpc = rpcIfRemote(deviceId, {
    action: "updateLiveDeviceOwner",
    deviceId,
    ownerUserId: newOwnerUserId,
    ownerName: newOwnerName,
    ...(newName !== undefined ? { name: newName } : {}),
  });
  if (remote && rpc) {
    remote.userId = newOwnerUserId;
    remote.ownerName = newOwnerName;
    if (newName !== undefined) remote.name = newName;
    void rpc.catch(() => undefined);
  }
}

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

function closeLocalDeviceConnection(
  deviceId: string,
  code = 1000,
  reason = "server_closed",
): boolean {
  const conn = connections.get(deviceId);
  if (!conn) return false;
  connections.delete(deviceId);
  conn.abort.abort();
  void recordDeviceStatusEvent(deviceId, conn.name, "offline");
  void removeDeviceFromRedis(deviceId);
  try {
    conn.close(code, reason);
  } catch {
    // best effort
  }
  void conn.client.close().catch(() => undefined);
  return true;
}

export function closeDeviceConnection(
  deviceId: string,
  code = 1000,
  reason = "server_closed",
): boolean {
  if (closeLocalDeviceConnection(deviceId, code, reason)) return true;
  const rpc = rpcIfRemote(deviceId, { action: "closeDeviceConnection", deviceId, code, reason });
  if (rpc) {
    remoteDevices.delete(deviceId);
    void rpc.catch(() => undefined);
    return true;
  }
  return false;
}

function toConnectedRef(snap: OnlineDeviceSnapshot): ConnectedDeviceRef {
  return {
    deviceId: snap.deviceId,
    name: snap.name,
    ownerUserId: snap.userId,
    ownerName: snap.ownerName,
  };
}

export function resolveConnectedDevice(
  deviceIdOrName: string,
  allowedDeviceIds?: Set<string>,
  preferredOwnerUserId?: string,
): DeviceResolveResult {
  const needle = deviceIdOrName.trim();
  if (!needle) return { status: "not_found" };
  const needleLower = needle.toLowerCase();

  const accessible = listOnlineDevices().filter(
    (snap) => !allowedDeviceIds || allowedDeviceIds.has(snap.deviceId),
  );

  // 1. Exact deviceId match is always unambiguous.
  const byId = accessible.find((snap) => snap.deviceId === needle);
  if (byId) {
    return { status: "ok", device: toConnectedRef(byId) };
  }

  // 2. Explicit owner/name (or ownerUserId/name) match.
  const slashIdx = needle.indexOf("/");
  if (slashIdx > 0 && slashIdx < needle.length - 1) {
    const ownerPart = needle.slice(0, slashIdx).trim().toLowerCase();
    const namePart = needle.slice(slashIdx + 1).trim().toLowerCase();
    const byOwnerAndName = accessible.filter(
      (snap) =>
        snap.name.toLowerCase() === namePart &&
        (snap.ownerName.toLowerCase() === ownerPart ||
          snap.userId.toLowerCase() === ownerPart),
    );
    if (byOwnerAndName.length === 1) {
      return { status: "ok", device: toConnectedRef(byOwnerAndName[0]!) };
    }
    if (byOwnerAndName.length > 1) {
      return {
        status: "ambiguous",
        candidates: byOwnerAndName
          .map(toConnectedRef)
          .sort((a, b) => a.deviceId.localeCompare(b.deviceId)),
      };
    }
  }

  // 3. Case-insensitive name match; prefer caller's own unique device if present.
  const byName = accessible.filter((snap) => snap.name.toLowerCase() === needleLower);
  if (byName.length === 0) return { status: "not_found" };
  if (byName.length === 1) {
    return { status: "ok", device: toConnectedRef(byName[0]!) };
  }
  if (preferredOwnerUserId) {
    const owned = byName.filter((snap) => snap.userId === preferredOwnerUserId);
    if (owned.length === 1) {
      return { status: "ok", device: toConnectedRef(owned[0]!) };
    }
  }
  return {
    status: "ambiguous",
    candidates: byName
      .map(toConnectedRef)
      .sort(
        (a, b) =>
          a.ownerName.localeCompare(b.ownerName) ||
          a.name.localeCompare(b.name) ||
          a.deviceId.localeCompare(b.deviceId),
      ),
  };
}

export function getDeviceLocalMcpRoute(
  deviceId: string,
  toolName: string,
  requesterUserId?: string,
): LocalMcpRoute | null {
  const snap = getOnlineDeviceSnapshot(deviceId);
  if (!snap) return null;
  const route = snap.localMcpTools?.get(toolName) ?? null;
  if (!route) return null;
  // Hard isolation: OAuth-authenticated local MCP tools belong strictly to the device owner.
  if (route.oauth && requesterUserId && snap.userId !== requesterUserId) return null;
  return route;
}

export function unwrapMcpJsonResult(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return {};
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
        const txt = (item as { text?: unknown }).text;
        if (typeof txt === "string") {
          try {
            const parsed = JSON.parse(txt);
            if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
          } catch {
            // ignore
          }
        }
      }
    }
  }
  return obj;
}

/**
 * Refresh the device's local MCP tool catalog (`<server>__<tool>`) so local
 * stdio/http/sse MCP tools participate directly in `tool_search` / `call_tool`
 * without requiring a two-hop `local_mcp_list` -> `local_mcp_call`.
 */
async function refreshLocalDeviceLocalMcpTools(deviceId: string): Promise<void> {
  const conn = connections.get(deviceId);
  if (!conn) return;
  try {
    const raw = await conn.client.callTool(
      { name: "local_mcp_list", arguments: {} },
      undefined,
      { signal: conn.abort.signal },
    );
    if (connections.get(deviceId) !== conn || conn.abort.signal.aborted) return;
    const parsed = unwrapMcpJsonResult(raw);
    const next = new Map<string, LocalMcpRoute>();
    const servers = Array.isArray(parsed.servers) ? parsed.servers : [];
    for (const srv of servers) {
      if (!srv || typeof srv !== "object") continue;
      const entry = srv as {
        name?: unknown;
        oauth?: unknown;
        status?: unknown;
        tools?: unknown;
      };
      if (entry.status !== "connected" || typeof entry.name !== "string" || !entry.name) {
        continue;
      }
      const isOAuth = entry.oauth === true;
      const tools = Array.isArray(entry.tools) ? entry.tools : [];
      for (const t of tools) {
        if (!t || typeof t !== "object") continue;
        const tool = t as {
          name?: unknown;
          description?: unknown;
          inputSchema?: unknown;
        };
        if (typeof tool.name !== "string" || !tool.name) continue;
        const qualified = tool.name.startsWith(`${entry.name}__`)
          ? tool.name
          : `${entry.name}__${tool.name}`;
        next.set(qualified, {
          serverName: entry.name,
          toolName: tool.name,
          ...(isOAuth ? { oauth: true } : {}),
          description: typeof tool.description === "string" ? tool.description : undefined,
          inputSchema: tool.inputSchema,
        });
      }
    }
    conn.localMcpTools = next;
    void syncDeviceToRedis(conn);
  } catch {
    // Device may not support local_mcp_list or may be offline; leave existing catalog untouched.
  }
}

export async function refreshDeviceLocalMcpTools(deviceId: string): Promise<void> {
  if (connections.has(deviceId)) {
    await refreshLocalDeviceLocalMcpTools(deviceId);
    return;
  }
  const rpc = rpcIfRemote(deviceId, { action: "refreshDeviceLocalMcpTools", deviceId });
  if (rpc) {
    await rpc.catch(() => undefined);
  }
}

export async function listDeviceTools(
  query?: string,
  targetDevice?: string,
  allowedDeviceIds?: Set<string>,
  preferredOwnerUserId?: string,
): Promise<
  Array<
    DeviceToolInfo & {
      deviceId: string;
      deviceName: string;
      ownerName: string;
      qualifiedName: string;
    }
  >
> {
  const needle = query?.trim().toLowerCase();
  let scopedConnections: OnlineDeviceSnapshot[];
  if (targetDevice) {
    const resolved = resolveConnectedDevice(
      targetDevice,
      allowedDeviceIds,
      preferredOwnerUserId,
    );
    if (resolved.status === "ambiguous") {
      throw createAmbiguousDeviceError(targetDevice, resolved.candidates);
    }
    if (resolved.status === "not_found") return [];
    const snap = getOnlineDeviceSnapshot(resolved.device.deviceId);
    scopedConnections = snap ? [snap] : [];
  } else {
    scopedConnections = listOnlineDevices().filter(
      (snap) => !allowedDeviceIds || allowedDeviceIds.has(snap.deviceId),
    );
  }

  const nameCounts = new Map<string, number>();
  for (const conn of scopedConnections) {
    const key = conn.name.toLowerCase();
    nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
  }

  const scored: Array<{
    score: number;
    tool: DeviceToolInfo & {
      deviceId: string;
      deviceName: string;
      ownerName: string;
      qualifiedName: string;
    };
  }> = [];
  for (const conn of scopedConnections) {
    const hasCollision = (nameCounts.get(conn.name.toLowerCase()) ?? 0) > 1;
    const prefix = hasCollision ? `${conn.ownerName}/${conn.name}` : conn.name;
    for (const tool of conn.tools) {
      if (INTERNAL_DEVICE_RPC_TOOLS.has(tool.name)) continue;
      const haystack = `${tool.name} ${tool.description ?? ""} ${conn.name} ${conn.ownerName}`;
      const score = needle ? scoreToolSearchMatch(haystack, needle) : 1;
      if (score <= 0) continue;
      scored.push({
        score,
        tool: {
          ...tool,
          deviceId: conn.deviceId,
          deviceName: conn.name,
          ownerName: conn.ownerName,
          qualifiedName: `${prefix}__${tool.name}`,
        },
      });
    }
    if (conn.localMcpTools) {
      for (const [key, route] of conn.localMcpTools.entries()) {
        // Hard isolation: never expose a device owner's OAuth-backed local MCP tools to other org members.
        if (route.oauth && preferredOwnerUserId && conn.userId !== preferredOwnerUserId) {
          continue;
        }
        const haystack = `${key} ${route.serverName} ${route.toolName} ${route.description ?? ""} ${conn.name} ${conn.ownerName}`;
        const score = needle ? scoreToolSearchMatch(haystack, needle) : 1;
        if (score <= 0) continue;
        scored.push({
          score,
          tool: {
            name: key,
            description: route.description,
            inputSchema: route.inputSchema,
            deviceId: conn.deviceId,
            deviceName: conn.name,
            ownerName: conn.ownerName,
            qualifiedName: hasCollision ? `${prefix}__${key}` : key,
          },
        });
      }
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.tool);
}

export function findConnectedDevice(
  deviceIdOrName: string,
  allowedDeviceIds?: Set<string>,
  preferredOwnerUserId?: string,
): { deviceId: string; name: string } | null {
  const resolved = resolveConnectedDevice(
    deviceIdOrName,
    allowedDeviceIds,
    preferredOwnerUserId,
  );
  if (resolved.status !== "ok") return null;
  return { deviceId: resolved.device.deviceId, name: resolved.device.name };
}

async function callLocalDeviceTool(
  deviceId: string,
  toolName: string,
  args: Record<string, unknown>,
  expectedOwnerId?: string,
): Promise<unknown> {
  const conn = connections.get(deviceId);
  if (!conn || (expectedOwnerId !== undefined && expectedOwnerId !== conn.userId)) {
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

export async function callDeviceTool(
  deviceId: string,
  toolName: string,
  args: Record<string, unknown>,
  expectedOwnerId?: string,
): Promise<unknown> {
  if (connections.has(deviceId)) {
    return callLocalDeviceTool(deviceId, toolName, args, expectedOwnerId);
  }
  const rpc = rpcIfRemote(deviceId, { action: "callDeviceTool", deviceId, toolName, args, expectedOwnerId });
  if (rpc) return rpc;
  throw Object.assign(new Error("Device offline"), { code: "device_offline" });
}

export function initDeviceGatewayCluster(): void {
  if (deviceClusterInitialized) return;
  deviceClusterInitialized = true;
  registerRpcHandler<DeviceRpcCommand, unknown>(
    deviceRpcChannel(REPLICA_ID),
    async (cmd) => {
      switch (cmd.action) {
        case "callDeviceTool":
          return callLocalDeviceTool(cmd.deviceId, cmd.toolName, cmd.args, cmd.expectedOwnerId);
        case "refreshDeviceLocalMcpTools":
          await refreshLocalDeviceLocalMcpTools(cmd.deviceId);
          return { ok: true };
        case "closeDeviceConnection":
          return {
            closed: closeLocalDeviceConnection(
              cmd.deviceId,
              cmd.code,
              cmd.reason,
            ),
          };
        case "updateLiveDeviceName":
          return { updated: updateLocalLiveDeviceName(cmd.deviceId, cmd.name) };
        case "updateLiveDeviceOwner":
          return {
            updated: updateLocalLiveDeviceOwner(
              cmd.deviceId,
              cmd.ownerUserId,
              cmd.ownerName,
              cmd.name,
            ),
          };
      }
    },
  );
  subscribeJson(REDIS_CHANNELS.DEVICES_SYNC, async (raw) => {
    const msg = raw as Partial<DevicesSyncMessage>;
    if (msg.action === "upsert" && msg.device) {
      const snap = deserializeRemoteDevice(msg.device);
      if (!snap) return;
      if (await isReplicaAlive(snap.replicaId)) {
        remoteDevices.set(snap.deviceId, snap);
        // Evict any stale local socket if this device failed over to another replica.
        const staleLocal = connections.get(snap.deviceId);
        if (staleLocal && snap.replicaId !== REPLICA_ID) {
          connections.delete(snap.deviceId);
          staleLocal.abort.abort();
          try {
            staleLocal.close(1000, "replaced_on_other_replica");
          } catch {
            // best effort
          }
          void staleLocal.client.close().catch(() => undefined);
        }
      }
      return;
    }
    if (
      msg.action === "remove" &&
      typeof msg.deviceId === "string" &&
      typeof msg.replicaId === "string" &&
      msg.replicaId !== REPLICA_ID
    ) {
      const existing = remoteDevices.get(msg.deviceId);
      if (existing?.replicaId === msg.replicaId) {
        remoteDevices.delete(msg.deviceId);
      }
    }
  });
  registerHeartbeatCallback(async () => {
    await refreshAllLocalDevicesToRedis();
    await refreshRemoteDevicesFromRedis();
  });
  void refreshRemoteDevicesFromRedis();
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
        void removeDeviceFromRedis(deviceId);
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
        let ownerName: string;
        let resolvedDeviceId: string;
        let resolvedDeviceName: string;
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
              deviceName: devicePairingCodes.deviceName,
            });
          if (!codeRow) {
            ws.close(4001, "invalid_pairing_code");
            return;
          }
          ownerUserId = codeRow.userId;
          ownerName = await loadOwnerName(ownerUserId);
          resolvedDeviceId = crypto.randomUUID();
          issuedToken = `ovo_dev_${generateToken(24)}`;
          const preferredName = codeRow.deviceName?.trim() || hello.deviceName;
          resolvedDeviceName = preferredName;
          let inserted = false;
          for (let attempt = 0; attempt < 5; attempt += 1) {
            const candidateName = await allocateUniqueDeviceName(
              ownerUserId,
              preferredName,
            );
            try {
              await db.insert(devices).values({
                id: resolvedDeviceId,
                ownerUserId,
                name: candidateName,
                platform: hello.platform,
                capabilitiesJson: hello.capabilities,
                appVersion: hello.appVersion,
                deviceTokenHash: sha256Hex(issuedToken),
                lastSeenAt: now,
              });
              resolvedDeviceName = candidateName;
              inserted = true;
              break;
            } catch (error) {
              if (!isUniqueViolation(error) || attempt === 4) throw error;
            }
          }
          if (!inserted) {
            throw new Error("Could not allocate unique device name");
          }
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
          ownerName = await loadOwnerName(ownerUserId);
          resolvedDeviceId = deviceRow.id;
          resolvedDeviceName = deviceRow.name;
          // Preserve user-assigned device names across reconnects.
          await db
            .update(devices)
            .set({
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
        deviceId = resolvedDeviceId;
        const previous = connections.get(resolvedDeviceId);
        if (previous) {
          previous.abort.abort();
          try {
            previous.close(1000, "replaced_by_new_connection");
          } catch {
            // best effort
          }
          void previous.client.close().catch(() => undefined);
        }
        const liveConn: DeviceConnection = {
          deviceId: resolvedDeviceId,
          userId: ownerUserId,
          ownerName,
          name: resolvedDeviceName,
          client,
          transport,
          tools: [],
          localMcpTools: new Map(),
          abort: new AbortController(),
          close: (code, reason) => {
            ws.close(code ?? 1000, reason ?? "server_closed");
          },
        };
        // Register immediately once MCP connects so /api/devices reflects online
        // status before listTools() round-trip completes.
        connections.set(resolvedDeviceId, liveConn);
        void syncDeviceToRedis(liveConn);
        client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
          if (closed || connections.get(resolvedDeviceId) !== liveConn) return;
          try {
            const refreshed = await client.listTools();
            if (closed || connections.get(resolvedDeviceId) !== liveConn) return;
            liveConn.tools = (refreshed.tools ?? []).map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            }));
            void syncDeviceToRedis(liveConn);
          } catch {
            // ignore transient refresh failure
          }
          await refreshDeviceLocalMcpTools(resolvedDeviceId);
        });
        const toolsResult = await client.listTools();
        if (closed || connections.get(resolvedDeviceId) !== liveConn) {
          return;
        }
        liveConn.tools = (toolsResult.tools ?? []).map((tool) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
        void syncDeviceToRedis(liveConn);
        await recordDeviceStatusEvent(resolvedDeviceId, resolvedDeviceName, "online");
        if (closed || connections.get(resolvedDeviceId) !== liveConn) {
          return;
        }
        void refreshDeviceLocalMcpTools(resolvedDeviceId);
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
