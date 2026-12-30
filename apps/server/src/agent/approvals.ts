import { and, eq, exists, inArray } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import { agentRuns, pendingApprovals, type AgentRun, type PendingApproval } from "../db/schema.js";
import { decryptAtRest, signApprovalPayload, verifyApprovalSignature } from "../lib/crypto.js";
import { buildApprovalDeepLink, sendPushToUser } from "../notifications/web-push.js";
import { eventBus } from "./event-bus.js";
import type { ToolContext } from "./tools.js";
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

const APPROVAL_TIMEOUT_MS = 10 * 60_000;
type ApprovalInput = Parameters<ToolContext["requestApproval"]>[0];
const approvalSecretFields = (input: ApprovalInput) => input.secretFields ?? ["apiKey"];

function approvalArguments(input: ApprovalInput) {
  return input.requiresSecret
    ? { ...input.args, requiresSecret: true, secretFields: approvalSecretFields(input) }
    : input.args;
}

// Verify the canonical tool and arguments again after device resolution. A changed
// target, missing secret or a different field list needs a fresh user decision.
export function verifiedApprovalDecision(approval: PendingApproval, input: ApprovalInput): ApprovalDecision {
  const denied = { approved: false, reason: "approval_resume_requires_new_approval" };
  if (approval.status !== "approved" || approval.decidedByUserId !== approval.requiredApproverUserId) return denied;
  const payload = approvalSignaturePayload({
    ...approval,
    toolCallId: input.toolCallId, toolName: input.toolName, targetDevice: input.targetDevice,
    argumentsJson: approvalArguments(input),
  });
  if (!verifyApprovalSignature(payload, approval.hmacSignature)) return denied;
  const accepted: ApprovalDecision = { approved: true };
  if (approval.decisionReason) accepted.reason = approval.decisionReason;
  if (!input.requiresSecret) return accepted;
  const fields = approvalSecretFields(input);
  if (!approval.secretValuesEncrypted || !fields.length) return denied;
  try {
    const values = JSON.parse(decryptAtRest(approval.secretValuesEncrypted));
    const secretValues: Record<string, string> = {};
    for (const field of fields) {
      if (typeof values?.[field] !== "string" || !values[field].trim()) return denied;
      secretValues[field] = values[field];
    }
    return { ...accepted, secretValues };
  } catch (err) {
    console.warn(`[approvals] secret decode failed id=${approval.id} type=${err instanceof Error ? err.name : typeof err}`);
    return denied;
  }
}

function notifyApproval(row: PendingApproval, input: ApprovalInput): void {
  const { id: approvalId, runId, conversationId, toolCallId, toolName, targetDevice, requiredApproverUserId } = row;
  eventBus.append(runId, {
    type: "approval_required", approvalId, toolCallId, toolName, targetDevice,
    argsSummary: row.argumentsJson, requiredApproverUserId, expiresAt: row.expiresAt.toISOString(),
  });
  void sendPushToUser(requiredApproverUserId, {
    title: "OvO · Approval required",
    body: input.requiresSecret ? `Tap to enter secret for ${toolName}`
      : targetDevice ? `${toolName} on ${targetDevice}` : toolName,
    url: buildApprovalDeepLink(conversationId, approvalId),
    tag: `approval:${approvalId}`,
    kind: "approval", approvalId, conversationId, requireInteraction: true,
  });
  void import("../channels/manager.js")
    .then(({ channelManager }) => channelManager.notifyApproval({ ...row, argumentsJson: input.args }))
    .catch((err) => console.warn(`[approvals] IM dispatch failed id=${approvalId}`, err));
}

export async function requestRunApproval(
  run: Pick<AgentRun, "id" | "conversationId" | "userId">,
  input: ApprovalInput,
  signal: AbortSignal,
): Promise<ApprovalDecision> {
  if (signal.aborted) return { approved: false, reason: "aborted" };
  const approvalId = crypto.randomUUID();
  const request = {
    id: approvalId,
    runId: run.id,
    conversationId: run.conversationId,
    toolCallId: input.toolCallId,
    toolName: input.toolName,
    targetDevice: input.targetDevice ?? null,
    argumentsJson: approvalArguments(input),
    requiredApproverUserId: run.userId,
    expiresAt: new Date(Date.now() + APPROVAL_TIMEOUT_MS),
  };
  const hmacSignature = signApprovalPayload(approvalSignaturePayload(request));
  const liveRun = and(
    eq(agentRuns.id, run.id), eq(agentRuns.leaseOwner, REPLICA_ID),
    inArray(agentRuns.status, ["running", "waiting_approval"]), eq(agentRuns.cancelRequested, false),
  );

  // A poller on another replica can decide as soon as the insert commits.
  // Register first, publish the pending row and waiting state together, then notify.
  const waiting = approvalManager.waitForDecision(approvalId, run.conversationId, APPROVAL_TIMEOUT_MS, signal);
  try {
    const row = await db.transaction(async (tx) => {
      const [active] = await tx.update(agentRuns)
        .set({ status: "waiting_approval", updatedAt: new Date() })
        .where(liveRun).returning({ id: agentRuns.id });
      if (!active) return;
      const [created] = await tx.insert(pendingApprovals).values({ ...request, hmacSignature }).returning();
      return created;
    });
    if (!row) {
      const cancelled = { approved: false, reason: "run_cancelled" };
      approvalManager.resolve(approvalId, cancelled);
      return cancelled;
    }
    if (approvalManager.hasWaiter(approvalId)) notifyApproval(row, input);
  } catch (error) {
    approvalManager.resolve(approvalId, { approved: false, reason: "approval_setup_failed" });
    throw error;
  }

  // RPC and timers wake the waiter. Only the signed, persisted decision can authorize execution.
  const wake = await waiting;
  const cancelled = signal.aborted || (!wake.approved &&
    ["superseded_by_new_message", "run_interrupted", "run_cancelled"].includes(wake.reason ?? ""));
  const id = eq(pendingApprovals.id, approvalId);
  if (cancelled) {
    await db.update(pendingApprovals)
      .set({ status: "cancelled", decisionReason: wake.reason ?? null, secretValuesEncrypted: null, resolvedAt: new Date() })
      .where(and(id, eq(pendingApprovals.status, "pending")));
    if (input.requiresSecret) {
      await db.update(pendingApprovals).set({ secretValuesEncrypted: null })
        .where(and(id, exists(db.select({ id: agentRuns.id }).from(agentRuns)
          .where(and(eq(agentRuns.id, run.id), eq(agentRuns.leaseOwner, REPLICA_ID))))));
    }
    return { approved: false, reason: signal.aborted ? "aborted" : wake.reason };
  }

  const resolved = await db.transaction(async tx => {
    const [active] = await tx.update(agentRuns).set({ status: "running", updatedAt: new Date() })
      .where(liveRun).returning({ id: agentRuns.id });
    if (!active) return;
    if (!wake.approved) {
      // A committed decision wins a simultaneous timeout or a lost notification.
      await tx.update(pendingApprovals)
        .set({ status: wake.reason === "approval_timeout" ? "expired" : "rejected",
          decisionReason: wake.reason ?? null, resolvedAt: new Date() })
        .where(and(id, eq(pendingApprovals.status, "pending")));
    }
    const [row] = await tx.select().from(pendingApprovals).where(and(id,
      eq(pendingApprovals.runId, run.id), eq(pendingApprovals.requiredApproverUserId, run.userId),
      eq(pendingApprovals.hmacSignature, hmacSignature))).limit(1);
    if (row?.secretValuesEncrypted) {
      await tx.update(pendingApprovals).set({ secretValuesEncrypted: null }).where(id);
    }
    return row;
  });
  if (!resolved || signal.aborted || resolved.status === "pending") return { approved: false, reason: "run_cancelled" };
  const decision = resolved.status === "approved"
    ? verifiedApprovalDecision(resolved, input)
    : { approved: false, reason: resolved.decisionReason ?? wake.reason };
  eventBus.append(run.id, {
    type: "approval_resolved", approvalId, status: resolved.status, decidedByUserId: resolved.decidedByUserId,
  });
  return decision;
}

export async function claimCancelledApprovals(
  conversationId: string,
  reason: string,
  runId?: string,
  database: Database = db,
) {
  // A decision or another canceller can win the race. Close only rows we claimed.
  const pending = await database
    .update(pendingApprovals)
    .set({
      status: "cancelled",
      decisionReason: reason,
      secretValuesEncrypted: null,
      resolvedAt: new Date(),
    })
    .where(
      and(
        eq(pendingApprovals.conversationId, conversationId),
        eq(pendingApprovals.status, "pending"),
        runId ? eq(pendingApprovals.runId, runId) : undefined,
      ),
    )
    .returning({
      id: pendingApprovals.id,
      toolCallId: pendingApprovals.toolCallId,
      toolName: pendingApprovals.toolName,
    });
  for (const approval of pending) {
    approvalManager.resolve(approval.id, { approved: false, reason });
  }
  return pending;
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
  runId?: string,
): Promise<number> {
  const pending = await claimCancelledApprovals(conversationId, reason, runId, database);
  if (!pending.length) return 0;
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
