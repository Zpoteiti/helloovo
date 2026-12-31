import { Redis } from "ioredis";
import { config } from "../config.js";

export const REPLICA_ID =
  config.replicaId?.trim() || `replica_${crypto.randomUUID()}`;

const REPLICA_ALIVE_TTL_SECONDS = 45;
const REPLICA_HEARTBEAT_MS = 15_000;
const DEFAULT_RPC_TIMEOUT_MS = 15_000;

export const REDIS_CHANNELS = {
  RUN_EVENTS: "ovo:run-events",
  CHANNELS_CMD: "ovo:channels:cmd",
  DEVICES_SYNC: "ovo:devices:sync",
  CTRL_CANCEL_RUN: "ovo:ctrl:cancel-run",
  CTRL_KILL_TASK: "ovo:ctrl:kill-task",
  CTRL_STEER_TASK: "ovo:ctrl:steer-task",
  CTRL_WAKE_PROGRESS: "ovo:ctrl:wake-progress",
  CTRL_EVICT_SANDBOX: "ovo:ctrl:evict-sandbox",
  CTRL_SKILLS_INVALIDATE: "ovo:ctrl:skills-invalidate",
} as const;

export function deviceRpcChannel(replicaId: string): string {
  return `ovo:device:cmd:${replicaId}`;
}

export function approvalRpcChannel(replicaId: string): string {
  return `ovo:approval:cmd:${replicaId}`;
}

export function askQuestionRpcChannel(replicaId: string): string {
  return `ovo:askq:cmd:${replicaId}`;
}

export function rpcReplyChannel(replicaId: string): string {
  return `ovo:rpc:reply:${replicaId}`;
}

export function replicaAliveKey(replicaId: string): string {
  return `ovo:replica:${replicaId}:alive`;
}

export interface RedisLikeClient {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: (string | number)[]): Promise<unknown>;
  incr(key: string): Promise<number>;
  incrby(key: string, increment: number): Promise<number>;
  del(...keys: string[]): Promise<number>;
  exists(...keys: string[]): Promise<number>;
  getdel(key: string): Promise<string | null>;
  mget(...keys: string[]): Promise<(string | null)[]>;
  sadd(key: string, ...members: string[]): Promise<number>;
  srem(key: string, ...members: string[]): Promise<number>;
  smembers(key: string): Promise<string[]>;
  hset(key: string, ...args: string[]): Promise<number>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, ...fields: string[]): Promise<number>;
  xadd(key: string, ...args: (string | number)[]): Promise<string | null>;
  xrange(key: string, start: string, end: string): Promise<Array<[string, string[]]>>;
  expire(key: string, seconds: number): Promise<number>;
  publish(channel: string, message: string): Promise<number>;
  ping(): Promise<string>;
  eval(script: string, numkeys: number, ...args: (string | number)[]): Promise<unknown>;
  scan(
    cursor: string | number,
    ...args: (string | number)[]
  ): Promise<[string, string[]]>;
  quit(): Promise<unknown>;
  disconnect?(): void;
}

export interface RedisSubLikeClient {
  subscribe(...channels: string[]): Promise<unknown>;
  unsubscribe(...channels: string[]): Promise<unknown>;
  on(event: "message", listener: (channel: string, message: string) => void): unknown;
  on(event: "ready" | "reconnecting" | "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  quit(): Promise<unknown>;
  disconnect?(): void;
}

type JsonHandler = (payload: unknown) => void | Promise<void>;

interface RpcRequestEnvelope {
  correlationId: string;
  replyTo: string;
  payload: unknown;
}

interface RpcReplyEnvelope {
  correlationId: string;
  ok: boolean;
  result?: unknown;
  error?: { code?: string; message?: string };
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

const DELETE_IF_MATCH_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

/** Compare and delete in one Redis operation so a newer owner is never cleared. */
export async function deleteRedisKeyIfMatch(key: string, value: string, client = getRedisClient()): Promise<boolean> {
  return Number(await client.eval(DELETE_IF_MATCH_LUA, 1, key, value)) === 1;
}

let cmdClient: RedisLikeClient | null = null;
let subClient: RedisSubLikeClient | null = null;
let initialized = false;
let testMode = false;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let replyChannelBound = false;

const channelListeners = new Map<string, Set<JsonHandler>>();
const rpcHandlers = new Map<string, (payload: unknown) => Promise<unknown>>();
const pendingRpcs = new Map<string, PendingRpc>();
const heartbeatCallbacks = new Set<() => void | Promise<void>>();

export function getRedisClient(): RedisLikeClient {
  if (!cmdClient) {
    throw Object.assign(
      new Error("Redis client is not initialized; call initRedis() first"),
      { code: "redis_unavailable" },
    );
  }
  return cmdClient;
}

export function registerHeartbeatCallback(fn: () => void | Promise<void>): () => void {
  heartbeatCallbacks.add(fn);
  return () => {
    heartbeatCallbacks.delete(fn);
  };
}

function handleSubMessage(channel: string, raw: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return;
  }

  if (channel === rpcReplyChannel(REPLICA_ID)) {
    const reply = parsed as Partial<RpcReplyEnvelope>;
    if (!reply.correlationId) return;
    const pending = pendingRpcs.get(reply.correlationId);
    if (!pending) return;
    if (reply.ok) {
      pending.resolve(reply.result);
    } else {
      const err = Object.assign(
        new Error(reply.error?.message || "Cluster RPC failed"),
        { code: reply.error?.code || "rpc_error" },
      );
      pending.reject(err);
    }
    return;
  }

  const rpcHandler = rpcHandlers.get(channel);
  if (rpcHandler) {
    const env = parsed as Partial<RpcRequestEnvelope>;
    if (env.correlationId && env.replyTo) {
      const correlationId = env.correlationId;
      const replyTo = env.replyTo;
      void (async () => {
        try {
          const result = await rpcHandler(env.payload);
          await publishJson(replyTo, {
            correlationId,
            ok: true,
            result,
          } satisfies RpcReplyEnvelope);
        } catch (error) {
          const errObj = error as { code?: unknown; message?: unknown };
          await publishJson(replyTo, {
            correlationId,
            ok: false,
            error: {
              code: typeof errObj?.code === "string" ? errObj.code : "rpc_error",
              message:
                error instanceof Error ? error.message : String(error ?? "RPC error"),
            },
          } satisfies RpcReplyEnvelope);
        }
      })();
      return;
    }
  }

  const handlers = channelListeners.get(channel);
  if (!handlers || handlers.size === 0) return;
  for (const handler of handlers) {
    try {
      const maybePromise = handler(parsed);
      if (maybePromise && typeof (maybePromise as Promise<void>).catch === "function") {
        void (maybePromise as Promise<void>).catch(() => undefined);
      }
    } catch {
      // Never break sibling subscribers.
    }
  }
}

async function ensureChannelSubscribed(channel: string): Promise<void> {
  if (!subClient) return;
  try {
    await subClient.subscribe(channel);
  } catch (error) {
    console.warn(
      `[redis] subscribe failed for ${channel}:`,
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function resubscribeAll(): Promise<void> {
  if (!subClient) return;
  const channels = new Set<string>([
    ...channelListeners.keys(),
    ...rpcHandlers.keys(),
  ]);
  if (replyChannelBound || channels.size > 0) {
    channels.add(rpcReplyChannel(REPLICA_ID));
  }
  if (channels.size === 0) return;
  try {
    await subClient.subscribe(...channels);
  } catch (error) {
    console.warn(
      "[redis] resubscribe failed:",
      error instanceof Error ? error.message : String(error),
    );
  }
}

async function refreshReplicaHeartbeat(): Promise<void> {
  if (!cmdClient) return;
  try {
    await cmdClient.set(
      replicaAliveKey(REPLICA_ID),
      new Date().toISOString(),
      "EX",
      REPLICA_ALIVE_TTL_SECONDS,
    );
  } catch {
    // Best-effort heartbeat; next tick retries.
  }
  for (const cb of heartbeatCallbacks) {
    try {
      await cb();
    } catch {
      // Individual callbacks handle their own errors.
    }
  }
}

function startHeartbeat(): void {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  void refreshReplicaHeartbeat();
  heartbeatTimer = setInterval(() => {
    void refreshReplicaHeartbeat();
  }, REPLICA_HEARTBEAT_MS);
  heartbeatTimer.unref?.();
}

export async function initRedis(redisUrl = config.redisUrl): Promise<void> {
  if (initialized) return;
  const url = redisUrl?.trim();
  if (!url) {
    if (config.nodeEnv === "test") return;
    throw new Error("REDIS_URL is required to initialize Redis");
  }

  const options = {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    retryStrategy: (times: number) => Math.min(2_000, times * 200),
    lazyConnect: true,
  };
  const cmd = new Redis(url, options);
  const sub = new Redis(url, options);
  cmd.on("error", (err) => {
    console.warn("[redis] cmd client error:", err.message);
  });
  sub.on("error", (err) => {
    console.warn("[redis] sub client error:", err.message);
  });
  sub.on("message", handleSubMessage);
  sub.on("ready", () => {
    void resubscribeAll();
  });

  await Promise.all([cmd.connect(), sub.connect()]);
  cmdClient = cmd as unknown as RedisLikeClient;
  subClient = sub as unknown as RedisSubLikeClient;
  initialized = true;
  replyChannelBound = true;
  await ensureChannelSubscribed(rpcReplyChannel(REPLICA_ID));
  await resubscribeAll();
  startHeartbeat();
  console.log(`[redis] connected (replica=${REPLICA_ID})`);
}

export function setRedisClientsForTests(
  cmd: RedisLikeClient | null,
  sub: RedisSubLikeClient | null,
): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  cmdClient = cmd;
  subClient = sub;
  initialized = cmd !== null;
  testMode = true;
  channelListeners.clear();
  rpcHandlers.clear();
  for (const pending of pendingRpcs.values()) {
    pending.reject(new Error("Redis reset for tests"));
  }
  pendingRpcs.clear();
  heartbeatCallbacks.clear();
  replyChannelBound = false;
  if (sub) {
    sub.on("message", handleSubMessage);
    replyChannelBound = true;
    void sub.subscribe(rpcReplyChannel(REPLICA_ID));
  }
}

export async function closeRedis(): Promise<void> {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  for (const pending of pendingRpcs.values()) {
    pending.reject(new Error("Redis closed"));
  }
  pendingRpcs.clear();
  const cmd = cmdClient;
  const sub = subClient;
  if (cmd && !testMode) {
    await cmd.del(replicaAliveKey(REPLICA_ID)).catch(() => undefined);
  }
  cmdClient = null;
  subClient = null;
  initialized = false;
  testMode = false;
  replyChannelBound = false;
  channelListeners.clear();
  rpcHandlers.clear();
  heartbeatCallbacks.clear();
  await Promise.allSettled([
    sub ? sub.quit() : Promise.resolve(),
    cmd ? cmd.quit() : Promise.resolve(),
  ]);
}

export async function checkRedisHealth(): Promise<boolean> {
  if (!cmdClient) return false;
  try {
    const res = await cmdClient.ping();
    return res === "PONG";
  } catch {
    return false;
  }
}

export async function publishJson(channel: string, payload: unknown): Promise<number> {
  if (!cmdClient) return 0;
  try {
    return await cmdClient.publish(channel, JSON.stringify(payload));
  } catch (error) {
    console.warn(
      `[redis] publish failed for ${channel}:`,
      error instanceof Error ? error.message : String(error),
    );
    return 0;
  }
}

export function subscribeJson(channel: string, handler: JsonHandler): () => void {
  let set = channelListeners.get(channel);
  const needsSubscribe = !set;
  if (!set) {
    set = new Set();
    channelListeners.set(channel, set);
  }
  set.add(handler);
  if (needsSubscribe && subClient) {
    void ensureChannelSubscribed(channel);
  }
  return () => {
    const current = channelListeners.get(channel);
    if (!current) return;
    current.delete(handler);
    if (current.size === 0) {
      channelListeners.delete(channel);
      if (subClient) {
        void subClient.unsubscribe(channel).catch(() => undefined);
      }
    }
  };
}

export function registerRpcHandler<TReq = unknown, TRes = unknown>(
  channel: string,
  handler: (payload: TReq) => Promise<TRes>,
): () => void {
  rpcHandlers.set(channel, handler as (payload: unknown) => Promise<unknown>);
  if (subClient) {
    void ensureChannelSubscribed(channel);
  }
  return () => {
    if (rpcHandlers.get(channel) === handler) {
      rpcHandlers.delete(channel);
      if (subClient) {
        void subClient.unsubscribe(channel).catch(() => undefined);
      }
    }
  };
}

export async function sendRpcToChannel<TReq, TRes>(
  channel: string,
  payload: TReq,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): Promise<TRes> {
  if (!cmdClient || !subClient) {
    throw Object.assign(new Error("Redis RPC unavailable"), { code: "redis_unavailable" });
  }
  if (!replyChannelBound) {
    replyChannelBound = true;
    await ensureChannelSubscribed(rpcReplyChannel(REPLICA_ID));
  }
  const correlationId = crypto.randomUUID();
  const replyTo = rpcReplyChannel(REPLICA_ID);
  // The reply, timeout or shutdown can win while PUBLISH is still in flight.
  // Observe the same promise immediately regardless of acknowledgement order.
  let timer: ReturnType<typeof setTimeout>;
  return new Promise<TRes>((resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        Object.assign(new Error(`Cluster RPC timeout on ${channel}`), {
          code: "rpc_timeout",
        }),
      );
    }, timeoutMs);
    timer.unref?.();
    pendingRpcs.set(correlationId, {
      resolve: resolve as (v: unknown) => void,
      reject,
    });
    void publishJson(channel, { correlationId, replyTo, payload } satisfies RpcRequestEnvelope).then((receivers) => {
      if (receivers === 0) {
        reject(Object.assign(new Error(`No active listener on ${channel}`), {
          code: "rpc_no_listener",
        }));
      }
    });
  }).finally(() => {
    clearTimeout(timer);
    pendingRpcs.delete(correlationId);
  });
}

export async function sendRpcToReplica<TReq, TRes>(
  targetReplicaId: string,
  channel: string,
  payload: TReq,
  timeoutMs = DEFAULT_RPC_TIMEOUT_MS,
): Promise<TRes> {
  if (targetReplicaId === REPLICA_ID) {
    const handler = rpcHandlers.get(channel);
    if (!handler) {
      throw Object.assign(new Error(`No local RPC handler for ${channel}`), {
        code: "rpc_no_listener",
      });
    }
    return (await handler(payload)) as TRes;
  }
  return sendRpcToChannel<TReq, TRes>(channel, payload, timeoutMs);
}

export async function isReplicaAlive(replicaId: string): Promise<boolean> {
  if (replicaId === REPLICA_ID) return true;
  const client = getRedisClient();
  try {
    return (await client.exists(replicaAliveKey(replicaId))) > 0;
  } catch {
    return false;
  }
}

export async function listAliveReplicaIds(): Promise<string[]> {
  const client = getRedisClient();
  const alive = new Set<string>([REPLICA_ID]);
  let cursor = "0";
  try {
    do {
      const [nextCursor, keys] = await client.scan(
        cursor,
        "MATCH",
        "ovo:replica:*:alive",
        "COUNT",
        50,
      );
      cursor = nextCursor;
      for (const key of keys) {
        const prefix = "ovo:replica:";
        const suffix = ":alive";
        if (key.startsWith(prefix) && key.endsWith(suffix)) {
          alive.add(key.slice(prefix.length, -suffix.length));
        }
      }
    } while (cursor !== "0");
  } catch {
    // Return at least self on transient scan failure.
  }
  return [...alive];
}

export async function hasAnyOtherAliveReplica(): Promise<boolean> {
  const ids = await listAliveReplicaIds();
  return ids.some((id) => id !== REPLICA_ID);
}

export async function withRedisLock<T>(
  lockKey: string,
  fn: (assertHeld: () => Promise<void>) => Promise<T>,
  options: { ttlSeconds?: number; waitMs?: number; retryMs?: number; renew?: boolean } = {},
): Promise<T> {
  const client = getRedisClient();
  const ttlSeconds = options.ttlSeconds ?? 60;
  const waitMs = options.waitMs ?? 30_000;
  const retryMs = options.retryMs ?? 150;
  const token = crypto.randomUUID();
  const deadline = Date.now() + waitMs;
  let acquired = false;
  while (Date.now() < deadline) {
    const res = await client.set(lockKey, token, "NX", "EX", ttlSeconds);
    if (res === "OK") {
      acquired = true;
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, retryMs));
  }
  if (!acquired) {
    throw Object.assign(new Error(`Timed out acquiring distributed lock ${lockKey}`), {
      code: "lock_timeout",
    });
  }
  const renew = options.renew ? setInterval(() => {
    void client.eval(
      'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) end return 0',
      1, lockKey, token, ttlSeconds,
    ).catch((error) => console.warn(`[redis] renewal failed for ${lockKey}`, error));
  }, Math.max(1000, ttlSeconds * 300)) : null;
  renew?.unref();
  const assertHeld = async () => {
    if (await client.get(lockKey) !== token) {
      throw Object.assign(new Error("Distributed lock expired"), { code: "lock_expired" });
    }
  };
  try {
    const result = await fn(assertHeld);
    if (renew) await assertHeld();
    return result;
  } finally {
    if (renew) clearInterval(renew);
    await deleteRedisKeyIfMatch(lockKey, token, client).catch((err) => console.warn(`[redis] unlock failed key=${lockKey}`, err));
  }
}
