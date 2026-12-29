import {
  REDIS_CHANNELS,
  REPLICA_ID,
  getRedisClient,
  publishJson,
  registerHeartbeatCallback,
  subscribeJson,
} from "../infra/redis.js";

export interface ActiveSandboxEntry {
  runId: string;
  userId: string;
  mountedWorkspaceIds: ReadonlySet<string>;
  evict: () => Promise<void>;
}

export interface WarmSandboxRecord {
  sandboxId: string;
  nodeId?: string;
  conversationId: string;
  userId: string;
  mountedWorkspaceIds: string[];
  createdAt: number;
  lastUsedAt: number;
  /** Ephemeral entries count toward maxActive while locked but never bind a conversation key. */
  ephemeral?: boolean;
}

interface EvictSandboxMessage {
  scope: "workspace" | "user";
  workspaceId?: string;
  userId?: string;
  excludeUserIds?: string[];
  onlyUserIds?: string[];
  originReplicaId: string;
}

const WARM_HASH_KEY = "ovo:sandbox:warm";
const WARM_BUSY_TTL_SECONDS = 600;
const IDLE_SWEEP_LOCK_KEY = "ovo:sandbox:idle-sweep-lock";
const IDLE_SWEEP_THROTTLE_SECONDS = 30;
const TEARDOWN_GUARD_TTL_SECONDS = 120;

const ACQUIRE_SHARED_LEASE_LUA = `
if redis.call("exists", KEYS[2]) == 1 then
  return -1
end
local nowMs = tonumber(ARGV[2])
local entries = redis.call("hgetall", KEYS[1])
for i = 1, #entries, 2 do
  local exp = tonumber(entries[i + 1])
  if not exp or exp <= nowMs then
    redis.call("hdel", KEYS[1], entries[i])
  end
end
redis.call("hset", KEYS[1], ARGV[1], ARGV[3])
redis.call("expire", KEYS[1], ARGV[4])
return redis.call("hlen", KEYS[1])
`;

const RENEW_SHARED_LEASE_LUA = `
local cur = redis.call("hget", KEYS[1], ARGV[1])
if not cur then
  return 0
end
redis.call("hset", KEYS[1], ARGV[1], ARGV[2])
redis.call("expire", KEYS[1], ARGV[3])
return 1
`;

const RELEASE_SHARED_LEASE_LUA = `
local removed = redis.call("hdel", KEYS[1], ARGV[1])
if redis.call("hlen", KEYS[1]) == 0 then
  redis.call("del", KEYS[1])
end
return removed
`;

const ACQUIRE_TEARDOWN_GUARD_LUA = `
if redis.call("exists", KEYS[2]) == 1 then
  return 0
end
local nowMs = tonumber(ARGV[2])
local entries = redis.call("hgetall", KEYS[1])
local alive = 0
for i = 1, #entries, 2 do
  local exp = tonumber(entries[i + 1])
  if not exp or exp <= nowMs then
    redis.call("hdel", KEYS[1], entries[i])
  else
    alive = alive + 1
  end
end
if alive > 0 then
  return 0
end
redis.call("del", KEYS[1])
redis.call("set", KEYS[2], ARGV[1], "EX", ARGV[3])
return 1
`;

const RELEASE_TEARDOWN_GUARD_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

function warmConvKey(conversationId: string): string {
  return `ovo:sandbox:conv:${conversationId}`;
}

function warmLeasesKey(sandboxId: string): string {
  return `ovo:sandbox:leases:${sandboxId}`;
}

function warmTeardownKey(sandboxId: string): string {
  return `ovo:sandbox:teardown:${sandboxId}`;
}

const activeSandboxes = new Map<string, ActiveSandboxEntry>();
/** Locally owned shared leases (`sandboxId -> Set<leaseToken>`) renewed on replica heartbeat. */
const ownedWarmLeases = new Map<string, Set<string>>();
/** Optional keep-alive callbacks per sandboxId (e.g. periodic OpenSandbox renew while leased). */
const leaseRenewCallbacks = new Map<string, () => Promise<void>>();
let unsubscribeEvict: (() => void) | null = null;
let unregisterSandboxHeartbeat: (() => void) | null = null;
let warmSandboxKiller: ((sandboxId: string, nodeId?: string) => Promise<void>) | null = null;
let beforeIdleKillHook: ((record: WarmSandboxRecord) => Promise<void>) | null = null;
let defaultWarmTtlSeconds = 0;

function trackOwnedLease(sandboxId: string, leaseToken: string): void {
  let set = ownedWarmLeases.get(sandboxId);
  if (!set) {
    set = new Set();
    ownedWarmLeases.set(sandboxId, set);
  }
  set.add(leaseToken);
}

function untrackOwnedLease(sandboxId: string, leaseToken: string): void {
  const set = ownedWarmLeases.get(sandboxId);
  if (!set) return;
  set.delete(leaseToken);
  if (set.size === 0) ownedWarmLeases.delete(sandboxId);
}

export function setWarmSandboxKiller(
  killer: ((sandboxId: string, nodeId?: string) => Promise<void>) | null,
): void {
  warmSandboxKiller = killer;
}

export function setBeforeIdleKillHook(
  hook: ((record: WarmSandboxRecord) => Promise<void>) | null,
): void {
  beforeIdleKillHook = hook;
}

export function setWarmSandboxIdleTtlSeconds(ttlSeconds: number): void {
  defaultWarmTtlSeconds = Math.max(0, Math.floor(ttlSeconds));
}

export function setSandboxLeaseKeepAlive(
  sandboxId: string,
  fn: (() => Promise<void>) | null,
): void {
  if (fn) leaseRenewCallbacks.set(sandboxId, fn);
  else leaseRenewCallbacks.delete(sandboxId);
}

async function listWarmSandboxRecords(): Promise<WarmSandboxRecord[]> {
  try {
    const client = getRedisClient();
    const raw = await client.hgetall(WARM_HASH_KEY);
    const out: WarmSandboxRecord[] = [];
    for (const value of Object.values(raw)) {
      try {
        const parsed = JSON.parse(value) as WarmSandboxRecord;
        if (parsed && typeof parsed.sandboxId === "string") {
          out.push(parsed);
        }
      } catch {
        // Ignore malformed entries.
      }
    }
    return out;
  } catch (err) {
    console.warn("[sandbox-registry] list failed", err);
    return [];
  }
}

export async function getWarmSandboxForConversation(
  conversationId: string,
): Promise<WarmSandboxRecord | null> {
  try {
    const client = getRedisClient();
    const sandboxId = await client.get(warmConvKey(conversationId));
    if (!sandboxId) return null;
    const raw = await client.hget(WARM_HASH_KEY, sandboxId);
    if (!raw) {
      await client.del(warmConvKey(conversationId));
      return null;
    }
    return JSON.parse(raw) as WarmSandboxRecord;
  } catch (err) {
    console.warn(`[sandbox-registry] lookup failed conv=${conversationId}`, err);
    return null;
  }
}

export async function acquireWarmSandboxLock(
  sandboxId: string,
  leaseToken: string,
): Promise<boolean> {
  try {
    const client = getRedisClient();
    const nowMs = Date.now();
    const expiresAtMs = nowMs + WARM_BUSY_TTL_SECONDS * 1000;
    const res = await client.eval(
      ACQUIRE_SHARED_LEASE_LUA,
      2,
      warmLeasesKey(sandboxId),
      warmTeardownKey(sandboxId),
      leaseToken,
      String(nowMs),
      String(expiresAtMs),
      String(WARM_BUSY_TTL_SECONDS + 60),
    );
    if (Number(res) > 0) {
      trackOwnedLease(sandboxId, leaseToken);
      return true;
    }
    return false;
  } catch (err) {
    console.warn(`[sandbox-registry] lease acquire failed sandbox=${sandboxId}`, err);
    return false;
  }
}

export async function releaseWarmSandboxLock(
  sandboxId: string,
  leaseToken: string,
): Promise<void> {
  untrackOwnedLease(sandboxId, leaseToken);
  try {
    const client = getRedisClient();
    await client.eval(RELEASE_SHARED_LEASE_LUA, 1, warmLeasesKey(sandboxId), leaseToken);
  } catch {
    // Ignore transient Redis errors; lease expires automatically.
  }
}

export async function acquireWarmSandboxTeardownGuard(
  sandboxId: string,
  guardToken: string,
): Promise<boolean> {
  try {
    const client = getRedisClient();
    const res = await client.eval(
      ACQUIRE_TEARDOWN_GUARD_LUA,
      2,
      warmLeasesKey(sandboxId),
      warmTeardownKey(sandboxId),
      guardToken,
      String(Date.now()),
      String(TEARDOWN_GUARD_TTL_SECONDS),
    );
    return Number(res) === 1;
  } catch (err) {
    console.warn(`[sandbox-registry] teardown guard failed sandbox=${sandboxId}`, err);
    return false;
  }
}

export async function releaseWarmSandboxTeardownGuard(
  sandboxId: string,
  guardToken: string,
): Promise<void> {
  try {
    const client = getRedisClient();
    await client.eval(RELEASE_TEARDOWN_GUARD_LUA, 1, warmTeardownKey(sandboxId), guardToken);
  } catch {
    // Ignore transient Redis errors; guard expires automatically.
  }
}

export async function getActiveWarmLeaseCount(sandboxId: string): Promise<number> {
  try {
    const client = getRedisClient();
    const raw = await client.hgetall(warmLeasesKey(sandboxId));
    const nowMs = Date.now();
    let count = 0;
    for (const [token, expRaw] of Object.entries(raw)) {
      const exp = Number(expRaw);
      if (Number.isFinite(exp) && exp > nowMs) count += 1;
      else await client.hdel(warmLeasesKey(sandboxId), token).catch(() => undefined);
    }
    return count;
  } catch {
    return 0;
  }
}

/**
 * Release any warm-sandbox shared lease currently owned by `leaseToken` (using Lua
 * so leases held by other live holders are never disturbed).
 */
export async function releaseWarmSandboxLockByRunId(
  leaseToken: string,
): Promise<number> {
  if (!leaseToken) return 0;
  for (const [sandboxId, tokens] of ownedWarmLeases.entries()) {
    tokens.delete(leaseToken);
    if (tokens.size === 0) ownedWarmLeases.delete(sandboxId);
  }
  try {
    const client = getRedisClient();
    const records = await listWarmSandboxRecords();
    let released = 0;
    for (const rec of records) {
      const res = await client.eval(
        RELEASE_SHARED_LEASE_LUA,
        1,
        warmLeasesKey(rec.sandboxId),
        leaseToken,
      );
      if (Number(res) > 0) released += 1;
    }
    return released;
  } catch (err) {
    console.warn(`[sandbox-registry] lease release by run failed run=${leaseToken}`, err);
    return 0;
  }
}

export async function registerWarmSandbox(
  record: WarmSandboxRecord,
  leaseToken: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const client = getRedisClient();
    await client.hset(WARM_HASH_KEY, record.sandboxId, JSON.stringify(record));
    if (!record.ephemeral && record.conversationId) {
      await client.set(warmConvKey(record.conversationId), record.sandboxId, "EX", ttlSeconds);
    }
    const expiresAtMs = Date.now() + WARM_BUSY_TTL_SECONDS * 1000;
    await client.hset(warmLeasesKey(record.sandboxId), leaseToken, String(expiresAtMs));
    await client.expire(warmLeasesKey(record.sandboxId), WARM_BUSY_TTL_SECONDS + 60);
    trackOwnedLease(record.sandboxId, leaseToken);
  } catch (err) {
    console.warn(`[sandbox-registry] register failed sandbox=${record.sandboxId}`, err);
  }
}

export async function parkWarmSandbox(
  record: WarmSandboxRecord,
  leaseToken: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const client = getRedisClient();
    // Do not resurrect a container that was evicted while this holder was active.
    const existing = await client.hget(WARM_HASH_KEY, record.sandboxId);
    if (!existing) return;
    const updated: WarmSandboxRecord = { ...record, lastUsedAt: Date.now() };
    await client.hset(WARM_HASH_KEY, updated.sandboxId, JSON.stringify(updated));
    await client.set(warmConvKey(updated.conversationId), updated.sandboxId, "EX", ttlSeconds);
  } catch (err) {
    console.warn(`[sandbox-registry] park failed sandbox=${record.sandboxId}`, err);
  } finally {
    await releaseWarmSandboxLock(record.sandboxId, leaseToken);
  }
}

export async function removeWarmSandbox(
  sandboxId: string,
  conversationId?: string,
): Promise<void> {
  ownedWarmLeases.delete(sandboxId);
  leaseRenewCallbacks.delete(sandboxId);
  try {
    const client = getRedisClient();
    await client.hdel(WARM_HASH_KEY, sandboxId);
    if (conversationId) {
      const current = await client.get(warmConvKey(conversationId));
      if (current === sandboxId) {
        await client.del(warmConvKey(conversationId));
      }
    }
    await client.del(warmLeasesKey(sandboxId));
  } catch {
    // Best-effort cleanup.
  }
}

async function teardownIdleRecord(
  rec: WarmSandboxRecord,
  guardToken: string,
  killById: (sandboxId: string, nodeId?: string) => Promise<void>,
): Promise<boolean> {
  const guarded = await acquireWarmSandboxTeardownGuard(rec.sandboxId, guardToken);
  if (!guarded) return false;
  try {
    if (beforeIdleKillHook && !rec.ephemeral) {
      await beforeIdleKillHook(rec).catch((err) => {
        console.warn(`[sandbox-registry] beforeIdleKill failed sandbox=${rec.sandboxId}`, err);
      });
    }
    await removeWarmSandbox(rec.sandboxId, rec.conversationId);
    await killById(rec.sandboxId, rec.nodeId).catch(() => undefined);
    return true;
  } finally {
    await releaseWarmSandboxTeardownGuard(rec.sandboxId, guardToken);
  }
}

export async function evictLruWarmSandboxIfNeeded(opts: {
  maxActive: number;
  warmTtlSeconds: number;
  killById: (sandboxId: string, nodeId?: string) => Promise<void>;
}): Promise<void> {
  if (opts.maxActive <= 0) return;
  const now = Date.now();
  const maxIdleMs = Math.max(opts.warmTtlSeconds, 60) * 1000;
  const records = await listWarmSandboxRecords();
  const alive: WarmSandboxRecord[] = [];
  for (const rec of records) {
    if (now - rec.lastUsedAt > maxIdleMs) {
      const guard = `exp-${REPLICA_ID}-${crypto.randomUUID()}`;
      if (await teardownIdleRecord(rec, guard, opts.killById)) continue;
    }
    alive.push(rec);
  }
  if (alive.length < opts.maxActive) return;

  alive.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  let remaining = alive.length;
  for (const candidate of alive) {
    if (remaining < opts.maxActive) return;
    const guard = `lru-${REPLICA_ID}-${crypto.randomUUID()}`;
    if (await teardownIdleRecord(candidate, guard, opts.killById)) {
      remaining -= 1;
    }
  }
  if (remaining >= opts.maxActive) {
    throw new Error("OpenSandbox max active sandboxes reached");
  }
}

export async function sweepIdleWarmSandboxes(opts?: {
  warmTtlSeconds?: number;
  killById?: (sandboxId: string, nodeId?: string) => Promise<void>;
  skipThrottle?: boolean;
}): Promise<number> {
  const ttlSeconds = opts?.warmTtlSeconds ?? defaultWarmTtlSeconds;
  const killer = opts?.killById ?? warmSandboxKiller;
  if (ttlSeconds <= 0 || !killer) return 0;
  if (!opts?.skipThrottle) {
    try {
      const claimed = await getRedisClient().set(
        IDLE_SWEEP_LOCK_KEY,
        REPLICA_ID,
        "NX",
        "EX",
        IDLE_SWEEP_THROTTLE_SECONDS,
      );
      if (claimed !== "OK") return 0;
    } catch {
      return 0;
    }
  }
  const now = Date.now();
  const maxIdleMs = Math.max(ttlSeconds, 60) * 1000;
  const records = await listWarmSandboxRecords();
  let swept = 0;
  for (const rec of records) {
    if (now - rec.lastUsedAt <= maxIdleMs) continue;
    const guard = `idle-${REPLICA_ID}-${crypto.randomUUID()}`;
    if (await teardownIdleRecord(rec, guard, killer)) swept += 1;
  }
  return swept;
}

async function evictIdleWarmSandboxesMatching(
  predicate: (record: WarmSandboxRecord) => boolean,
): Promise<number> {
  const records = await listWarmSandboxRecords();
  let count = 0;
  for (const rec of records) {
    if (!predicate(rec)) continue;
    await removeWarmSandbox(rec.sandboxId, rec.conversationId);
    if (warmSandboxKiller) {
      await (rec.nodeId !== undefined
        ? warmSandboxKiller(rec.sandboxId, rec.nodeId)
        : warmSandboxKiller(rec.sandboxId)
      ).catch(() => undefined);
    }
    count += 1;
  }
  return count;
}

async function evictLocalSandboxesForWorkspace(
  workspaceId: string,
  opts: { excludeUserIds?: ReadonlySet<string>; onlyUserIds?: ReadonlySet<string> } = {},
): Promise<number> {
  const targets: ActiveSandboxEntry[] = [];
  for (const entry of activeSandboxes.values()) {
    if (!entry.mountedWorkspaceIds.has(workspaceId)) continue;
    if (opts.excludeUserIds?.has(entry.userId)) continue;
    if (opts.onlyUserIds && !opts.onlyUserIds.has(entry.userId)) continue;
    targets.push(entry);
  }
  await Promise.all(
    targets.map(async (entry) => {
      activeSandboxes.delete(entry.runId);
      await entry.evict().catch(() => undefined);
    }),
  );
  return targets.length;
}

async function evictLocalSandboxesForUser(userId: string): Promise<number> {
  const targets: ActiveSandboxEntry[] = [];
  for (const entry of activeSandboxes.values()) {
    if (entry.userId === userId) targets.push(entry);
  }
  await Promise.all(
    targets.map(async (entry) => {
      activeSandboxes.delete(entry.runId);
      await entry.evict().catch(() => undefined);
    }),
  );
  return targets.length;
}

/**
 * Renew TTL on all shared warm leases held locally by this replica, plus run
 * any active container keep-alive renew callback.
 */
export async function renewOwnedWarmSandboxLocks(): Promise<number> {
  if (ownedWarmLeases.size === 0) return 0;
  let client: ReturnType<typeof getRedisClient>;
  try {
    client = getRedisClient();
  } catch {
    return 0;
  }
  const expiresAtMs = Date.now() + WARM_BUSY_TTL_SECONDS * 1000;
  const tasks: Array<Promise<void>> = [];
  let renewed = 0;
  for (const [sandboxId, tokens] of [...ownedWarmLeases.entries()]) {
    for (const leaseToken of [...tokens]) {
      tasks.push(
        client
          .eval(
            RENEW_SHARED_LEASE_LUA,
            1,
            warmLeasesKey(sandboxId),
            leaseToken,
            String(expiresAtMs),
            String(WARM_BUSY_TTL_SECONDS + 60),
          )
          .then((res) => {
            if (Number(res) > 0) renewed += 1;
            else untrackOwnedLease(sandboxId, leaseToken);
          })
          .catch(() => undefined),
      );
    }
    const keepAlive = leaseRenewCallbacks.get(sandboxId);
    if (keepAlive) {
      tasks.push(keepAlive().catch(() => undefined));
    }
  }
  await Promise.all(tasks);
  return renewed;
}

export function initSandboxRegistryCluster(): void {
  unsubscribeEvict?.();
  unsubscribeEvict = subscribeJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, (payload) => {
    const msg = payload as Partial<EvictSandboxMessage> | null;
    if (!msg || msg.originReplicaId === REPLICA_ID) return;
    if (msg.scope === "workspace" && typeof msg.workspaceId === "string" && msg.workspaceId) {
      void evictLocalSandboxesForWorkspace(msg.workspaceId, {
        excludeUserIds: Array.isArray(msg.excludeUserIds)
          ? new Set(msg.excludeUserIds)
          : undefined,
        onlyUserIds: Array.isArray(msg.onlyUserIds) ? new Set(msg.onlyUserIds) : undefined,
      });
    } else if (msg.scope === "user" && typeof msg.userId === "string" && msg.userId) {
      void evictLocalSandboxesForUser(msg.userId);
    }
  });
  unregisterSandboxHeartbeat?.();
  unregisterSandboxHeartbeat = registerHeartbeatCallback(async () => {
    await renewOwnedWarmSandboxLocks();
    await sweepIdleWarmSandboxes();
  });
}

export function registerActiveSandbox(entry: ActiveSandboxEntry): void {
  activeSandboxes.set(entry.runId, entry);
}

export function unregisterActiveSandbox(runId: string): void {
  activeSandboxes.delete(runId);
}

export async function evictSandboxesForWorkspace(
  workspaceId: string,
  opts: { excludeUserIds?: ReadonlySet<string>; onlyUserIds?: ReadonlySet<string> } = {},
): Promise<number> {
  const localCount = await evictLocalSandboxesForWorkspace(workspaceId, opts);
  const warmCount = await evictIdleWarmSandboxesMatching((rec) => {
    if (!rec.mountedWorkspaceIds.includes(workspaceId)) return false;
    if (opts.excludeUserIds?.has(rec.userId)) return false;
    if (opts.onlyUserIds && !opts.onlyUserIds.has(rec.userId)) return false;
    return true;
  });
  await publishJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, {
    scope: "workspace",
    workspaceId,
    excludeUserIds: opts.excludeUserIds ? [...opts.excludeUserIds] : undefined,
    onlyUserIds: opts.onlyUserIds ? [...opts.onlyUserIds] : undefined,
    originReplicaId: REPLICA_ID,
  } satisfies EvictSandboxMessage);
  return localCount + warmCount;
}

export async function evictSandboxesForUser(userId: string): Promise<number> {
  const localCount = await evictLocalSandboxesForUser(userId);
  const warmCount = await evictIdleWarmSandboxesMatching((rec) => rec.userId === userId);
  await publishJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, {
    scope: "user",
    userId,
    originReplicaId: REPLICA_ID,
  } satisfies EvictSandboxMessage);
  return localCount + warmCount;
}

export function activeSandboxCount(): number {
  return activeSandboxes.size;
}
