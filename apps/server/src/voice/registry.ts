import { and, eq, inArray, lt } from "drizzle-orm";
import { db } from "../db/index.js";
import { voiceCalls } from "../db/schema.js";

export const VOICE_CALL_STALE_MS = 45_000;

const activeVoiceCallsByConversation = new Map<string, Map<string, number>>();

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
}

export function unregisterActiveVoiceCall(
  conversationId: string,
  voiceCallId: string,
): void {
  const map = activeVoiceCallsByConversation.get(conversationId);
  if (!map) return;
  map.delete(voiceCallId);
  if (map.size === 0) {
    activeVoiceCallsByConversation.delete(conversationId);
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
  for (const row of staleRows) {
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
      if (!hasActiveVoiceCall(convId, nowMs, maxAgeMs)) {
        await options.onConversationReleased(convId).catch(() => undefined);
      }
    }
  }
  return reapedCount;
}
