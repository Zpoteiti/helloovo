import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  agentRuns,
  pendingApprovals,
} from "../db/schema.js";
import {
  appendMessage,
  findActiveRun,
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
export const MAX_RESTART_RESUME_ATTEMPTS = 1;
const RESTART_RESUME_ELIGIBLE_TRIGGERS = new Set(["web", "im", "approval_resume"]);

/** waiting_approval runs are durable and MUST NOT be reaped as crashed. */
export const REAPABLE_RUN_STATUSES = ["queued", "running"] as const;

export function isRestartResumeEligible(run: {
  triggerSource: string;
  cancelRequested?: boolean | null;
}): boolean {
  if (run.cancelRequested) return false;
  return RESTART_RESUME_ELIGIBLE_TRIGGERS.has(run.triggerSource);
}

/**
 * Count automatic restart-resume notices since the most recent user message
 * so repeated crashes on the same turn never trigger a restart loop.
 */
export function countRestartResumesSinceLastUser(
  rows: ReadonlyArray<{ role: string; partsJson?: unknown; supersededBySeq?: number | null }>,
): number {
  let count = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    if (row.supersededBySeq !== null && row.supersededBySeq !== undefined) continue;
    if (row.role === "user") break;
    if (
      row.role === "system_divider" &&
      Array.isArray(row.partsJson) &&
      row.partsJson.some(
        (part) =>
          part &&
          typeof part === "object" &&
          (part as { type?: unknown }).type === "restart-resume-notice",
      )
    ) {
      count += 1;
    }
  }
  return count;
}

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
    const canAutoResume =
      isRestartResumeEligible(run) &&
      countRestartResumesSinceLastUser(messages) < MAX_RESTART_RESUME_ATTEMPTS &&
      !(await findActiveRun(run.conversationId).catch(() => null));
    const parts: unknown[] = [
      ...relevant.map((approval) => ({
        type: "tool-result",
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        output: {
          type: "text",
          value:
            "Tool execution was interrupted by a server restart before completion. No blind replay was performed; verify workspace and external state or ask the user before retrying side-effecting actions.",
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
              "Tool execution was interrupted by a server restart; it may or may not have completed. Read-only steps may continue directly; verify state or ask the user before repeating writes, commands, or external side effects.",
          },
        })),
    ];
    if (parts.length > 0) {
      await appendMessage({
        conversationId: run.conversationId,
        role: "tool",
        partsJson: parts,
      });
    } else if (!canAutoResume) {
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
    if (canAutoResume) {
      await appendMessage({
        conversationId: run.conversationId,
        role: "system_divider",
        partsJson: [
          {
            type: "restart-resume-notice",
            text:
              "The server restarted while your previous run was in progress. Review the completed steps and any interrupted tool results above. Do NOT blindly repeat writes, commands, or external side effects that may already have succeeded (check state or ask the user if unsure). Read-only work can continue directly to finish the user's request.",
          },
        ],
        userId: run.userId,
      });
      const { startRestartResumeRun } = await import("./runtime.js");
      await startRestartResumeRun({
        conversationId: run.conversationId,
        userId: run.userId,
        triggerSource: run.triggerSource,
        model: run.modelJson,
        permissionMode: run.permissionMode,
      }).catch((err) => {
        console.warn("[reaper] failed to auto-resume interrupted run", err);
      });
    }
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
