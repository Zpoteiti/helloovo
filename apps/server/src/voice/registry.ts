import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { voiceCalls } from "../db/schema.js";
import {
  getRedisClient,
  isRedisEnabled,
  registerHeartbeatCallback,
} from "../infra/redis.js";

export const VOICE_CALL_STALE_MS = 45_000;
const VOICE_SET_TTL_SECONDS = 60;
const VOICE_CALL_TTL_SECONDS = 45;

const activeVoiceCallsByConversation = new Map<string, Map<string, number>>();
let unregisterVoiceHeartbeat: (() => void) | null = null;

function voiceSetKey(conversationId: string): string {
  return `ovo:voice:set:${conversationId}`;
}

function voiceCallKey(voiceCallId: string): string {
  return `ovo:voice:call:${voiceCallId}`;
}

async function mirrorVoiceCallToRedis(
  conversationId: string,
  voiceCallId: string,
  now: number,
): Promise<void> {
  const cmd = getRedisClient();
  if (!cmd) return;
  try {
    await Promise.all([
      cmd.sadd(voiceSetKey(conversationId), voiceCallId).then(() =>
        cmd.expire(voiceSetKey(conversationId), VOICE_SET_TTL_SECONDS),
      ),
      cmd.set(voiceCallKey(voiceCallId), String(now), "EX", VOICE_CALL_TTL_SECONDS),
    ]);
  } catch {
    // Best-effort cluster mirror; next heartbeat or poll retries.
  }
}

async function removeVoiceCallFromRedis(
  conversationId: string,
  voiceCallId: string,
): Promise<void> {
  const cmd = getRedisClient();
  if (!cmd) return;
  try {
    await Promise.all([
      cmd.srem(voiceSetKey(conversationId), voiceCallId),
      cmd.del(voiceCallKey(voiceCallId)),
    ]);
  } catch {
    // Best-effort cleanup; TTL expires orphaned keys.
  }
}

export function initVoiceRegistryCluster(): void {
  unregisterVoiceHeartbeat?.();
  unregisterVoiceHeartbeat = registerHeartbeatCallback(async () => {
    if (!isRedisEnabled()) return;
    const now = Date.now();
    const refreshes: Array<Promise<void>> = [];
    for (const [convId, map] of activeVoiceCallsByConversation.entries()) {
      for (const [callId, lastSeenAt] of map.entries()) {
        if (now - lastSeenAt > VOICE_CALL_STALE_MS) continue;
        refreshes.push(mirrorVoiceCallToRedis(convId, callId, lastSeenAt));
      }
    }
    await Promise.all(refreshes);
  });
}

function pruneConversation(conversationId: string, now: number, maxAgeMs: number): string[] {
  const map = activeVoiceCallsByConversation.get(conversationId);
  if (!map) return [];
  const evicted: string[] = [];
  for (const [voiceCallId, lastSeenAt] of map.entries()) {
    if (now - lastSeenAt > maxAgeMs) {
      map.delete(voiceCallId);
      evicted.push(voiceCallId);
    }
  }
  if (map.size === 0) {
    activeVoiceCallsByConversation.delete(conversationId);
  }
  return evicted;
}

export function registerActiveVoiceCall(
  conversationId: string,
  voiceCallId: string,
  now = Date.now(),
): void {
  let map = activeVoiceCallsByConversation.get(conversationId);
  if (!map) {
    map = new Map();
    activeVoiceCallsByConversation.set(conversationId, map);
  }
  map.set(voiceCallId, now);
  if (isRedisEnabled()) {
    void mirrorVoiceCallToRedis(conversationId, voiceCallId, now);
  }
}

/** Refresh liveness timestamp for an already-registered active voice call. */
export function touchActiveVoiceCall(
  conversationId: string,
  voiceCallId: string,
  now = Date.now(),
): void {
  const map = activeVoiceCallsByConversation.get(conversationId);
  if (!map || !map.has(voiceCallId)) return;
  map.set(voiceCallId, now);
  if (isRedisEnabled()) {
    void mirrorVoiceCallToRedis(conversationId, voiceCallId, now);
  }
}

export function unregisterActiveVoiceCall(
  conversationId: string,
  voiceCallId: string,
): void {
  const map = activeVoiceCallsByConversation.get(conversationId);
  if (map) {
    map.delete(voiceCallId);
    if (map.size === 0) {
      activeVoiceCallsByConversation.delete(conversationId);
    }
  }
  if (isRedisEnabled()) {
    void removeVoiceCallFromRedis(conversationId, voiceCallId);
  }
}

export function hasActiveVoiceCall(
  conversationId: string,
  now = Date.now(),
  maxAgeMs = VOICE_CALL_STALE_MS,
): boolean {
  pruneConversation(conversationId, now, maxAgeMs);
  const map = activeVoiceCallsByConversation.get(conversationId);
  return Boolean(map && map.size > 0);
}

export async function hasActiveVoiceCallAsync(
  conversationId: string,
  now = Date.now(),
  maxAgeMs = VOICE_CALL_STALE_MS,
): Promise<boolean> {
  if (hasActiveVoiceCall(conversationId, now, maxAgeMs)) return true;
  const cmd = getRedisClient();
  if (!cmd) return false;
  try {
    const callIds = await cmd.smembers(voiceSetKey(conversationId));
    if (callIds.length === 0) return false;
    const values = await cmd.mget(...callIds.map(voiceCallKey));
    const staleIds: string[] = [];
    let alive = false;
    for (let i = 0; i < callIds.length; i += 1) {
      if (values[i] !== null && values[i] !== undefined) {
        alive = true;
      } else {
        staleIds.push(callIds[i]!);
      }
    }
    if (staleIds.length > 0) {
      void cmd.srem(voiceSetKey(conversationId), ...staleIds).catch(() => undefined);
    }
    return alive;
  } catch {
    return false;
  }
}

export function activeVoiceCallCount(
  conversationId?: string,
  now = Date.now(),
  maxAgeMs = VOICE_CALL_STALE_MS,
): number {
  if (conversationId) {
    pruneConversation(conversationId, now, maxAgeMs);
    return activeVoiceCallsByConversation.get(conversationId)?.size ?? 0;
  }
  let total = 0;
  for (const convId of [...activeVoiceCallsByConversation.keys()]) {
    pruneConversation(convId, now, maxAgeMs);
    total += activeVoiceCallsByConversation.get(convId)?.size ?? 0;
  }
  return total;
}

export function evictStaleVoiceCalls(
  now = Date.now(),
  maxAgeMs = VOICE_CALL_STALE_MS,
): Array<{ conversationId: string; voiceCallId: string }> {
  const evicted: Array<{ conversationId: string; voiceCallId: string }> = [];
  for (const convId of [...activeVoiceCallsByConversation.keys()]) {
    for (const voiceCallId of pruneConversation(convId, now, maxAgeMs)) {
      evicted.push({ conversationId: convId, voiceCallId });
    }
  }
  return evicted;
}

/**
 * Mark orphaned `active` voice calls as `failed` and evict stale in-memory
 * entries so abandoned browser tabs never permanently suppress background
 * task completion wakeups.
 */
export async function reapStaleVoiceCalls(
  options: {
    startup?: boolean;
    maxAgeMs?: number;
    onConversationReleased?: (conversationId: string) => Promise<void>;
  } = {},
): Promise<number> {
  const nowMs = Date.now();
  const maxAgeMs = options.maxAgeMs ?? VOICE_CALL_STALE_MS;
  const evicted = options.startup
    ? []
    : evictStaleVoiceCalls(nowMs, maxAgeMs);
  const releasedConversations = new Set(evicted.map((item) => item.conversationId));

  const cutoff = new Date(nowMs - maxAgeMs);
  const conds = [eq(voiceCalls.status, "active")];
  if (!options.startup) {
    conds.push(lt(voiceCalls.updatedAt, cutoff));
  }
  const staleRows = await db
    .select({
      id: voiceCalls.id,
      conversationId: voiceCalls.conversationId,
      startedAt: voiceCalls.startedAt,
    })
    .from(voiceCalls)
    .where(and(...conds));

  let reapedCount = 0;
  const nowDate = new Date(nowMs);
  const cmd = !options.startup ? getRedisClient() : null;
  let aliveIds = new Set<string>();
  if (cmd && staleRows.length > 0) {
    try {
      const vals = await cmd.mget(...staleRows.map((row) => voiceCallKey(row.id)));
      for (let i = 0; i < staleRows.length; i += 1) {
        if (vals[i] !== null && vals[i] !== undefined) {
          aliveIds.add(staleRows[i]!.id);
        }
      }
    } catch {
      // Transient Redis error: skip reaping to avoid dropping live remote calls.
      aliveIds = new Set(staleRows.map((row) => row.id));
    }
  }
  for (const row of staleRows) {
    if (aliveIds.has(row.id)) continue;
    const durationSeconds = Math.max(
      0,
      Math.round((nowMs - row.startedAt.getTime()) / 1000),
    );
    const [updated] = await db
      .update(voiceCalls)
      .set({
        status: "failed",
        endedAt: nowDate,
        durationSeconds,
        updatedAt: nowDate,
      })
      .where(and(eq(voiceCalls.id, row.id), eq(voiceCalls.status, "active")))
      .returning({ id: voiceCalls.id });
    if (!updated) continue;
    reapedCount += 1;
    unregisterActiveVoiceCall(row.conversationId, row.id);
    releasedConversations.add(row.conversationId);
  }

  if (evicted.length > 0) {
    const evictedIds = evicted.map((item) => item.voiceCallId);
    if (isRedisEnabled()) {
      for (const item of evicted) {
        void removeVoiceCallFromRedis(item.conversationId, item.voiceCallId);
      }
    }
    await db
      .update(voiceCalls)
      .set({
        status: "failed",
        endedAt: nowDate,
        updatedAt: nowDate,
      })
      .where(
        and(inArray(voiceCalls.id, evictedIds), eq(voiceCalls.status, "active")),
      )
      .catch(() => undefined);
  }

  if (options.onConversationReleased) {
    for (const convId of releasedConversations) {
      if (!(await hasActiveVoiceCallAsync(convId, nowMs, maxAgeMs))) {
        await options.onConversationReleased(convId).catch(() => undefined);
      }
    }
  }
  return reapedCount;
}
