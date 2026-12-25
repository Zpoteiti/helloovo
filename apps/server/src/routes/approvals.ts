import { Hono } from "hono";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { pendingApprovals, savedApprovals } from "../db/schema.js";
import { approvalManager } from "../agent/approvals.js";
import { eventBus } from "../agent/event-bus.js";
import { encryptAtRest, verifyApprovalSignature } from "../lib/crypto.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const approvalRoutes = new Hono();

const decisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().max(1000).optional(),
  secretValues: z.record(z.string(), z.string()).optional(),
  alwaysAllow: z.boolean().optional(),
});

export function approvalSignaturePayload(approval: {
  runId: string;
  toolCallId: string;
  requiredApproverUserId: string;
  expiresAt: Date;
}): string {
  return `${approval.runId}:${approval.toolCallId}:${approval.requiredApproverUserId}:${approval.expiresAt.toISOString()}`;
}

approvalRoutes.get("/api/approvals", async (c) => {
  try {
    const user = await requireUser(c);
    const rows = await db
      .select()
      .from(pendingApprovals)
      .where(
        and(
          eq(pendingApprovals.requiredApproverUserId, user.id),
          eq(pendingApprovals.status, "pending"),
        ),
      );
    return c.json({ approvals: rows });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

approvalRoutes.post("/api/approvals/:id/decision", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const body = await parseJsonBody(c, decisionSchema);
    const [approval] = await db
      .select()
      .from(pendingApprovals)
      .where(eq(pendingApprovals.id, id))
      .limit(1);
    if (!approval) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Approval not found" } }, 404);
    }
    if (approval.requiredApproverUserId !== user.id) {
      return c.json(
        {
          error: {
            code: ErrorCodes.APPROVAL_FORBIDDEN,
            message: "Only the designated approver may decide this request",
          },
        },
        403,
      );
    }
    const signaturePayload = approvalSignaturePayload(approval);
    if (!verifyApprovalSignature(signaturePayload, approval.hmacSignature)) {
      return c.json(
        {
          error: {
            code: ErrorCodes.APPROVAL_FORBIDDEN,
            message: "Approval HMAC signature verification failed",
          },
        },
        403,
      );
    }
    if (approval.status !== "pending") {
      return c.json(
        { error: { code: ErrorCodes.CONFLICT, message: `Approval already ${approval.status}` } },
        409,
      );
    }
    const now = new Date();
    const expired = approval.expiresAt.getTime() <= now.getTime();
    const status = expired
      ? ("expired" as const)
      : body.decision === "approved"
        ? ("approved" as const)
        : ("rejected" as const);
    await db
      .update(pendingApprovals)
      .set({
        status,
        decidedByUserId: user.id,
        decisionReason: body.reason ?? null,
        secretValuesEncrypted: body.secretValues
          ? encryptAtRest(JSON.stringify(body.secretValues))
          : null,
        resolvedAt: now,
      })
      .where(eq(pendingApprovals.id, id));
    if (status === "approved" && body.alwaysAllow) {
      const rawCommand =
        approval.toolName === "exec" &&
        approval.argumentsJson &&
        typeof approval.argumentsJson.command === "string"
          ? approval.argumentsJson.command.trim()
          : null;
      await db.insert(savedApprovals).values({
        userId: user.id,
        toolPattern: approval.toolName,
        commandPattern: rawCommand || null,
        targetDevice: approval.targetDevice ?? null,
      });
    }
    approvalManager.resolve(id, {
      approved: status === "approved",
      reason: expired ? "approval_expired" : body.reason,
    });
    eventBus.append(approval.runId, {
      type: "approval_resolved",
      approvalId: id,
      status,
      decidedByUserId: user.id,
    });
    return c.json({ ok: true, status });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
