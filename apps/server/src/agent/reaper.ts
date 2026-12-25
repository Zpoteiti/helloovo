import { and, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  agentRuns,
  pendingApprovals,
} from "../db/schema.js";
import { appendMessage, listPendingApprovalsForConversation } from "../db/conversation-repo.js";
import { approvalManager } from "./approvals.js";
import { eventBus } from "./event-bus.js";
import {
  getActiveRunHandle,
  unregisterActiveRun,
} from "./active-runs.js";

const LEASE_DURATION_MS = 60_000;

/**
 * Reaper for crashed/expired runs. NEVER auto-retries non-idempotent exec or
 * writes: marks interrupted, appends a synthetic tool_result advising state
 * verification, cancels dangling approvals, and closes any active sandbox.
 */
export async function reapStaleRuns(): Promise<number> {
  const now = new Date();
  const stale = await db
    .select()
    .from(agentRuns)
    .where(
      and(
        inArray(agentRuns.status, ["queued", "running", "waiting_approval"]),
        or(
          lt(agentRuns.leaseExpiresAt, now),
          and(
            isNull(agentRuns.leaseExpiresAt),
            lt(agentRuns.startedAt, new Date(now.getTime() - LEASE_DURATION_MS)),
          ),
        ),
      ),
    );
  for (const run of stale) {
    await db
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
      .where(eq(agentRuns.id, run.id));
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
        .set({ status: "cancelled", decisionReason: "run_interrupted", resolvedAt: now })
        .where(inArray(pendingApprovals.id, relevant.map((item) => item.id)));
      for (const approval of relevant) {
        approvalManager.resolve(approval.id, { approved: false, reason: "run_interrupted" });
      }
    }
    await appendMessage({
      conversationId: run.conversationId,
      role: "tool",
      partsJson: [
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
        {
          type: "tool-result",
          toolCallId: `reaper_${run.id}`,
          toolName: "run_reaper",
          output: {
            type: "text",
            value:
              "Previous run was interrupted. Verify state before issuing new exec/write commands.",
          },
        },
      ],
    });
    eventBus.appendDone(run.id, "interrupted");
  }
  return stale.length;
}
