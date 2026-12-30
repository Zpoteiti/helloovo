import { and, eq, exists, gt, inArray, isNull, lt, ne, notExists, or } from "drizzle-orm";
import {
  OVO_TARGET_DEVICE_PARAM,
  type ModelRef,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  agentRuns,
  messages as history,
  type AgentRun,
  pendingApprovals,
  savedApprovals,
  type PendingApproval,
} from "../db/schema.js";
import {
  appendMessagesAtomic,
  type AppendMessageInput,
  findActiveRun,
  findConversationById,
  listMessages,
} from "../db/conversation-repo.js";
import { verifyApprovalSignature } from "../lib/crypto.js";
import { listDeviceTools } from "../mcp/device-gateway.js";
import {
  listAccessibleDeviceIds,
  listAccessibleWorkspacesForUser,
} from "../security/access.js";
import { resolveSandboxMountPlans } from "./sandbox-sync.js";
import { workspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { approvalSignaturePayload, verifiedApprovalDecision } from "./approvals.js";
import { isGroupChannelConversation } from "../channels/formatting.js";
import { eventBus } from "./event-bus.js";
import { createManagedSandbox } from "./execution-helpers.js";
import { createSandboxProvider } from "./sandbox.js";
import {
  FROZEN_TOOL_NAMES,
  executeFrozenTool,
  type ToolContext,
} from "./tools.js";
import {
  createSharedToolCallbacks,
  isUnattendedTrigger,
  mapSavedApprovalRows,
} from "./tool-context.js";
import { startApprovalResumeRun } from "./runtime.js";

function isFrozenToolName(name: string): boolean {
  return (FROZEN_TOOL_NAMES as readonly string[]).includes(name);
}

export type ApprovalResumeOutcome =
  | "executed"
  | "rejected"
  | "skipped"
  | "cancelled";

function toolResultOutput(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return { type: "text", value: result };
  }
  if (
    result &&
    typeof result === "object" &&
    "type" in result &&
    typeof (result as { type?: unknown }).type === "string" &&
    ["text", "json", "error-text", "error-json", "content", "execution-denied"].includes(
      (result as { type: string }).type,
    )
  ) {
    return result as Record<string, unknown>;
  }
  return { type: "json", value: result ?? null };
}

export function buildSyntheticApprovalToolResult(
  approval: Pick<PendingApproval, "toolCallId" | "toolName">,
  text: string,
): Record<string, unknown> {
  return {
    type: "tool-result",
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    output: { type: "text", value: text },
  };
}

export function isApprovalSupersededByNewerMessage(
  approvalCreatedAt: Date,
  messages: Array<{ role: string; createdAt: Date }>,
): boolean {
  return messages.some(
    (message) =>
      message.role === "user" &&
      message.createdAt.getTime() > approvalCreatedAt.getTime(),
  );
}

function hasToolPart(
  rows: Array<{ role: string; partsJson: unknown[] }>,
  toolCallId: string,
  role: "assistant" | "tool",
): boolean {
  const type = role === "assistant" ? "tool-call" : "tool-result";
  return rows.some((row) => {
    if (row.role !== role || !Array.isArray(row.partsJson)) return false;
    return row.partsJson.some((part) =>
      part && typeof part === "object" &&
      "type" in part && part.type === type &&
      "toolCallId" in part && part.toolCallId === toolCallId,
    );
  });
}

async function executeApprovedTool(
  approval: PendingApproval,
  run: AgentRun,
  isGroupChannel: boolean,
  requestApproval: ToolContext["requestApproval"],
): Promise<unknown> {
  const defaultWs = await getOrCreateDefaultWorkspace(run.userId);
  const workspacePrefix = defaultWs.storagePrefix;
  const savedApprovalRows = await db
    .select({
      toolPattern: savedApprovals.toolPattern,
      commandPattern: savedApprovals.commandPattern,
      targetDevice: savedApprovals.targetDevice,
    })
    .from(savedApprovals)
    .where(eq(savedApprovals.userId, run.userId));

  const sandboxProvider = createSandboxProvider();
  const managedSandbox = createManagedSandbox({
    userId: run.userId,
    conversationId: approval.conversationId,
    warm:
      run.triggerSource === "web" ||
      run.triggerSource === "im" ||
      run.triggerSource === "approval_resume",
    workspaceId: defaultWs.id,
    workspacePrefix,
    storage: workspaceStorage,
    sandboxProvider,
    logPrefix: "[approval-resume-sandbox]",
  });

  const sharedCallbacks = createSharedToolCallbacks({
    userId: run.userId, conversationId: approval.conversationId, isGroupChannel,
  });
  const accessibleWorkspaces = await listAccessibleWorkspacesForUser(run.userId);
  const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
  const ctx: ToolContext = {
    runId: run.id,
    conversationId: approval.conversationId,
    userId: run.userId,
    permissionMode: run.permissionMode,
    unattended: isUnattendedTrigger(run.triggerSource),
    triggerSource: run.triggerSource,
    workspaceId: defaultWs.id,
    workspacePrefix,
    mountedWorkspaces: sandboxPlans,
    storage: workspaceStorage,
    sandboxProvider,
    getSandbox: managedSandbox.getSandbox,
    invalidateSandbox: managedSandbox.invalidateSandbox,
    onCloudFileWrite: managedSandbox.onCloudFileWrite,
    afterSandboxExec: managedSandbox.afterSandboxExec,
    emit: (payload) => eventBus.append(run.id, payload),
    requestApproval,
    resumingApproval: true,
    isGroupChannel,
    savedApprovals: mapSavedApprovalRows(savedApprovalRows),
    callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
    mcpSearchTools: async (query, targetDevice) => {
      const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
      const deviceTools = await listDeviceTools(
        query,
        targetDevice,
        allowedDeviceIds,
        run.userId,
      );
      return deviceTools.map((tool) => ({
        name: tool.qualifiedName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        deviceId: tool.deviceId,
        deviceName: tool.deviceName,
        ownerName: tool.ownerName,
      }));
    },
    resolveMcpTool: sharedCallbacks.resolveMcpTool,
    mcpCallTool: sharedCallbacks.mcpCallTool,
    sendExternalMessage: sharedCallbacks.sendExternalMessage,
  };

  const targetDevice = approval.targetDevice ?? null;
  const storedArgs = { ...approval.argumentsJson };
  if (approval.secretValuesEncrypted) {
    delete storedArgs.requiresSecret;
    delete storedArgs.secretFields;
  }
  const isFrozenBuiltin = isFrozenToolName(approval.toolName);
  const toolName = isFrozenBuiltin ? approval.toolName : "call_tool";
  const input = isFrozenBuiltin
    ? {
        ...storedArgs,
        ...(targetDevice ? { [OVO_TARGET_DEVICE_PARAM]: targetDevice } : {}),
      }
    : {
        tool_name: approval.toolName,
        arguments: storedArgs,
        ...(targetDevice ? { [OVO_TARGET_DEVICE_PARAM]: targetDevice } : {}),
      };

  try {
    return await executeFrozenTool(ctx, toolName, input, approval.toolCallId);
  } catch (error) {
    return {
      ok: false,
      error: {
        code:
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code)
            : "tool_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    await managedSandbox.cleanup();
  }
}

// A decision can arrive after the worker dies but before its lease expires.
// The minute sweep retries only abandoned waits, never running or finished tools.
export async function recoverWaitingApprovals(enqueue: (approvalId: string) => Promise<unknown>) {
  const now = new Date();
  const waiting = await db.select({ id: pendingApprovals.id }).from(pendingApprovals)
    .innerJoin(agentRuns, eq(agentRuns.id, pendingApprovals.runId))
    .where(and(
      eq(agentRuns.status, "waiting_approval"),
      or(isNull(agentRuns.leaseOwner), lt(agentRuns.leaseExpiresAt, now)),
      or(inArray(pendingApprovals.status, ["approved", "rejected", "expired"]),
        and(eq(pendingApprovals.status, "pending"), lt(pendingApprovals.expiresAt, now))),
    ));
  for (const { id } of waiting) await enqueue(id);
}

/**
 * Durable cross-restart approval resume. Idempotent: if a tool-result for the
 * approval's toolCallId already exists, or the approval was superseded by a
 * newer user message, the job becomes a no-op.
 */
export async function processApprovalResume(
  approvalId: string,
): Promise<ApprovalResumeOutcome> {
  const [approval] = await db
    .select()
    .from(pendingApprovals)
    .where(eq(pendingApprovals.id, approvalId))
    .limit(1);
  if (!approval) return "skipped";
  if (
    !verifyApprovalSignature(
      approvalSignaturePayload(approval),
      approval.hmacSignature,
    )
  ) {
    return "skipped";
  }

  // The canceller owns the synthetic result, even if it has not been appended yet.
  if (approval.status === "cancelled") return "cancelled";
  let status = approval.status;
  if (status === "pending") {
    if (approval.expiresAt.getTime() > Date.now()) return "skipped";
    status = "expired";
    const [expired] = await db
      .update(pendingApprovals)
      .set({
        status,
        decisionReason: approval.decisionReason ?? "approval_expired",
        secretValuesEncrypted: null,
        resolvedAt: new Date(),
      })
      .where(
        and(
          eq(pendingApprovals.id, approval.id),
          eq(pendingApprovals.status, "pending"),
        ),
      )
      .returning({ id: pendingApprovals.id });
    if (!expired) return "skipped";
  }

  if (
    status === "approved" &&
    approval.decidedByUserId !== approval.requiredApproverUserId
  ) {
    return "skipped";
  }

  const conversation = await findConversationById(approval.conversationId);
  if (!conversation) return "skipped";

  // Read cancellation state from the lease claim itself, never an earlier snapshot.
  const now = new Date();
  const resumeLeaseOwner = `approval_resume:${approval.id}:${crypto.randomUUID()}`;
  const leaseMs = 5 * 60_000;
  const [run] = await db
    .update(agentRuns)
    .set({
      leaseOwner: resumeLeaseOwner,
      leaseExpiresAt: new Date(now.getTime() + leaseMs),
      updatedAt: now,
    })
    .where(
      and(
        eq(agentRuns.id, approval.runId),
        eq(agentRuns.conversationId, approval.conversationId),
        eq(agentRuns.status, "waiting_approval"),
        eq(agentRuns.userId, approval.requiredApproverUserId),
        or(isNull(agentRuns.leaseOwner), lt(agentRuns.leaseExpiresAt, now)),
      ),
    )
    .returning();
  if (!run) return "skipped";

  const owned = and(eq(agentRuns.id, run.id), eq(agentRuns.leaseOwner, resumeLeaseOwner));
  const renew = setInterval(() => {
    void db.update(agentRuns)
      .set({ leaseExpiresAt: new Date(Date.now() + leaseMs) })
      .where(owned)
      .catch((err) => console.warn(`[approvals] failed to renew resume lease run=${run.id}`, err));
  }, leaseMs / 3);
  renew.unref();

  try {
    const messages = await listMessages(approval.conversationId);
    if (hasToolPart(messages, approval.toolCallId, "tool")) return "skipped";
    await eventBus.restoreRun(run.id);

    const newerMessage = isApprovalSupersededByNewerMessage(approval.createdAt, messages);
    const superseded = newerMessage || run.cancelRequested;
    let dispatched = false;
    let resultPart: Record<string, unknown>;
    if (superseded) {
      resultPart = buildSyntheticApprovalToolResult(
        approval,
        newerMessage
          ? "Approval resume cancelled because a newer message arrived; no action was taken."
          : "Approval resume cancelled. No action was taken.",
      );
    } else if (status === "approved") {
      let lostClaim = false;
      const result = await executeApprovedTool(approval, run, isGroupChannelConversation(conversation), async input => {
        const decision = verifiedApprovalDecision(approval, input);
        if (!decision.approved) return decision;
        // This is the dispatch boundary. Once running, even a crash before
        // result persistence must go through interruption recovery, never replay.
        const [started] = await db.update(agentRuns).set({ status: "running", updatedAt: new Date() })
          .where(and(owned, eq(agentRuns.status, "waiting_approval"), eq(agentRuns.cancelRequested, false),
            gt(agentRuns.leaseExpiresAt, new Date()),
            notExists(db.select({ id: history.id }).from(history).where(and(
              eq(history.conversationId, run.conversationId), eq(history.role, "user"),
              gt(history.createdAt, approval.createdAt),
            ))),
          )).returning({ id: agentRuns.id });
        if (!started) {
          lostClaim = true;
          return { approved: false, reason: "run_cancelled" };
        }
        dispatched = true;
        return decision;
      });
      if (lostClaim) return "cancelled";
      resultPart = {
        type: "tool-result",
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        output: toolResultOutput(result),
      };
    } else {
      const reason = approval.decisionReason ? ` (${approval.decisionReason})` : "";
      resultPart = buildSyntheticApprovalToolResult(
        approval,
        `Approval ${status}${reason}; no action was taken.`,
      );
    }

    const batch: AppendMessageInput[] = [];
    if (!hasToolPart(messages, approval.toolCallId, "assistant")) {
      batch.push({
        role: "assistant",
        userId: run.userId,
        partsJson: [{
          type: "tool-call",
          toolCallId: approval.toolCallId,
          toolName: approval.toolName,
          input: approval.argumentsJson ?? {},
        }],
      });
    }
    batch.push({ role: "tool", partsJson: [resultPart], userId: run.userId });

    const siblings = await db.select({ toolCallId: pendingApprovals.toolCallId }).from(pendingApprovals)
      .where(and(eq(pendingApprovals.runId, run.id), ne(pendingApprovals.id, approval.id),
        ne(pendingApprovals.status, "cancelled")));
    const waiting = siblings.some(other => !hasToolPart(messages, other.toolCallId, "tool"));
    // Never leave a rejection recorded against a still-waiting run after a crash.
    // A stale worker must also lose the right to append its tool result.
    const closed = await db.transaction(async (tx) => {
      const [claimed] = await tx.update(agentRuns).set({
        status: superseded ? "cancelled" : waiting ? "waiting_approval" : "completed",
        finishedAt: waiting && !superseded ? null : new Date(),
        updatedAt: new Date(),
      }).where(and(owned, eq(agentRuns.status, dispatched ? "running" : "waiting_approval"),
        eq(agentRuns.cancelRequested, run.cancelRequested))).returning({ id: agentRuns.id });
      if (claimed) await appendMessagesAtomic(approval.conversationId, batch, tx);
      return claimed;
    });
    if (!closed || superseded) return "cancelled";
    eventBus.append(run.id, {
      type: "approval_resolved", approvalId, status, decidedByUserId: approval.decidedByUserId,
    });
    const outcome = dispatched ? "executed" : "rejected";
    if (waiting) return outcome;
    eventBus.appendDone(run.id, "completed");

    const active = await findActiveRun(approval.conversationId);
    if (!active) {
      await startApprovalResumeRun({
        conversationId: approval.conversationId,
        userId: run.userId,
        model: (run.modelJson as ModelRef | null) ?? conversation.lastUsedModelJson,
        permissionMode: run.permissionMode ?? conversation.permissionMode,
      });
    }
    return outcome;
  } finally {
    clearInterval(renew);
    if (approval.secretValuesEncrypted) {
      await db.update(pendingApprovals).set({ secretValuesEncrypted: null })
        .where(and(eq(pendingApprovals.id, approval.id),
          exists(db.select({ id: agentRuns.id }).from(agentRuns).where(owned))))
        .catch(err => console.warn(`[approvals] failed to clear secrets id=${approval.id}`, err));
    }
    await db
      .update(agentRuns)
      .set({
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(owned)
      .catch((err) => console.warn(`[approvals] failed to release resume lease run=${run.id}`, err));
  }
}

/**
 * Queue the durable resume job. When pg-boss is unavailable (single-node/dev
 * fallback), process the approval directly in the background.
 */
export async function queueApprovalResume(
  approvalId: string,
  enqueue: (approvalId: string) => Promise<string | null>,
  fallback: (approvalId: string) => Promise<unknown>,
): Promise<"queued" | "fallback"> {
  const jobId = await enqueue(approvalId);
  if (jobId) return "queued";
  void fallback(approvalId).catch((error) => {
    console.error("[approvals] durable fallback resume failed", error);
  });
  return "fallback";
}
