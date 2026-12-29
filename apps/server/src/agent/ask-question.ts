import type {
  AskQuestionAnswers,
  AskQuestionPrompt,
  AskQuestionStatus,
} from "@helloovo/shared";
import {
  REPLICA_ID,
  askQuestionRpcChannel,
  getRedisClient,
  registerRpcHandler,
  sendRpcToReplica,
} from "../infra/redis.js";
import { eventBus } from "./event-bus.js";

export const ASK_QUESTION_TIMEOUT_MS = 15 * 60_000;
const RESOLVED_TOMBSTONE_TTL_SECONDS = 300;
const PENDING_TTL_BUFFER_SECONDS = 60;

const DELETE_IF_MATCH_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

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
  rawJson: string;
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
    const res = await client.eval(DELETE_IF_MATCH_LUA, 1, key, expectedValue);
    return Number(res) === 1;
  } catch {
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
  ): Promise<AskQuestionResolution> {
    const rawJson = JSON.stringify(record);
    const ttlSeconds = Math.max(60, Math.ceil(timeoutMs / 1000) + PENDING_TTL_BUFFER_SECONDS);
    const client = tryGetRedis();
    if (client) {
      await client
        .set(pendingQuestionKey(record.questionId), rawJson, "EX", ttlSeconds)
        .catch((err) => console.warn(`[ask-question] failed to persist pending question id=${record.questionId}`, err));
      await client
        .set(
          conversationPendingQuestionKey(record.conversationId),
          record.questionId,
          "EX",
          ttlSeconds,
        )
        .catch((err) => console.warn(`[ask-question] failed to persist conv question mapping conv=${record.conversationId}`, err));
    }

    return new Promise((resolve) => {
      let settled = false;
      const finish = (resolution: AskQuestionResolution) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(record.questionId);
        this.rememberLocalTombstone(record.questionId, resolution.status);
        void deleteKeyIfMatch(pendingQuestionKey(record.questionId), rawJson);
        void deleteKeyIfMatch(
          conversationPendingQuestionKey(record.conversationId),
          record.questionId,
        );
        void writeTombstone(record.questionId, resolution.status);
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
      this.waiters.set(record.questionId, { record, rawJson, resolve: finish });
    });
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

/**
 * Atomically claim and resolve a pending question across replicas.
 * Must be called ONLY after authorization and answer validation succeed.
 */
export async function claimAndResolvePendingQuestion(
  record: PendingAskQuestionRecord,
  rawJson: string | null,
  resolution: Omit<AskQuestionResolution, "emittedByHandler">,
): Promise<{ claimed: boolean; resolved: boolean }> {
  const client = tryGetRedis();
  if (client && rawJson) {
    const deleted = await deleteKeyIfMatch(pendingQuestionKey(record.questionId), rawJson);
    if (!deleted) {
      // Fail closed on Redis errors so two replicas can never double-resolve.
      let stillPresent: string | null;
      try {
        stillPresent = await client.get(pendingQuestionKey(record.questionId));
      } catch {
        return { claimed: false, resolved: false };
      }
      if (stillPresent !== null || !askQuestionManager.hasWaiter(record.questionId)) {
        return { claimed: false, resolved: false };
      }
    }
    await deleteKeyIfMatch(
      conversationPendingQuestionKey(record.conversationId),
      record.questionId,
    );
    await writeTombstone(record.questionId, resolution.status);
  } else if (!askQuestionManager.hasWaiter(record.questionId)) {
    return { claimed: false, resolved: false };
  }

  const enriched: AskQuestionResolution = {
    ...resolution,
    emittedByHandler: true,
  };
  const resolvedLocally = askQuestionManager.resolveLocal(record.questionId, enriched);
  if (resolvedLocally) {
    emitQuestionResolved(record, enriched);
    return { claimed: true, resolved: true };
  }

  if (record.ownerReplicaId && record.ownerReplicaId !== REPLICA_ID) {
    try {
      const rpcRes = await sendRpcToReplica<
        { questionId: string; resolution: AskQuestionResolution },
        { resolved: boolean }
      >(
        record.ownerReplicaId,
        askQuestionRpcChannel(record.ownerReplicaId),
        { questionId: record.questionId, resolution: enriched },
        3_000,
      );
      return { claimed: true, resolved: Boolean(rpcRes?.resolved) };
    } catch (error) {
      console.warn(
        "[ask-question] remote RPC resolve failed:",
        error instanceof Error ? error.message : String(error),
      );
      return { claimed: true, resolved: false };
    }
  }

  return { claimed: true, resolved: false };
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
  unregisterAskQuestionRpc = registerRpcHandler<
    { questionId?: string; resolution?: AskQuestionResolution },
    { resolved: boolean }
  >(askQuestionRpcChannel(REPLICA_ID), async (payload) => {
    if (!payload || typeof payload.questionId !== "string" || !payload.resolution) {
      return { resolved: false };
    }
    const pending = askQuestionManager.getPendingLocal(payload.questionId);
    if (!pending) return { resolved: false };
    const resolution: AskQuestionResolution = {
      ...payload.resolution,
      emittedByHandler: true,
    };
    const resolved = askQuestionManager.resolveLocal(payload.questionId, resolution);
    if (resolved) {
      emitQuestionResolved(pending, resolution);
    }
    return { resolved };
  });
}
