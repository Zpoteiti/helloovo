import { and, eq } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import {
  channelConversationBindings,
  channelIdentities,
  pendingApprovals,
  type PendingApproval,
} from "../db/schema.js";
import {
  approvalSignaturePayload,
  approvalManager,
} from "../agent/approvals.js";
import { eventBus } from "../agent/event-bus.js";
import { verifyApprovalSignature } from "../lib/crypto.js";
import { enqueueApprovalResume } from "../scheduler/boss.js";
import type { ApprovalCardInput, ChannelKind } from "./types.js";

export type ApprovalDecision = "approved" | "rejected";

export interface ApprovalActionEvaluation {
  allowed: boolean;
  outcome:
    | "approved"
    | "rejected"
    | "expired"
    | "forbidden"
    | "ignored"
    | "already_resolved";
}

const APPROVE_WORDS = new Set(["approve", "approved", "yes", "y", "通过", "同意"]);
const DENY_WORDS = new Set(["reject", "rejected", "deny", "denied", "no", "n", "拒绝", "不"]);

export function parseApprovalDecisionText(
  text: string | null | undefined,
): ApprovalDecision | null {
  const normalized = (text ?? "").trim().toLowerCase();
  if (!normalized) return null;
  if (APPROVE_WORDS.has(normalized)) return "approved";
  if (DENY_WORDS.has(normalized)) return "rejected";
  return null;
}

export function parseApprovalCallbackData(
  data: string | null | undefined,
): { approvalId: string; decision: ApprovalDecision } | null {
  if (!data) return null;
  const match = data
    .trim()
    .match(/^ovo:approval:([^:]+):(approved|rejected|approve|reject)$/i);
  if (!match) return null;
  const approvalId = match[1]!;
  const raw = match[2]!.toLowerCase();
  const decision: ApprovalDecision =
    raw === "approved" || raw === "approve" ? "approved" : "rejected";
  return { approvalId, decision };
}

export function buildApprovalCardText(input: ApprovalCardInput): string {
  const { approval } = input;
  const rawArgs =
    approval.argumentsJson && typeof approval.argumentsJson === "object"
      ? (approval.argumentsJson as Record<string, unknown>)
      : {};
  const requiresSecret = rawArgs.requiresSecret === true;
  const cleanArgs: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(rawArgs)) {
    if (key === "requiresSecret" || key === "secretFields" || key === "requiresApiKey") continue;
    cleanArgs[key] = value;
  }
  const args = JSON.stringify(cleanArgs, null, 2);
  const clipped = args.length > 1200 ? `${args.slice(0, 1200)}\n...` : args;
  const lines = [
    "🔐 Approval required",
    `Tool: ${approval.toolName}`,
  ];
  if (approval.targetDevice) {
    lines.push(`Device: ${approval.targetDevice}`);
  }
  lines.push(`Arguments:\n${clipped}`);
  lines.push(
    `Expires: ${approval.expiresAt.toISOString()}`,
  );
  if (requiresSecret) {
    lines.push(
      "This action requires a secret/API key. For security, please open helloovo Web or Desktop to enter it securely (do NOT paste secrets in chat). You can still reply 'reject' here to cancel.",
    );
    return lines.join("\n");
  }
  const supportsButtons =
    input.channelType === "telegram" ||
    input.channelType === "discord" ||
    input.channelType === "slack";
  if (supportsButtons) {
    lines.push("Use the buttons below to approve or reject. Only the designated approver can decide.");
  } else {
    lines.push("Reply 'approve' or 'reject' to decide. Only the designated approver can decide.");
  }
  return lines.join("\n");
}

export function buildApprovalMarkupForChannel(
  kind: ChannelKind | undefined,
  approvalId: string,
): { replyMarkup?: Record<string, unknown>; components?: unknown[] } {
  if (kind === "telegram") {
    return {
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "✅ Approve",
              callback_data: `ovo:approval:${approvalId}:approved`,
            },
            {
              text: "❌ Reject",
              callback_data: `ovo:approval:${approvalId}:rejected`,
            },
          ],
        ],
      },
    };
  }
  if (kind === "discord") {
    return {
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: "✅ Approve",
              custom_id: `ovo:approval:${approvalId}:approved`,
            },
            {
              type: 2,
              style: 4,
              label: "❌ Reject",
              custom_id: `ovo:approval:${approvalId}:rejected`,
            },
          ],
        },
      ],
    };
  }
  if (kind === "slack") {
    return {
      replyMarkup: {
        blocks: [
          {
            type: "actions",
            block_id: `ovo_approval_${approvalId}`,
            elements: [
              {
                type: "button",
                text: { type: "plain_text", text: "✅ Approve" },
                style: "primary",
                action_id: "ovo_approval_approved",
                value: approvalId,
              },
              {
                type: "button",
                text: { type: "plain_text", text: "❌ Reject" },
                style: "danger",
                action_id: "ovo_approval_rejected",
                value: approvalId,
              },
            ],
          },
        ],
      },
    };
  }
  return {};
}

export function isAuthorizedApprover(
  linkedUserId: string | null | undefined,
  requiredApproverUserId: string | null | undefined,
): boolean {
  if (!linkedUserId || !requiredApproverUserId) return false;
  return linkedUserId === requiredApproverUserId;
}

export function evaluateApprovalAction(input: {
  approval: {
    status: PendingApproval["status"] | string;
    requiredApproverUserId: string;
    expiresAt: Date | string;
  };
  linkedUserId: string | null | undefined;
  decision: ApprovalDecision;
  nowMs?: number;
}): ApprovalActionEvaluation {
  if (!isAuthorizedApprover(input.linkedUserId, input.approval.requiredApproverUserId)) {
    return { allowed: false, outcome: "forbidden" };
  }
  if (input.approval.status !== "pending") {
    return { allowed: false, outcome: "already_resolved" };
  }
  const expiresMs =
    input.approval.expiresAt instanceof Date
      ? input.approval.expiresAt.getTime()
      : new Date(input.approval.expiresAt).getTime();
  const now = input.nowMs ?? Date.now();
  if (!Number.isFinite(expiresMs) || expiresMs <= now) {
    return { allowed: false, outcome: "expired" };
  }
  return { allowed: true, outcome: input.decision };
}

export function approvalDecisionConfirmation(
  outcome: ApprovalActionEvaluation["outcome"],
): string | null {
  if (outcome === "approved") return "✅ Approved.";
  if (outcome === "rejected") return "❌ Rejected.";
  if (outcome === "expired") return "⌛ This approval request has expired.";
  return null;
}

export interface ResolveApprovalFromChannelInput {
  connectionId: string;
  platformConversationId?: string;
  platformUserId: string;
  approvalId?: string;
  decision: ApprovalDecision;
  database?: Database;
  nowMs?: number;
}

export interface ResolveApprovalFromChannelResult {
  allowed: boolean;
  outcome: ApprovalActionEvaluation["outcome"];
  approvalId?: string;
  conversationId?: string;
  linkedUserId?: string | null;
}

async function findLinkedUserId(
  database: Database,
  connectionId: string,
  platformUserId: string,
): Promise<string | null> {
  const [identity] = await database
    .select({ userId: channelIdentities.userId })
    .from(channelIdentities)
    .where(
      and(
        eq(channelIdentities.channelConnectionId, connectionId),
        eq(channelIdentities.platformUserId, platformUserId),
      ),
    )
    .limit(1);
  return identity?.userId ?? null;
}

/**
 * Resolve a pending approval from an IM callback or text reply. Enforces the
 * anti-hijack invariant: the clicking/replying platform identity must be linked
 * to pendingApproval.requiredApproverUserId. Anyone else is ignored.
 */
export async function resolveApprovalFromChannel(
  input: ResolveApprovalFromChannelInput,
): Promise<ResolveApprovalFromChannelResult> {
  const database = input.database ?? db;
  const linkedUserId = await findLinkedUserId(
    database,
    input.connectionId,
    input.platformUserId,
  );
  if (!linkedUserId) {
    return { allowed: false, outcome: "forbidden", linkedUserId: null };
  }

  let bindingConversationId: string | null = null;
  if (input.platformConversationId) {
    const [binding] = await database
      .select({ conversationId: channelConversationBindings.conversationId })
      .from(channelConversationBindings)
      .where(
        and(
          eq(channelConversationBindings.channelConnectionId, input.connectionId),
          eq(
            channelConversationBindings.platformConversationId,
            input.platformConversationId,
          ),
        ),
      )
      .limit(1);
    bindingConversationId = binding?.conversationId ?? null;
  }

  let approval: PendingApproval | null = null;
  if (input.approvalId) {
    const [row] = await database
      .select()
      .from(pendingApprovals)
      .where(eq(pendingApprovals.id, input.approvalId))
      .limit(1);
    approval = row ?? null;
  } else if (bindingConversationId) {
    const [row] = await database
      .select()
      .from(pendingApprovals)
      .where(
        and(
          eq(pendingApprovals.conversationId, bindingConversationId),
          eq(pendingApprovals.status, "pending"),
        ),
      )
      .limit(1);
    approval = row ?? null;
  }
  if (!approval) {
    return { allowed: false, outcome: "ignored", linkedUserId };
  }
  if (input.platformConversationId) {
    if (!bindingConversationId || approval.conversationId !== bindingConversationId) {
      return {
        allowed: false,
        outcome: "forbidden",
        approvalId: approval.id,
        conversationId: approval.conversationId,
        linkedUserId,
      };
    }
  } else {
    const [binding] = await database
      .select({ conversationId: channelConversationBindings.conversationId })
      .from(channelConversationBindings)
      .where(
        and(
          eq(channelConversationBindings.conversationId, approval.conversationId),
          eq(channelConversationBindings.channelConnectionId, input.connectionId),
        ),
      )
      .limit(1);
    if (!binding) {
      return {
        allowed: false,
        outcome: "forbidden",
        approvalId: approval.id,
        conversationId: approval.conversationId,
        linkedUserId,
      };
    }
  }

  const evaluation = evaluateApprovalAction({
    approval,
    linkedUserId,
    decision: input.decision,
    nowMs: input.nowMs,
  });
  if (!evaluation.allowed) {
    return {
      allowed: false,
      outcome: evaluation.outcome,
      approvalId: approval.id,
      conversationId: approval.conversationId,
      linkedUserId,
    };
  }

  const signaturePayload = approvalSignaturePayload(approval);
  if (!verifyApprovalSignature(signaturePayload, approval.hmacSignature)) {
    return {
      allowed: false,
      outcome: "forbidden",
      approvalId: approval.id,
      conversationId: approval.conversationId,
      linkedUserId,
    };
  }

  const finalStatus: ApprovalDecision =
    evaluation.outcome === "approved" ? "approved" : "rejected";
  const now = new Date(input.nowMs ?? Date.now());
  const [claimed] = await database
    .update(pendingApprovals)
    .set({
      status: finalStatus,
      decidedByUserId: linkedUserId,
      decisionReason: "im_channel",
      resolvedAt: now,
    })
    .where(
      and(
        eq(pendingApprovals.id, approval.id),
        eq(pendingApprovals.status, "pending"),
      ),
    )
    .returning({ id: pendingApprovals.id });
  if (!claimed) {
    return {
      allowed: false,
      outcome: "already_resolved",
      approvalId: approval.id,
      conversationId: approval.conversationId,
      linkedUserId,
    };
  }

  const resolvedInMemory = approvalManager.resolve(approval.id, {
    approved: finalStatus === "approved",
    reason: "im_channel",
  });
  eventBus.append(approval.runId, {
    type: "approval_resolved",
    approvalId: approval.id,
    status: finalStatus,
    decidedByUserId: linkedUserId,
  });
  if (!resolvedInMemory) {
    try {
      await enqueueApprovalResume(approval.id);
    } catch (error) {
      console.error("[channels] failed to enqueue durable approval resume", error);
    }
  }
  return {
    allowed: true,
    outcome: finalStatus,
    approvalId: approval.id,
    conversationId: approval.conversationId,
    linkedUserId,
  };
}

export class ApprovalChannelAdapter {
  parseDecisionText = parseApprovalDecisionText;
  parseCallbackData = parseApprovalCallbackData;
  evaluate = evaluateApprovalAction;
  isAuthorized = isAuthorizedApprover;
  buildCardText = buildApprovalCardText;
  buildMarkup = buildApprovalMarkupForChannel;
  confirmation = approvalDecisionConfirmation;
  resolveFromChannel = resolveApprovalFromChannel;

  async dispatch(approval: PendingApproval) {
    const { channelManager } = await import("./manager.js");
    return channelManager.notifyApproval(approval);
  }
}

export const approvalChannelAdapter = new ApprovalChannelAdapter();
