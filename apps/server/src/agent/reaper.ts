import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  agentRuns,
  pendingApprovals,
} from "../db/schema.js";
import {
  appendMessage,
  listMessages,
  listPendingApprovalsForConversation,
} from "../db/conversation-repo.js";
import { approvalManager } from "./approvals.js";
import { eventBus } from "./event-bus.js";
import {
  getActiveRunHandle,
  unregisterActiveRun,
} from "./active-runs.js";
import { reapStaleBackgroundTasks } from "./background-tasks.js";
import { reapStaleVoiceCalls } from "../voice/registry.js";

const LEASE_DURATION_MS = 60_000;

/** waiting_approval runs are durable and MUST NOT be reaped as crashed. */
export const REAPABLE_RUN_STATUSES = ["queued", "running"] as const;

export interface DanglingToolCall {
  toolCallId: string;
  toolName: string;
}

/**
 * Find assistant tool-call parts that have no matching tool-result part.
 * The reaper closes these with a synthetic result instead of retrying.
 */
export function collectDanglingToolCalls(
  rows: Array<{ role: string; partsJson: unknown[]; supersededBySeq?: number | null }>,
): DanglingToolCall[] {
  const calls = new Map<string, DanglingToolCall>();
  const results = new Set<string>();
  for (const row of rows) {
    if (row.supersededBySeq !== null && row.supersededBySeq !== undefined) continue;
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    if (row.role === "assistant") {
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const item = part as { type?: unknown; toolCallId?: unknown; toolName?: unknown };
        if (
          item.type === "tool-call" &&
          typeof item.toolCallId === "string" &&
          typeof item.toolName === "string"
        ) {
          calls.set(item.toolCallId, {
            toolCallId: item.toolCallId,
            toolName: item.toolName,
          });
        }
      }
    } else if (row.role === "tool") {
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const item = part as { type?: unknown; toolCallId?: unknown };
        if (item.type === "tool-result" && typeof item.toolCallId === "string") {
          results.add(item.toolCallId);
        }
      }
    }
  }
  return [...calls.values()].filter((call) => !results.has(call.toolCallId));
}

/**
 * Reaper for crashed/expired runs. NEVER auto-retries non-idempotent exec or
 * writes: marks interrupted, appends a synthetic tool_result advising state
 * verification, cancels dangling approvals, and closes any active sandbox.
 */
export async function reapStaleRuns(): Promise<number> {
  const now = new Date();
  const cutoff = new Date(now.getTime() - LEASE_DURATION_MS);
  const stale = await db
    .select()
    .from(agentRuns)
    .where(
      and(
        inArray(agentRuns.status, [...REAPABLE_RUN_STATUSES]),
        or(
          lt(agentRuns.leaseExpiresAt, now),
          and(
            isNull(agentRuns.leaseExpiresAt),
            lt(agentRuns.startedAt, cutoff),
          ),
          and(
            eq(agentRuns.status, "queued"),
            isNull(agentRuns.startedAt),
            lt(agentRuns.createdAt, cutoff),
          ),
        ),
      ),
    );
  let reapedCount = 0;
  for (const run of stale) {
    const [reaped] = await db
      .update(agentRuns)
      .set({
        status: "interrupted",
        finishedAt: now,
        leaseOwner: null,
        leaseExpiresAt: null,
        errorCode: "reaped",
        errorMessage: "Run lease expired; marked interrupted without automatic retry",
        updatedAt: now,
      })
      .where(
        and(
          eq(agentRuns.id, run.id),
          inArray(agentRuns.status, [...REAPABLE_RUN_STATUSES]),
        ),
      )
      .returning({ id: agentRuns.id });
    if (!reaped) continue;
    reapedCount += 1;
    const handle = getActiveRunHandle(run.id);
    if (handle) {
      handle.abort.abort(new Error("reaped"));
      try {
        await handle.killSandbox?.();
      } catch {
        // best effort
      }
      unregisterActiveRun(run.id);
    }
    const approvals = await listPendingApprovalsForConversation(run.conversationId);
    const relevant = approvals.filter((approval) => approval.runId === run.id);
    if (relevant.length > 0) {
      await db
        .update(pendingApprovals)
        .set({
          status: "cancelled",
          decisionReason: "run_interrupted",
          secretValuesEncrypted: null,
          resolvedAt: now,
        })
        .where(inArray(pendingApprovals.id, relevant.map((item) => item.id)));
      for (const approval of relevant) {
        approvalManager.resolve(approval.id, { approved: false, reason: "run_interrupted" });
      }
    }
    const messages = await listMessages(run.conversationId).catch(() => []);
    const dangling = collectDanglingToolCalls(messages);
    const approvalCallIds = new Set(relevant.map((approval) => approval.toolCallId));
    const parts: unknown[] = [
      ...relevant.map((approval) => ({
        type: "tool-result",
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        output: {
          type: "text",
          value:
            "Run was interrupted after a crash/restart. No retry was attempted; check workspace and external state before retrying.",
        },
      })),
      ...dangling
        .filter((call) => !approvalCallIds.has(call.toolCallId))
        .map((call) => ({
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: {
            type: "text",
            value:
              "Tool execution was interrupted after a crash/restart. No automatic retry was attempted; verify workspace and external state before retrying.",
          },
        })),
    ];
    if (parts.length > 0) {
      await appendMessage({
        conversationId: run.conversationId,
        role: "tool",
        partsJson: parts,
      });
    } else {
      await appendMessage({
        conversationId: run.conversationId,
        role: "assistant",
        partsJson: [
          {
            type: "text",
            text: "Previous run was interrupted after a crash/restart. Verify workspace and external state before issuing new commands.",
          },
        ],
      });
    }
    eventBus.appendDone(run.id, "interrupted");
  }
  await reapStaleBackgroundTasks().catch(() => 0);
  await reapStaleVoiceCalls({
    onConversationReleased: async (convId) => {
      const { triggerBackgroundWakeupRun } = await import("./runtime.js");
      await triggerBackgroundWakeupRun(convId).catch(() => undefined);
    },
  }).catch(() => 0);
  return reapedCount;
}
