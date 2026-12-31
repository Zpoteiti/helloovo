import { computeUsage, warmRecordsKey as WARM_HASH_KEY } from "./compute-usage.js";
import type { PermissionMode } from "@helloovo/shared";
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
  /** Legacy field. New interactive records use an access-scoped pc: key. */
  conversationId: string;
  userId: string;
  mountedWorkspaceIds: string[];
  createdAt: number;
  lastUsedAt: number;
  awakeSince?: number;
  sleep?: { since: number; refreshedAt: number };
  /** Ephemeral entries count toward maxActive while locked but never bind a conversation key. */
  ephemeral?: boolean;
  /** Present only for personal instances eligible for user environment checkpoints. */
  permissionMode?: PermissionMode;
}

interface EvictSandboxMessage {
  scope: "workspace" | "user";
  workspaceId?: string;
  userId?: string;
  excludeUserIds?: string[];
  onlyUserIds?: string[];
  originReplicaId: string;
}

const WARM_BUSY_TTL_SECONDS = 600;
const IDLE_SWEEP_LOCK_KEY = "ovo:sandbox:idle-sweep-lock";
const IDLE_SWEEP_THROTTLE_SECONDS = 30;
const TEARDOWN_GUARD_TTL_SECONDS = 120;
const NODE_RESERVE_TTL_MS = 60_000;
const NODE_RESERVE_KEY_TTL_SECONDS = 90;

function nodeReserveKey(nodeId: string): string {
  return `ovo:sandbox:reserve:${nodeId}`;
}

const RESERVE_NODE_SLOT_LUA = `
local warmKey = KEYS[1]
local reserveKey = KEYS[2]
local nodeId = ARGV[1]
local token = ARGV[2]
local nowMs = tonumber(ARGV[3])
local expiresAtMs = tonumber(ARGV[4])
local keyTtlSec = tonumber(ARGV[5])
local maxActive = tonumber(ARGV[6])
local needle = '"nodeId":"' .. nodeId .. '"'
local warmCount = 0
local warmEntries = redis.call("hgetall", warmKey)
for i = 1, #warmEntries, 2 do
  if string.find(warmEntries[i + 1], needle, 1, true) then
    warmCount = warmCount + 1
  end
end
local reservedCount = 0
local resEntries = redis.call("hgetall", reserveKey)
for i = 1, #resEntries, 2 do
  local exp = tonumber(resEntries[i + 1])
  if not exp or exp <= nowMs then
    redis.call("hdel", reserveKey, resEntries[i])
  else
    reservedCount = reservedCount + 1
  end
end
if maxActive > 0 and (warmCount + reservedCount) >= maxActive then
  return 0
end
redis.call("hset", reserveKey, token, tostring(expiresAtMs))
redis.call("expire", reserveKey, keyTtlSec)
return warmCount + reservedCount + 1
`;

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
local reservationKey = ARGV[8] and KEYS[#KEYS]
local joining = KEYS[3] and not ARGV[6]
local binding = KEYS[4] and KEYS[4] ~= reservationKey and KEYS[4]
local computer = binding and string.find(binding, "ovo:sandbox:computer:", 1, true) == 1
if joining then
  if not binding or redis.call("get", binding) ~= ARGV[5] or redis.call("hexists", KEYS[3], ARGV[5]) == 0 then return -1 end
elseif computer and redis.call("exists", binding) == 1 then return -1 end
if reservationKey then
  local expires = tonumber(redis.call("hget", reservationKey, ARGV[8]))
  if not expires or expires <= tonumber(ARGV[2]) then return -1 end
end
${PRUNE_EXPIRED_LEASES_LUA}
redis.call("hset", KEYS[1], ARGV[1], ARGV[3])
redis.call("expire", KEYS[1], ARGV[4])
if KEYS[3] and not joining then
  redis.call("hset", KEYS[3], ARGV[5], ARGV[6])
  if computer then
    redis.call("set", binding, ARGV[5])
  elseif binding then
    redis.call("set", binding, ARGV[5], "EX", ARGV[7])
  end
  if reservationKey then redis.call("hdel", reservationKey, ARGV[8]) end
end
return redis.call("hlen", KEYS[1])
`;

const RENEW_SHARED_LEASE_LUA = `
local cur = tonumber(redis.call("hget", KEYS[1], ARGV[1]))
if not cur or cur <= tonumber(ARGV[4]) then
  return 0
end
redis.call("hset", KEYS[1], ARGV[1], ARGV[2])
redis.call("expire", KEYS[1], ARGV[3])
if redis.call("ttl", KEYS[2]) < 3600 then redis.call("expire", KEYS[2], 3600) end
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
if string.find(KEYS[3], "ovo:sandbox:computer:", 1, true) == 1 then
  redis.call("set", KEYS[3], ARGV[1])
else
  redis.call("set", KEYS[3], ARGV[1], "EX", ARGV[4])
end
return 1
`;

// A sleeping computer receives no active-lease heartbeats. Retain its last
// committed file baseline for the entire sleep window plus the wake-up grace.
const PARK_SLEEPING_LUA = `
-- park-sleeping
if redis.call("get", KEYS[2]) ~= ARGV[2] then return 0 end
if redis.call("get", KEYS[3]) ~= ARGV[1] then return 0 end
if redis.call("hget", KEYS[1], ARGV[1]) ~= ARGV[3] then return 0 end
redis.call("hset", KEYS[1], ARGV[1], ARGV[4])
redis.call("expire", KEYS[4], ARGV[5])
return 1
`;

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
  if (conversationId.startsWith("pc:")) return `ovo:sandbox:computer:${conversationId}`;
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
/** A closing controller cannot erase a new controller's keepalive for the same computer. */
const leaseRenewCallbacks = new Map<string, Map<string, () => Promise<void>>>();
let unsubscribeEvict: (() => void) | null = null;
let unregisterSandboxHeartbeat: (() => void) | null = null;
let warmSandboxKiller: ((sandboxId: string, nodeId?: string) => Promise<void>) | null = null;
type IdleHook = (record: WarmSandboxRecord, verify: () => Promise<void>) => Promise<void | "retire">;
type SleepControl = (action: "pause" | "renew-paused", sandboxId: string, nodeId?: string) => Promise<void>;
let sleeper: { control: SleepControl; ttlMs: number } | undefined;

export function setSandboxSleep(control: SleepControl | undefined, seconds = 0) {
  sleeper = control && seconds > 0 ? { control, ttlMs: seconds * 1000 } : undefined;
}

let beforeIdleKillHook: IdleHook | null = null;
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
  setSandboxLeaseKeepAlive(sandboxId, null, leaseToken);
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
  hook: IdleHook | null,
): void {
  beforeIdleKillHook = hook;
}

export function setWarmSandboxIdleTtlSeconds(ttlSeconds: number): void {
  defaultWarmTtlSeconds = Math.max(0, Math.floor(ttlSeconds));
}

export function setSandboxLeaseKeepAlive(
  sandboxId: string,
  fn: (() => Promise<void>) | null,
  leaseToken: string,
): void {
  const callbacks = leaseRenewCallbacks.get(sandboxId) ?? new Map();
  if (fn) callbacks.set(leaseToken, fn);
  else callbacks.delete(leaseToken);
  if (callbacks.size) leaseRenewCallbacks.set(sandboxId, callbacks);
  else leaseRenewCallbacks.delete(sandboxId);
}

export async function assertWarmSandboxLease(sandboxId: string, token: string): Promise<void> {
  const expiry = await getRedisClient().hget(warmLeasesKey(sandboxId), token);
  if (!(Number(expiry) > Date.now())) {
    throw Object.assign(new Error("Computer lease was revoked or expired."), { code: "forbidden" });
  }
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
    if (conversationId.startsWith("pc:")) throw err;
    console.warn(`[sandbox-registry] lookup failed conv=${conversationId}`, err);
    return null;
  }
}

export function acquireWarmSandboxLock(sandboxId: string, leaseToken: string, existing?: WarmSandboxRecord): Promise<boolean> {
  return claimWarmSandboxLease(sandboxId, leaseToken, undefined, existing);
}

export function registerWarmSandbox(
  record: WarmSandboxRecord,
  leaseToken: string,
  ttlSeconds: number,
  reservationToken?: string,
): Promise<boolean> {
  return claimWarmSandboxLease(record.sandboxId, leaseToken, { record, ttlSeconds, reservationToken });
}

async function claimWarmSandboxLease(
  sandboxId: string,
  leaseToken: string,
  registration?: { record: WarmSandboxRecord; ttlSeconds: number; reservationToken?: string },
  existing?: WarmSandboxRecord,
): Promise<boolean> {
  try {
    const nowMs = Date.now();
    const expiresAtMs = nowMs + WARM_BUSY_TTL_SECONDS * 1000;
    const keys = [warmLeasesKey(sandboxId), warmTeardownKey(sandboxId)];
    const args = [leaseToken, nowMs, expiresAtMs, WARM_BUSY_TTL_SECONDS + 60];
    // Publish the record, optional conversation binding and first lease together.
    if (existing) {
      keys.push(WARM_HASH_KEY, warmConvKey(existing.conversationId));
      args.push(sandboxId);
    } else if (registration) {
      const { record, ttlSeconds, reservationToken } = registration;
      keys.push(WARM_HASH_KEY);
      if (!record.ephemeral && record.conversationId && ttlSeconds > 0) keys.push(warmConvKey(record.conversationId));
      args.push(sandboxId, JSON.stringify(record), ttlSeconds);
      // The final key is the pending slot. A slow create may have lost it to another replica.
      if (reservationToken) {
        if (!record.nodeId) return false;
        keys.push(nodeReserveKey(record.nodeId));
        args.push(reservationToken);
      }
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

export async function computerActivity(userId: string): Promise<"running" | "warm" | "sleeping"> {
  const records = Object.values(await getRedisClient().hgetall(WARM_HASH_KEY))
    .map(raw => JSON.parse(raw) as WarmSandboxRecord)
    .filter(r => r.userId === userId && !r.ephemeral && r.conversationId.startsWith("pc:"));
  for (const row of records) if (await getActiveWarmLeaseCount(row.sandboxId)) return "running";
  return records.some(r => !r.sleep) ? "warm" : "sleeping";
}

/**
 * HDEL removes exactly this lease token and drops an empty hash automatically.
 */
export async function releaseWarmSandboxLockByRunId(
  leaseToken: string,
): Promise<number> {
  if (!leaseToken) return 0;
  for (const sandboxId of ownedWarmLeases.keys()) untrackOwnedLease(sandboxId, leaseToken);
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

/** Update only an already-leased record. Do not drop the caller's lease. */
export async function markAwake(record: WarmSandboxRecord, leaseToken: string): Promise<WarmSandboxRecord> {
  const next = { ...record, sleep: undefined, awakeSince: Date.now(), lastUsedAt: Date.now() };
  const saved = await getRedisClient().eval(
    PARK_WARM_SANDBOX_LUA, 3, WARM_HASH_KEY, warmLeasesKey(record.sandboxId), warmConvKey(record.conversationId),
    record.sandboxId, leaseToken, JSON.stringify(next), WARM_BUSY_TTL_SECONDS,
  );
  if (Number(saved) !== 1) throw new Error("Computer retired during resume");
  return next;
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
  await getRedisClient().del(`ovo:sandbox:baseline:${sandboxId}`).catch((err) =>
    console.warn(`[sandbox-registry] cannot drop sync metadata for ${sandboxId}`, err));
  return true;
}

export async function removeWarmSandbox(sandboxId: string, conversationId?: string): Promise<void> {
  await retireWarmSandbox(sandboxId, conversationId);
}

export async function teardownIdleRecord(
  rec: WarmSandboxRecord,
  guardToken: string,
  killById: (sandboxId: string, nodeId?: string) => Promise<void>,
  reason: "idle" | "mount-change" | "sleep" = "idle",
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
    if (!rec.sleep && rec.userId) await computeUsage(rec.userId, rec.sandboxId);
    if (reason !== "mount-change" && beforeIdleKillHook && !rec.ephemeral) {
      const lock = warmTeardownKey(rec.sandboxId);
      const verify = async () => {
        if (await getRedisClient().get(lock) !== guardToken) throw new Error("Idle computer lease lost");
      };
      const renew = setInterval(() => {
        void getRedisClient().eval(
          'if redis.call("get", KEYS[1]) == ARGV[1] then return redis.call("expire", KEYS[1], ARGV[2]) end return 0',
          1, lock, guardToken, TEARDOWN_GUARD_TTL_SECONDS,
        ).catch(err => console.warn("[computer] cannot extend idle lease", err));
      }, TEARDOWN_GUARD_TTL_SECONDS * 300);
      renew.unref();
      try {
        const state = rec.sleep ? undefined : await beforeIdleKillHook(rec, verify);
        if (reason === "sleep" && sleeper && state !== "retire") {
          const now = Date.now();
          const next = { ...rec, sleep: { since: rec.sleep?.since ?? now, refreshedAt: now } };
          // Publish the intent before freezing. A new holder checks the actual provider
          // state as well, so a crashed sweeper cannot strand an unwakeable binding.
          const owned = await getRedisClient().eval(PARK_SLEEPING_LUA, 4, WARM_HASH_KEY, lock,
            warmConvKey(rec.conversationId), `ovo:sandbox:baseline:${rec.sandboxId}`,
            rec.sandboxId, guardToken, current, JSON.stringify(next),
            Math.max(3600, Math.ceil((next.sleep.since + sleeper.ttlMs - now) / 1000) + WARM_BUSY_TTL_SECONDS));
          if (Number(owned) !== 1) return false;
          try {
            await sleeper.control(rec.sleep ? "renew-paused" : "pause", rec.sandboxId, rec.nodeId);
            return false;
          } catch (error) {
            // A temporary control-plane outage cannot establish that an
            // already parked computer is gone. Retry within the original TTL.
            if (rec.sleep && error instanceof Error && "code" in error && error.code === "sandbox_offline") {
              console.warn("[computer] sleeping node unreachable, retaining checkpoint until next check");
              return false;
            }
            // The committed file and home versions are authoritative. Falling back
            // to a cold boot is safe even if this provider cannot freeze a process.
            console.warn("[computer] could not preserve paused session", error instanceof Error ? error.name : "unknown");
          }
        }
      } catch (err) {
        console.warn(`[sandbox-registry] beforeIdleKill failed sandbox=${rec.sandboxId}`, err);
        // A failing checkpoint remains recoverable. Retry on the next sweep.
        if (!isRetiredBinding(err)) return false;
        return await retireWarmSandbox(rec.sandboxId, rec.conversationId, guardToken);
      } finally {
        clearInterval(renew);
      }
    }
    if (!(await retireWarmSandbox(rec.sandboxId, rec.conversationId, guardToken))) return false;
    await killById(rec.sandboxId, rec.nodeId).catch((err) =>
      console.warn(`[sandbox-registry] stop failed sandbox=${rec.sandboxId}`, err));
    return true;
  } finally {
    await releaseWarmSandboxTeardownGuard(rec.sandboxId, guardToken);
  }
}

export async function getSandboxNodeLoads(
  nodeIds: readonly string[],
): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  for (const id of nodeIds) counts.set(id, 0);
  if (nodeIds.length === 0) return counts;
  const nowMs = Date.now();
  try {
    const client = getRedisClient();
    const records = await listWarmSandboxRecords();
    for (const rec of records) {
      if (rec.nodeId && counts.has(rec.nodeId)) {
        counts.set(rec.nodeId, (counts.get(rec.nodeId) ?? 0) + 1);
      }
    }
    await Promise.all(
      nodeIds.map(async (id) => {
        const res = await client.hgetall(nodeReserveKey(id)).catch(() => ({}));
        let activeRes = 0;
        for (const value of Object.values(res)) {
          const exp = Number(value);
          if (Number.isFinite(exp) && exp > nowMs) activeRes += 1;
        }
        counts.set(id, (counts.get(id) ?? 0) + activeRes);
      }),
    );
  } catch (err) {
    console.warn("[sandbox-registry] node load read failed", err);
  }
  return counts;
}

export async function tryReserveSandboxNodeSlot(
  nodeId: string,
  maxActive: number,
  token: string,
): Promise<boolean> {
  const nowMs = Date.now();
  try {
    const res = await getRedisClient().eval(
      RESERVE_NODE_SLOT_LUA,
      2,
      WARM_HASH_KEY,
      nodeReserveKey(nodeId),
      nodeId,
      token,
      String(nowMs),
      String(nowMs + NODE_RESERVE_TTL_MS),
      String(NODE_RESERVE_KEY_TTL_SECONDS),
      String(maxActive),
    );
    return Number(res) > 0;
  } catch (err) {
    console.warn(`[sandbox-registry] node slot reserve failed node=${nodeId}`, err);
    return false;
  }
}

export async function releaseSandboxNodeReservation(
  nodeId: string,
  token: string,
): Promise<void> {
  try {
    await getRedisClient().hdel(nodeReserveKey(nodeId), token);
  } catch (err) {
    console.warn(`[sandbox-registry] node slot release failed node=${nodeId}`, err);
  }
}

/**
 * Evict one idle warm sandbox whose `nodeId` is in `nodeIds` (preferring
 * expired entries first, then oldest `lastUsedAt`). Returns the freed `nodeId`.
 */
export async function evictOneLruWarmSandboxOnNodes(opts: {
  nodeIds: readonly string[];
  warmTtlSeconds: number;
  killById: (sandboxId: string, nodeId?: string) => Promise<void>;
}): Promise<string | null> {
  const allowed = new Set(opts.nodeIds);
  if (allowed.size === 0) return null;
  const now = Date.now();
  const maxIdleMs = Math.max(opts.warmTtlSeconds, 60) * 1000;
  const records = (await listWarmSandboxRecords()).filter(
    (rec) => rec.nodeId !== undefined && allowed.has(rec.nodeId),
  );
  records.sort((a, b) => {
    if (Boolean(a.sleep) !== Boolean(b.sleep)) return a.sleep ? -1 : 1;
    const aExp = now - a.lastUsedAt > maxIdleMs ? 0 : 1;
    const bExp = now - b.lastUsedAt > maxIdleMs ? 0 : 1;
    if (aExp !== bExp) return aExp - bExp;
    return a.lastUsedAt - b.lastUsedAt;
  });
  for (const candidate of records) {
    const guard = `lru-${REPLICA_ID}-${crypto.randomUUID()}`;
    if (await teardownIdleRecord(candidate, guard, opts.killById)) {
      return candidate.nodeId ?? null;
    }
  }
  return null;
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
  if (!killer) return 0;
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
    // Ephemeral slots can outlive a crashed worker even with the warm pool off.
    if (ttlSeconds <= 0 && !rec.ephemeral && !rec.sleep) continue;
    const allowance = !rec.sleep && rec.userId ? await computeUsage(rec.userId, rec.sandboxId) : undefined;
    if (allowance?.remainingMs !== 0 && !rec.sleep && now - rec.lastUsedAt <= maxIdleMs) continue;
    const canSleep = ttlSeconds > 0 && !rec.ephemeral && rec.permissionMode && rec.conversationId.startsWith("pc:")
      && sleeper && (!rec.sleep || now - rec.sleep.since < sleeper.ttlMs);
    if (canSleep && rec.sleep && now - rec.sleep.refreshedAt < 5 * 60_000) continue;
    const guard = `idle-${REPLICA_ID}-${crypto.randomUUID()}`;
    if (await teardownIdleRecord(rec, guard, killer, canSleep ? "sleep" : "idle")) swept += 1;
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
  const now = Date.now();
  const expiresAtMs = now + WARM_BUSY_TTL_SECONDS * 1000;
  const tasks: Array<Promise<void>> = [];
  let renewed = 0;
  for (const [sandboxId, tokens] of [...ownedWarmLeases.entries()]) {
    for (const leaseToken of [...tokens]) {
      tasks.push(
        client
          .eval(
            RENEW_SHARED_LEASE_LUA,
            2,
            warmLeasesKey(sandboxId),
            `ovo:sandbox:baseline:${sandboxId}`,
            leaseToken,
            String(expiresAtMs),
            String(WARM_BUSY_TTL_SECONDS + 60),
            String(now),
          )
          .then((res) => {
            if (Number(res) <= 0) return untrackOwnedLease(sandboxId, leaseToken);
            renewed += 1;
            return leaseRenewCallbacks.get(sandboxId)?.get(leaseToken)?.();
          })
          .catch((err) => console.warn(`[sandbox-registry] lease renewal failed sandbox=${sandboxId}`, err)),
      );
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

/** Only confirmed loss or explicit removal authorizes a replacement.
 * A temporary probe failure does not. */
export function isRetiredBinding(error: unknown): boolean {
  return isSandboxNotFoundError(error) ||
    (error instanceof Error && "code" in error &&
      (error.code === "sandbox_node_removed" || error.code === "sandbox_checkpoint_lost"));
}

export function isSandboxNotFoundError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return /sandbox\s+\S+\s+not found|sandbox not found/i.test(message);
}
