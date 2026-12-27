import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { agentRuns, pendingApprovals, savedApprovals } from "../db/schema.js";
import {
  approvalManager,
  approvalSignaturePayload,
  type ApprovalDecision,
} from "../agent/approvals.js";
import {
  REPLICA_ID,
  approvalRpcChannel,
  isRedisEnabled,
  sendRpcToReplica,
} from "../infra/redis.js";
import { enqueueApprovalResume } from "../scheduler/boss.js";
import { eventBus } from "../agent/event-bus.js";
import { encryptAtRest, verifyApprovalSignature } from "../lib/crypto.js";
import { handleRouteError, parseJsonBody, requireUser, sanitizeApproval } from "./helpers.js";

export const approvalRoutes = new Hono();
export { approvalSignaturePayload } from "../agent/approvals.js";

const decisionSchema = z.object({
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().max(1000).optional(),
  secretValues: z.record(z.string(), z.string()).optional(),
  alwaysAllow: z.boolean().optional(),
});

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
    return c.json({ approvals: rows.map(sanitizeApproval) });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

approvalRoutes.get("/api/approvals/saved", async (c) => {
  try {
    const user = await requireUser(c);
    const rows = await db
      .select()
      .from(savedApprovals)
      .where(eq(savedApprovals.userId, user.id))
      .orderBy(desc(savedApprovals.createdAt));
    return c.json({ savedApprovals: rows });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

approvalRoutes.delete("/api/approvals/saved/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [row] = await db
      .select({ id: savedApprovals.id })
      .from(savedApprovals)
      .where(and(eq(savedApprovals.id, id), eq(savedApprovals.userId, user.id)))
      .limit(1);
    if (!row) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Saved approval not found" } }, 404);
    }
    await db
      .delete(savedApprovals)
      .where(and(eq(savedApprovals.id, id), eq(savedApprovals.userId, user.id)));
    return c.json({ ok: true });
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
    const argsObj =
      approval.argumentsJson && typeof approval.argumentsJson === "object"
        ? (approval.argumentsJson as Record<string, unknown>)
        : {};
    const requiresSecret = argsObj.requiresSecret === true;
    const requiredSecretFields = requiresSecret
      ? Array.isArray(argsObj.secretFields) && argsObj.secretFields.length > 0
        ? argsObj.secretFields.map(String).filter(Boolean)
        : ["apiKey"]
      : [];
    const now = new Date();
    const expired = approval.expiresAt.getTime() <= now.getTime();
    if (!expired && body.decision === "approved" && requiredSecretFields.length > 0) {
      const provided = body.secretValues ?? {};
      const missing = requiredSecretFields.filter((field) => !provided[field]?.trim());
      if (missing.length > 0) {
        return c.json(
          {
            error: {
              code: ErrorCodes.VALIDATION_ERROR,
              message: `Missing required secret field(s): ${missing.join(", ")}`,
            },
          },
          400,
        );
      }
    }
    if (!expired && body.decision === "approved" && !requiresSecret && body.secretValues && Object.keys(body.secretValues).length > 0) {
      return c.json(
        {
          error: {
            code: ErrorCodes.VALIDATION_ERROR,
            message: "Secret values are not accepted for non-secret approvals",
          },
        },
        400,
      );
    }
    const status = expired
      ? ("expired" as const)
      : body.decision === "approved"
        ? ("approved" as const)
        : ("rejected" as const);
    const cleanedSecrets =
      status === "approved" && requiresSecret && body.secretValues
        ? Object.fromEntries(
            Object.entries(body.secretValues)
              .filter(([, value]) => typeof value === "string" && value.trim().length > 0)
              .map(([key, value]) => [key, value.trim()]),
          )
        : undefined;
    const [claimed] = await db
      .update(pendingApprovals)
      .set({
        status,
        decidedByUserId: user.id,
        decisionReason: body.reason ?? null,
        secretValuesEncrypted:
          cleanedSecrets && Object.keys(cleanedSecrets).length > 0
            ? encryptAtRest(JSON.stringify(cleanedSecrets))
            : null,
        resolvedAt: now,
      })
      .where(
        and(
          eq(pendingApprovals.id, id),
          eq(pendingApprovals.status, "pending"),
        ),
      )
      .returning({ id: pendingApprovals.id });
    if (!claimed) {
      return c.json(
        { error: { code: ErrorCodes.CONFLICT, message: "Approval already decided" } },
        409,
      );
    }
    if (status === "approved" && body.alwaysAllow && !requiresSecret) {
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
    const decision: ApprovalDecision = {
      approved: status === "approved",
      reason: expired ? "approval_expired" : body.reason,
      ...(status === "approved" && cleanedSecrets && Object.keys(cleanedSecrets).length > 0
        ? { secretValues: cleanedSecrets }
        : {}),
    };
    const resolvedInMemory = approvalManager.resolve(id, decision);
    let resolved = resolvedInMemory;
    if (!resolved && isRedisEnabled()) {
      const [run] = await db
        .select({ leaseOwner: agentRuns.leaseOwner })
        .from(agentRuns)
        .where(eq(agentRuns.id, approval.runId))
        .limit(1);
      if (run?.leaseOwner && run.leaseOwner !== REPLICA_ID) {
        try {
          const rpcRes = await sendRpcToReplica<
            { approvalId: string; decision: ApprovalDecision },
            { resolved: boolean }
          >(
            run.leaseOwner,
            approvalRpcChannel(run.leaseOwner),
            { approvalId: id, decision },
            3_000,
          );
          resolved = Boolean(rpcRes?.resolved);
        } catch (error) {
          console.warn(
            "[approvals] remote RPC resolve failed; falling back to durable resume:",
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    }
    // Only emit directly on the owning replica (or single-node mode) so a non-owning
    // replica never injects a colliding seq: 1 or poisons getSinceAsync(runId).
    if (resolvedInMemory || !isRedisEnabled()) {
      eventBus.append(approval.runId, {
        type: "approval_resolved",
        approvalId: id,
        status,
        decidedByUserId: user.id,
      });
    }
    if (!resolved) {
      try {
        await enqueueApprovalResume(id);
      } catch (error) {
        console.error("[approvals] failed to enqueue durable resume", error);
      }
    }
    return c.json({ ok: true, status });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
