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

const RELEASE_BUSY_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const RENEW_BUSY_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("expire", KEYS[1], ARGV[2])
else
  return 0
end
`;

function warmConvKey(conversationId: string): string {
  return `ovo:sandbox:conv:${conversationId}`;
}

function warmBusyKey(sandboxId: string): string {
  return `ovo:sandbox:busy:${sandboxId}`;
}

const activeSandboxes = new Map<string, ActiveSandboxEntry>();
/** Locally owned warm busy locks (`sandboxId -> runId`) renewed on replica heartbeat. */
const ownedWarmLocks = new Map<string, string>();
let unsubscribeEvict: (() => void) | null = null;
let unregisterSandboxHeartbeat: (() => void) | null = null;
let warmSandboxKiller: ((sandboxId: string, nodeId?: string) => Promise<void>) | null = null;

function releaseOwnedWarmLock(sandboxId: string, runId: string): void {
  if (ownedWarmLocks.get(sandboxId) === runId) {
    ownedWarmLocks.delete(sandboxId);
  }
}

export function setWarmSandboxKiller(
  killer: ((sandboxId: string, nodeId?: string) => Promise<void>) | null,
): void {
  warmSandboxKiller = killer;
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
  runId: string,
): Promise<boolean> {
  try {
    const client = getRedisClient();
    const ok = await client.set(
      warmBusyKey(sandboxId),
      runId,
      "NX",
      "EX",
      WARM_BUSY_TTL_SECONDS,
    );
    if (ok === "OK") {
      ownedWarmLocks.set(sandboxId, runId);
      return true;
    }
    return false;
  } catch (err) {
    console.warn(`[sandbox-registry] lock acquire failed sandbox=${sandboxId}`, err);
    return false;
  }
}

export async function releaseWarmSandboxLock(
  sandboxId: string,
  runId: string,
): Promise<void> {
  releaseOwnedWarmLock(sandboxId, runId);
  try {
    const client = getRedisClient();
    await client.eval(RELEASE_BUSY_LUA, 1, warmBusyKey(sandboxId), runId);
  } catch {
    // Ignore transient Redis errors; lock expires automatically.
  }
}

/**
 * Release any warm-sandbox busy lock currently owned by `runId` (using Lua
 * compare-and-del so locks held by other live runs are never disturbed).
 */
export async function releaseWarmSandboxLockByRunId(
  runId: string,
): Promise<number> {
  if (!runId) return 0;
  for (const [sandboxId, ownerRunId] of ownedWarmLocks.entries()) {
    if (ownerRunId === runId) {
      ownedWarmLocks.delete(sandboxId);
    }
  }
  try {
    const client = getRedisClient();
    const records = await listWarmSandboxRecords();
    let released = 0;
    for (const rec of records) {
      const res = await client.eval(
        RELEASE_BUSY_LUA,
        1,
        warmBusyKey(rec.sandboxId),
        runId,
      );
      if (Number(res) > 0) released += 1;
    }
    return released;
  } catch (err) {
    console.warn(`[sandbox-registry] lock release by run failed run=${runId}`, err);
    return 0;
  }
}

export async function registerWarmSandbox(
  record: WarmSandboxRecord,
  runId: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const client = getRedisClient();
    await client.hset(WARM_HASH_KEY, record.sandboxId, JSON.stringify(record));
    if (!record.ephemeral && record.conversationId) {
      await client.set(warmConvKey(record.conversationId), record.sandboxId, "EX", ttlSeconds);
    }
    await client.set(warmBusyKey(record.sandboxId), runId, "EX", WARM_BUSY_TTL_SECONDS);
    ownedWarmLocks.set(record.sandboxId, runId);
  } catch (err) {
    console.warn(`[sandbox-registry] register failed sandbox=${record.sandboxId}`, err);
  }
}

export async function parkWarmSandbox(
  record: WarmSandboxRecord,
  runId: string,
  ttlSeconds: number,
): Promise<void> {
  try {
    const client = getRedisClient();
    // Do not resurrect a container that was evicted while this run was active.
    const existing = await client.hget(WARM_HASH_KEY, record.sandboxId);
    if (!existing) return;
    const updated: WarmSandboxRecord = { ...record, lastUsedAt: Date.now() };
    await client.hset(WARM_HASH_KEY, updated.sandboxId, JSON.stringify(updated));
    await client.set(warmConvKey(updated.conversationId), updated.sandboxId, "EX", ttlSeconds);
  } catch (err) {
    console.warn(`[sandbox-registry] park failed sandbox=${record.sandboxId}`, err);
  } finally {
    await releaseWarmSandboxLock(record.sandboxId, runId);
  }
}

export async function removeWarmSandbox(
  sandboxId: string,
  conversationId?: string,
): Promise<void> {
  ownedWarmLocks.delete(sandboxId);
  try {
    const client = getRedisClient();
    await client.hdel(WARM_HASH_KEY, sandboxId);
    if (conversationId) {
      const current = await client.get(warmConvKey(conversationId));
      if (current === sandboxId) {
        await client.del(warmConvKey(conversationId));
      }
    }
    await client.del(warmBusyKey(sandboxId));
  } catch {
    // Best-effort cleanup.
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
      const probeLock = `exp-${REPLICA_ID}-${crypto.randomUUID()}`;
      const locked = await acquireWarmSandboxLock(rec.sandboxId, probeLock);
      if (!locked) {
        alive.push(rec);
        continue;
      }
      try {
        await removeWarmSandbox(rec.sandboxId, rec.conversationId);
        await opts.killById(rec.sandboxId, rec.nodeId).catch(() => undefined);
      } finally {
        await releaseWarmSandboxLock(rec.sandboxId, probeLock);
      }
      continue;
    }
    alive.push(rec);
  }
  if (alive.length < opts.maxActive) return;

  alive.sort((a, b) => a.lastUsedAt - b.lastUsedAt);
  let remaining = alive.length;
  for (const candidate of alive) {
    if (remaining < opts.maxActive) return;
    const probeLock = `lru-${REPLICA_ID}-${crypto.randomUUID()}`;
    const locked = await acquireWarmSandboxLock(candidate.sandboxId, probeLock);
    if (!locked) continue;
    try {
      await removeWarmSandbox(candidate.sandboxId, candidate.conversationId);
      await opts.killById(candidate.sandboxId, candidate.nodeId).catch(() => undefined);
      remaining -= 1;
    } finally {
      await releaseWarmSandboxLock(candidate.sandboxId, probeLock);
    }
  }
  if (remaining >= opts.maxActive) {
    throw new Error("OpenSandbox max active sandboxes reached");
  }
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
 * Renew TTL on warm busy locks held locally by this replica, using Lua
 * compare-and-expire so locks stolen by or held on another replica are untouched.
 */
export async function renewOwnedWarmSandboxLocks(): Promise<number> {
  if (ownedWarmLocks.size === 0) return 0;
  let client: ReturnType<typeof getRedisClient>;
  try {
    client = getRedisClient();
  } catch {
    return 0;
  }
  const entries = [...ownedWarmLocks.entries()];
  let renewed = 0;
  await Promise.all(
    entries.map(async ([sandboxId, runId]) => {
      try {
        const res = await client.eval(
          RENEW_BUSY_LUA,
          1,
          warmBusyKey(sandboxId),
          runId,
          String(WARM_BUSY_TTL_SECONDS),
        );
        if (Number(res) > 0) {
          renewed += 1;
        } else {
          releaseOwnedWarmLock(sandboxId, runId);
        }
      } catch {
        // Best-effort; transient Redis errors should not drop ownership or break heartbeats.
      }
    }),
  );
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
