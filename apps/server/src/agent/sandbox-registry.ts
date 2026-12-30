import {
  REDIS_CHANNELS,
  REPLICA_ID,
  deleteRedisKeyIfMatch,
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

const PRUNE_EXPIRED_LEASES_LUA = `
local nowMs = tonumber(ARGV[2])
local entries = redis.call("hgetall", KEYS[1])
for i = 1, #entries, 2 do
  local exp = tonumber(entries[i + 1])
  if not exp or exp <= nowMs then
    redis.call("hdel", KEYS[1], entries[i])
  end
end
`;

const ACQUIRE_SHARED_LEASE_LUA = `
if redis.call("exists", KEYS[2]) == 1 then return -1 end
${PRUNE_EXPIRED_LEASES_LUA}
redis.call("hset", KEYS[1], ARGV[1], ARGV[3])
redis.call("expire", KEYS[1], ARGV[4])
if KEYS[3] then
  redis.call("hset", KEYS[3], ARGV[5], ARGV[6])
  if KEYS[4] then redis.call("set", KEYS[4], ARGV[5], "EX", ARGV[7]) end
end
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

const ACQUIRE_TEARDOWN_GUARD_LUA = `
if redis.call("exists", KEYS[2]) == 1 then return 0 end
${PRUNE_EXPIRED_LEASES_LUA}
if redis.call("hlen", KEYS[1]) > 0 then return 0 end
redis.call("set", KEYS[2], ARGV[1], "EX", ARGV[3])
return 1
`;

// A late lease holder must not resurrect an evicted sandbox or replace the
// conversation's newer container. A missing binding can be a normal TTL expiry.
const PARK_WARM_SANDBOX_LUA = `
if redis.call("hexists", KEYS[1], ARGV[1]) == 0 then return 0 end
if redis.call("hexists", KEYS[2], ARGV[2]) == 0 then return 0 end
local current = redis.call("get", KEYS[3])
if current and current ~= ARGV[1] then return 0 end
redis.call("hset", KEYS[1], ARGV[1], ARGV[3])
redis.call("set", KEYS[3], ARGV[1], "EX", ARGV[4])
return 1
`;

// Packing can outlive the teardown guard. Check ownership and remove the
// record atomically so another holder cannot reconnect between those steps.
const RETIRE_WARM_SANDBOX_LUA = `
if ARGV[2] ~= "" and redis.call("get", KEYS[3]) ~= ARGV[2] then return 0 end
local removed = redis.call("hdel", KEYS[1], ARGV[1])
redis.call("del", KEYS[2])
if KEYS[4] and redis.call("get", KEYS[4]) == ARGV[1] then
  redis.call("del", KEYS[4])
end
return removed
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
      await deleteRedisKeyIfMatch(warmConvKey(conversationId), sandboxId, client);
      return null;
    }
    return JSON.parse(raw) as WarmSandboxRecord;
  } catch (err) {
    console.warn(`[sandbox-registry] lookup failed conv=${conversationId}`, err);
    return null;
  }
}

export function acquireWarmSandboxLock(sandboxId: string, leaseToken: string): Promise<boolean> {
  return claimWarmSandboxLease(sandboxId, leaseToken);
}

export function registerWarmSandbox(
  record: WarmSandboxRecord,
  leaseToken: string,
  ttlSeconds: number,
): Promise<boolean> {
  return claimWarmSandboxLease(record.sandboxId, leaseToken, { record, ttlSeconds });
}

async function claimWarmSandboxLease(
  sandboxId: string,
  leaseToken: string,
  registration?: { record: WarmSandboxRecord; ttlSeconds: number },
): Promise<boolean> {
  try {
    const nowMs = Date.now();
    const expiresAtMs = nowMs + WARM_BUSY_TTL_SECONDS * 1000;
    const keys = [warmLeasesKey(sandboxId), warmTeardownKey(sandboxId)];
    const args = [leaseToken, nowMs, expiresAtMs, WARM_BUSY_TTL_SECONDS + 60];
    // Publish the record, optional conversation binding and first lease together.
    if (registration) {
      const { record, ttlSeconds } = registration;
      keys.push(WARM_HASH_KEY);
      if (!record.ephemeral && record.conversationId) keys.push(warmConvKey(record.conversationId));
      args.push(sandboxId, JSON.stringify(record), ttlSeconds);
    }
    const result = await getRedisClient().eval(ACQUIRE_SHARED_LEASE_LUA, keys.length, ...keys, ...args);
    if (!(Number(result) > 0)) return false;
    trackOwnedLease(sandboxId, leaseToken);
    return true;
  } catch (err) {
    console.warn(`[sandbox-registry] lease acquire failed sandbox=${sandboxId}`, err);
    if (registration) await releaseWarmSandboxLock(sandboxId, leaseToken);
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
    await client.hdel(warmLeasesKey(sandboxId), leaseToken);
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
    await deleteRedisKeyIfMatch(warmTeardownKey(sandboxId), guardToken);
  } catch {
    // Ignore transient Redis errors; guard expires automatically.
  }
}

export async function getActiveWarmLeaseCount(sandboxId: string): Promise<number> {
  try {
    const client = getRedisClient();
    const raw = await client.hgetall(warmLeasesKey(sandboxId));
    const nowMs = Date.now();
    // Only the lease scripts may prune expired entries. A heartbeat could
    // renew a token between this snapshot and an unconditional HDEL.
    return Object.values(raw).map(Number).filter((expiry) => Number.isFinite(expiry) && expiry > nowMs).length;
  } catch {
    return 0;
  }
}

/**
 * HDEL removes exactly this lease token and drops an empty hash automatically.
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
      released += await client.hdel(warmLeasesKey(rec.sandboxId), leaseToken);
    }
    return released;
  } catch (err) {
    console.warn(`[sandbox-registry] lease release by run failed run=${leaseToken}`, err);
    return 0;
  }
}

export async function parkWarmSandbox(
  record: WarmSandboxRecord,
  leaseToken: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const client = getRedisClient();
    await client.eval(
      PARK_WARM_SANDBOX_LUA, 3,
      WARM_HASH_KEY, warmLeasesKey(record.sandboxId), warmConvKey(record.conversationId),
      record.sandboxId, leaseToken, JSON.stringify({ ...record, lastUsedAt: Date.now() }), ttlSeconds,
    );
  } catch (err) {
    console.warn(`[sandbox-registry] park failed sandbox=${record.sandboxId}`, err);
  } finally {
    await releaseWarmSandboxLock(record.sandboxId, leaseToken);
  }
}

async function retireWarmSandbox(sandboxId: string, conversationId?: string, guardToken = ""): Promise<boolean> {
  const keys = [WARM_HASH_KEY, warmLeasesKey(sandboxId), warmTeardownKey(sandboxId)];
  if (conversationId) keys.push(warmConvKey(conversationId));
  try {
    const removed = await getRedisClient().eval(RETIRE_WARM_SANDBOX_LUA, keys.length, ...keys, sandboxId, guardToken);
    if (guardToken && !Number(removed)) return false;
  } catch (err) {
    console.warn(`[sandbox-registry] removal failed sandbox=${sandboxId}`, err);
    if (guardToken) return false;
  }
  ownedWarmLeases.delete(sandboxId);
  leaseRenewCallbacks.delete(sandboxId);
  return true;
}

export async function removeWarmSandbox(sandboxId: string, conversationId?: string): Promise<void> {
  await retireWarmSandbox(sandboxId, conversationId);
}

export async function teardownIdleRecord(
  rec: WarmSandboxRecord,
  guardToken: string,
  killById: (sandboxId: string, nodeId?: string) => Promise<void>,
  reason: "idle" | "mount-change" = "idle",
): Promise<boolean> {
  const guarded = await acquireWarmSandboxTeardownGuard(rec.sandboxId, guardToken);
  if (!guarded) return false;
  try {
    // A holder may have finished and refreshed lastUsedAt since the scan.
    const current = await getRedisClient().hget(WARM_HASH_KEY, rec.sandboxId).catch((err) => {
      console.warn(`[sandbox-registry] idle recheck failed sandbox=${rec.sandboxId}`, err);
      return null;
    });
    if (current !== JSON.stringify(rec)) return false;
    if (reason === "idle" && beforeIdleKillHook && !rec.ephemeral) {
      await beforeIdleKillHook(rec).catch((err) => {
        console.warn(`[sandbox-registry] beforeIdleKill failed sandbox=${rec.sandboxId}`, err);
      });
    }
    if (!(await retireWarmSandbox(rec.sandboxId, rec.conversationId, guardToken))) return false;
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
