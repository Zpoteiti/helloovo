import type {
  AskQuestionAnswers,
  AskQuestionPrompt,
  AskQuestionStatus,
} from "@helloovo/shared";
import {
  REPLICA_ID,
  askQuestionRpcChannel,
  deleteRedisKeyIfMatch,
  getRedisClient,
  registerRpcHandler,
  sendRpcToReplica,
} from "../infra/redis.js";
import { eventBus } from "./event-bus.js";

export const ASK_QUESTION_TIMEOUT_MS = 15 * 60_000;
const RESOLVED_TOMBSTONE_TTL_SECONDS = 300;
const PENDING_TTL_BUFFER_SECONDS = 60;

export function pendingQuestionKey(questionId: string): string {
  return `ovo:askq:${questionId}`;
}

export function conversationPendingQuestionKey(conversationId: string): string {
  return `ovo:askq:conv:${conversationId}`;
}

export function resolvedQuestionTombstoneKey(questionId: string): string {
  return `ovo:askq:resolved:${questionId}`;
}

export interface PendingAskQuestionRecord {
  questionId: string;
  runId: string;
  conversationId: string;
  toolCallId: string;
  userId: string;
  questions: AskQuestionPrompt[];
  expiresAt: string;
  ownerReplicaId: string;
}

export interface AskQuestionResolution {
  status: AskQuestionStatus;
  answers?: AskQuestionAnswers;
  reason?: string | null;
  resolvedByUserId?: string | null;
  /** True when the HTTP route/RPC handler already emitted `ask_question_resolved`. */
  emittedByHandler?: boolean;
}

interface Waiter {
  record: PendingAskQuestionRecord;
  resolve: (resolution: AskQuestionResolution) => void;
}

function emitQuestionResolved(
  record: PendingAskQuestionRecord,
  resolution: AskQuestionResolution,
): void {
  eventBus.append(record.runId, {
    type: "ask_question_resolved",
    questionId: record.questionId,
    conversationId: record.conversationId,
    status: resolution.status,
    ...(resolution.answers !== undefined ? { answers: resolution.answers } : {}),
    reason: resolution.reason ?? null,
    resolvedByUserId: resolution.resolvedByUserId ?? null,
  });
}

function tryGetRedis() {
  try {
    return getRedisClient();
  } catch {
    return null;
  }
}

async function deleteKeyIfMatch(key: string, expectedValue: string): Promise<boolean> {
  const client = tryGetRedis();
  if (!client) return false;
  try {
    return await deleteRedisKeyIfMatch(key, expectedValue, client);
  } catch (err) {
    console.warn(`[ask-question] conditional delete failed key=${key}`, err);
    return false;
  }
}

async function writeTombstone(questionId: string, status: AskQuestionStatus): Promise<void> {
  const client = tryGetRedis();
  if (!client) return;
  try {
    await client.set(
      resolvedQuestionTombstoneKey(questionId),
      status,
      "EX",
      RESOLVED_TOMBSTONE_TTL_SECONDS,
    );
  } catch {
    // Best-effort tombstone for 409 conflict responses.
  }
}

class AskQuestionManager {
  private readonly waiters = new Map<string, Waiter>();
  private readonly localTombstones = new Map<string, AskQuestionStatus>();

  private rememberLocalTombstone(questionId: string, status: AskQuestionStatus): void {
    this.localTombstones.set(questionId, status);
    const timer = setTimeout(() => {
      if (this.localTombstones.get(questionId) === status) {
        this.localTombstones.delete(questionId);
      }
    }, RESOLVED_TOMBSTONE_TTL_SECONDS * 1000);
    timer.unref?.();
  }

  async registerAndWait(
    record: PendingAskQuestionRecord,
    timeoutMs: number = ASK_QUESTION_TIMEOUT_MS,
    signal?: AbortSignal,
    onReady?: () => void,
  ): Promise<AskQuestionResolution> {
    const rawJson = JSON.stringify(record);
    const waiting = new Promise<AskQuestionResolution>((resolve) => {
      let settled = false;
      const finish = (resolution: AskQuestionResolution) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(record.questionId);
        this.rememberLocalTombstone(record.questionId, resolution.status);
        if (!resolution.emittedByHandler) {
          void deleteKeyIfMatch(pendingQuestionKey(record.questionId), rawJson);
          void deleteKeyIfMatch(conversationPendingQuestionKey(record.conversationId), record.questionId);
          void writeTombstone(record.questionId, resolution.status);
        }
        resolve(resolution);
      };
      const onAbort = () =>
        finish({
          status: "cancelled",
          reason: "aborted",
          resolvedByUserId: null,
        });
      const timer = setTimeout(
        () =>
          finish({
            status: "expired",
            reason: "question_timeout",
            resolvedByUserId: null,
          }),
        timeoutMs,
      );
      timer.unref?.();
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.set(record.questionId, { record, resolve: finish });
    });

    // Install the RPC waiter before publishing either key. Dispatch both writes
    // before yielding so an abort cannot leave a late conversation mapping.
    const client = tryGetRedis();
    if (client && this.hasWaiter(record.questionId)) {
      const ttl = Math.max(60, Math.ceil(timeoutMs / 1000) + PENDING_TTL_BUFFER_SECONDS);
      const results = await Promise.allSettled([
        client.set(pendingQuestionKey(record.questionId), rawJson, "EX", ttl),
        client.set(conversationPendingQuestionKey(record.conversationId), record.questionId, "EX", ttl),
      ]);
      for (const result of results) {
        if (result.status === "rejected") console.warn(`[ask-question] failed to persist id=${record.questionId}`, result.reason);
      }
    }
    if (this.hasWaiter(record.questionId)) onReady?.();
    return waiting;
  }

  getPendingLocal(questionId: string): PendingAskQuestionRecord | null {
    return this.waiters.get(questionId)?.record ?? null;
  }

  getLocalTombstone(questionId: string): AskQuestionStatus | null {
    return this.localTombstones.get(questionId) ?? null;
  }

  resolveLocal(questionId: string, resolution: AskQuestionResolution): boolean {
    const waiter = this.waiters.get(questionId);
    if (!waiter) return false;
    waiter.resolve(resolution);
    return true;
  }

  cancelForConversationLocal(conversationId: string, reason: string): PendingAskQuestionRecord[] {
    const cancelled: PendingAskQuestionRecord[] = [];
    for (const waiter of [...this.waiters.values()]) {
      if (waiter.record.conversationId !== conversationId) continue;
      cancelled.push(waiter.record);
      waiter.resolve({
        status: "cancelled",
        reason,
        resolvedByUserId: null,
      });
    }
    return cancelled;
  }

  hasWaiter(questionId: string): boolean {
    return this.waiters.has(questionId);
  }
}

export const askQuestionManager = new AskQuestionManager();

export async function lookupPendingQuestion(questionId: string): Promise<{
  record: PendingAskQuestionRecord | null;
  rawJson: string | null;
  resolvedStatus: AskQuestionStatus | null;
}> {
  const client = tryGetRedis();
  if (client) {
    try {
      const rawJson = await client.get(pendingQuestionKey(questionId));
      if (rawJson) {
        const parsed = JSON.parse(rawJson) as PendingAskQuestionRecord;
        if (parsed && parsed.questionId === questionId) {
          return { record: parsed, rawJson, resolvedStatus: null };
        }
      }
      const tombstone = await client.get(resolvedQuestionTombstoneKey(questionId));
      if (
        tombstone === "answered" ||
        tombstone === "dismissed" ||
        tombstone === "expired" ||
        tombstone === "cancelled"
      ) {
        return { record: null, rawJson: null, resolvedStatus: tombstone };
      }
    } catch {
      // Fall back to local state below if Redis fails transiently.
    }
  }
  const local = askQuestionManager.getPendingLocal(questionId);
  if (local) {
    return { record: local, rawJson: JSON.stringify(local), resolvedStatus: null };
  }
  return {
    record: null,
    rawJson: null,
    resolvedStatus: askQuestionManager.getLocalTombstone(questionId),
  };
}

type QuestionClaim = { claimed: boolean; resolved: boolean; unavailable?: boolean };
type QuestionRpc = { questionId: string; resolution: AskQuestionResolution };
const unavailable: QuestionClaim = { claimed: false, resolved: false, unavailable: true };
const conflict: QuestionClaim = { claimed: false, resolved: false };

// Only the replica that can actually wake the tool consumes its Redis record.
// If RPC fails before arrival, an HTTP retry can still deliver the answer.
async function resolveOwnedQuestion(
  questionId: string,
  rawJson: string | null,
  resolution: AskQuestionResolution,
): Promise<QuestionClaim> {
  const record = askQuestionManager.getPendingLocal(questionId);
  if (!record) return askQuestionManager.getLocalTombstone(questionId) ? conflict : unavailable;
  if (record.ownerReplicaId !== REPLICA_ID) return unavailable;
  const expected = JSON.stringify(record);
  if (rawJson && rawJson !== expected) return conflict;
  try {
    if (!await deleteRedisKeyIfMatch(pendingQuestionKey(questionId), expected, getRedisClient())) return conflict;
  } catch (error) {
    console.warn(`[ask-question] claim failed id=${questionId}`, error);
    return unavailable;
  }
  const enriched = { ...resolution, emittedByHandler: true };
  // Cancellation or timeout may have settled the waiter during the Redis call.
  if (!askQuestionManager.resolveLocal(questionId, enriched)) return conflict;
  emitQuestionResolved(record, enriched);
  await Promise.all([
    deleteKeyIfMatch(conversationPendingQuestionKey(record.conversationId), questionId),
    writeTombstone(questionId, resolution.status),
  ]);
  return { claimed: true, resolved: true };
}

/** Call only after authorization and answer validation. */
export async function claimAndResolvePendingQuestion(
  record: PendingAskQuestionRecord,
  rawJson: string | null,
  resolution: Omit<AskQuestionResolution, "emittedByHandler">,
): Promise<QuestionClaim> {
  const { ownerReplicaId, questionId } = record;
  if (ownerReplicaId === REPLICA_ID) return resolveOwnedQuestion(questionId, rawJson, resolution);
  try {
    const result = await sendRpcToReplica<QuestionRpc, QuestionClaim>(
      ownerReplicaId, askQuestionRpcChannel(ownerReplicaId), { questionId, resolution }, 3_000,
    );
    return result?.resolved ? { claimed: true, resolved: true } : result?.claimed === false ? result : unavailable;
  } catch (error) {
    console.warn(`[ask-question] owner unreachable id=${questionId}`, error instanceof Error ? error.message : error);
    return unavailable;
  }
}

/**
 * Cancel any pending interactive question for a conversation (local or remote).
 */
export async function cancelPendingQuestionsForConversation(
  conversationId: string,
  reason = "cancelled",
): Promise<number> {
  const localCancelled = askQuestionManager.cancelForConversationLocal(conversationId, reason);
  const localIds = new Set(localCancelled.map((r) => r.questionId));
  let count = localCancelled.length;

  const client = tryGetRedis();
  if (client) {
    try {
      const qid = await client.get(conversationPendingQuestionKey(conversationId));
      if (qid && !localIds.has(qid)) {
        const lookedUp = await lookupPendingQuestion(qid);
        if (lookedUp.record && lookedUp.record.conversationId === conversationId) {
          const res = await claimAndResolvePendingQuestion(
            lookedUp.record,
            lookedUp.rawJson,
            { status: "cancelled", reason, resolvedByUserId: null },
          );
          if (res.claimed) count += 1;
        }
      }
    } catch {
      // Best-effort remote cancellation.
    }
  }

  return count;
}

let unregisterAskQuestionRpc: (() => void) | null = null;

export function initAskQuestionsCluster(): void {
  unregisterAskQuestionRpc?.();
  unregisterAskQuestionRpc = registerRpcHandler<QuestionRpc, QuestionClaim>(
    askQuestionRpcChannel(REPLICA_ID),
    async (payload) => {
      if (!payload || typeof payload.questionId !== "string" || !payload.resolution) return conflict;
      return resolveOwnedQuestion(payload.questionId, null, payload.resolution);
    },
  );
}
