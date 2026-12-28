import { and, eq, inArray } from "drizzle-orm";
import type { ApprovalStatus } from "@helloovo/shared";
import { db, type Database } from "../db/index.js";
import { pendingApprovals } from "../db/schema.js";
import { appendMessage } from "../db/conversation-repo.js";
import {
  REPLICA_ID,
  approvalRpcChannel,
  registerRpcHandler,
} from "../infra/redis.js";

export interface ApprovalDecision {
  approved: boolean;
  reason?: string;
  secretValues?: Record<string, string>;
}

interface Waiter {
  conversationId: string;
  resolve: (decision: ApprovalDecision) => void;
}

class ApprovalManager {
  private readonly waiters = new Map<string, Waiter>();

  waitForDecision(
    approvalId: string,
    conversationId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<ApprovalDecision> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (decision: ApprovalDecision) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.waiters.delete(approvalId);
        resolve(decision);
      };
      const onAbort = () => finish({ approved: false, reason: "aborted" });
      const timer = setTimeout(
        () => finish({ approved: false, reason: "approval_timeout" }),
        timeoutMs,
      );
      timer.unref?.();
      if (signal) {
        if (signal.aborted) {
          finish({ approved: false, reason: "aborted" });
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.waiters.set(approvalId, { conversationId, resolve: finish });
    });
  }

  resolve(approvalId: string, decision: ApprovalDecision): boolean {
    const waiter = this.waiters.get(approvalId);
    if (!waiter) return false;
    this.waiters.delete(approvalId);
    waiter.resolve(decision);
    return true;
  }

  cancelForConversation(conversationId: string, reason: string): number {
    let count = 0;
    for (const [id, waiter] of this.waiters.entries()) {
      if (waiter.conversationId !== conversationId) continue;
      this.waiters.delete(id);
      waiter.resolve({ approved: false, reason });
      count += 1;
    }
    return count;
  }

  hasWaiter(approvalId: string): boolean {
    return this.waiters.has(approvalId);
  }
}

export const approvalManager = new ApprovalManager();

let unregisterApprovalRpc: (() => void) | null = null;

export function initApprovalsCluster(): void {
  unregisterApprovalRpc?.();
  unregisterApprovalRpc = registerRpcHandler<
    { approvalId?: string; decision?: ApprovalDecision },
    { resolved: boolean }
  >(approvalRpcChannel(REPLICA_ID), async (payload) => {
    if (
      !payload ||
      typeof payload.approvalId !== "string" ||
      !payload.decision ||
      typeof payload.decision.approved !== "boolean"
    ) {
      return { resolved: false };
    }
    return {
      resolved: approvalManager.resolve(payload.approvalId, payload.decision),
    };
  });
}

function stableJsonStringify(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJsonStringify(item)).join(",")}]`;
  }
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJsonStringify(rec[k])}`).join(",")}}`;
}

export function approvalSignaturePayload(approval: {
  runId: string;
  toolCallId: string;
  toolName: string;
  targetDevice?: string | null;
  argumentsJson?: unknown;
  requiredApproverUserId: string;
  expiresAt: Date;
}): string {
  return [
    approval.runId,
    approval.toolCallId,
    approval.toolName,
    approval.targetDevice ?? "",
    stableJsonStringify(approval.argumentsJson ?? null),
    approval.requiredApproverUserId,
    approval.expiresAt.toISOString(),
  ].join(":");
}

/**
 * Auto-cancel dangling pending approvals when a new message arrives, append
 * synthetic tool_result parts to close the tool_call cleanly, and notify the
 * in-memory run waiter.
 */
export async function cancelPendingApprovalsForConversation(
  conversationId: string,
  reason = "superseded_by_new_message",
  database: Database = db,
): Promise<number> {
  const pending = await database
    .select()
    .from(pendingApprovals)
    .where(
      and(
        eq(pendingApprovals.conversationId, conversationId),
        eq(pendingApprovals.status, "pending"),
      ),
    );
  if (pending.length === 0) return 0;
  const now = new Date();
  await database
    .update(pendingApprovals)
    .set({
      status: "cancelled" satisfies ApprovalStatus,
      decisionReason: reason,
      secretValuesEncrypted: null,
      resolvedAt: now,
    })
    .where(
      inArray(
        pendingApprovals.id,
        pending.map((row) => row.id),
      ),
    );
  for (const approval of pending) {
    approvalManager.resolve(approval.id, { approved: false, reason });
  }
  await appendMessage(
    {
      conversationId,
      role: "tool",
      partsJson: pending.map((approval) => ({
        type: "tool-result",
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        output: {
          type: "text",
          value: `Approval cancelled (${reason}); no action was taken. Verify state before retrying.`,
        },
      })),
    },
    database,
  );
  return pending.length;
}
