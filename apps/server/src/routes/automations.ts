import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  DreamConfigSchema,
  ErrorCodes,
  HeartbeatConfigSchema,
  ModelRefSchema,
  PermissionModeSchema,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  agentRuns,
  automationJobs,
  conversations,
  inboundWebhooks,
  userPreferences,
} from "../db/schema.js";
import {
  decryptAtRest,
  encryptAtRest,
  generateToken,
  sha256Hex,
  verifyWebhookSignature,
} from "../lib/crypto.js";
import {
  enqueueWebhookRun,
  setPersonalSchedule,
} from "../scheduler/boss.js";
import {
  createCronJob,
  deleteCronJob,
  updateCronJob,
  type CronServiceFailure,
} from "../scheduler/cron-service.js";
import {
  buildWebhookUpdatePatch,
  decorateCronJobsForModel,
  webhookAutomationKey,
  webhookConversationTitle,
} from "../scheduler/automation-helpers.js";
import { ApiHttpError, parseJsonBody, requireUser, throwServiceError } from "./helpers.js";

function throwCronError(err: CronServiceFailure): never {
  if (err.code === "scheduler_unavailable") {
    throw new ApiHttpError(err.status, err.code, err.message);
  }
  throwServiceError(err);
}

export const automationRoutes = new Hono();

const cronCreateSchema = z.object({
  name: z.string().max(120).optional(),
  cronExpression: z.string().min(5).max(120),
  timezone: z.string().max(80).optional(),
  prompt: z.string().min(1),
  model: ModelRefSchema.nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
  cancelOnTaskId: z.string().max(120).nullable().optional(),
});

const cronPatchSchema = z
  .object({
    name: z.string().max(120).nullable().optional(),
    cronExpression: z.string().min(5).max(120).optional(),
    timezone: z.string().max(80).optional(),
    prompt: z.string().min(1).optional(),
    model: ModelRefSchema.nullable().optional(),
    permissionMode: PermissionModeSchema.optional(),
    enabled: z.boolean().optional(),
    cancelOnTaskId: z.string().max(120).nullable().optional(),
  })
  .passthrough();

const webhookCreateSchema = z.object({
  name: z.string().min(1).max(120),
  prompt: z.string().optional(),
  model: ModelRefSchema.nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
});

const webhookPatchSchema = z
  .object({
    name: z.string().min(1).max(120).optional(),
    prompt: z.string().optional(),
    model: ModelRefSchema.nullable().optional(),
    permissionMode: PermissionModeSchema.optional(),
    enabled: z.boolean().optional(),
  })
  .passthrough();

function sanitizeWebhook(row: typeof inboundWebhooks.$inferSelect) {
  return {
    id: row.id,
    name: row.name,
    tokenPrefix: row.tokenPrefix,
    prompt: row.prompt,
    model: row.modelJson,
    permissionMode: row.permissionMode,
    enabled: row.enabled,
    lastTriggeredAt: row.lastTriggeredAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

automationRoutes.get("/api/automations", async (c) => {
  const user = await requireUser(c);
  const [[prefs], crons, webhooks, runRows] = await Promise.all([
    db
      .select({ heartbeatJson: userPreferences.heartbeatJson, dreamJson: userPreferences.dreamJson })
      .from(userPreferences)
      .where(eq(userPreferences.userId, user.id))
      .limit(1),
    db
      .select()
      .from(automationJobs)
      .where(and(eq(automationJobs.userId, user.id), eq(automationJobs.kind, "cron")))
      .orderBy(desc(automationJobs.createdAt)),
    db
      .select()
      .from(inboundWebhooks)
      .where(eq(inboundWebhooks.userId, user.id))
      .orderBy(desc(inboundWebhooks.createdAt)),
    db
      .select({
        id: agentRuns.id, title: conversations.title, conversationId: agentRuns.conversationId,
        triggerSource: agentRuns.triggerSource, status: agentRuns.status,
        createdAt: agentRuns.createdAt, updatedAt: agentRuns.updatedAt,
      })
      .from(agentRuns)
      .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
      .where(
        and(
          eq(conversations.ownerUserId, user.id),
          eq(agentRuns.userId, user.id),
          eq(conversations.kind, "automation"),
        ),
      )
      .orderBy(desc(agentRuns.createdAt))
      .limit(50),
  ]);
  const decorated = decorateCronJobsForModel(crons, new Date());
  return c.json({
    now: decorated.now,
    heartbeat: prefs?.heartbeatJson ?? null,
    dream: prefs?.dreamJson ?? null,
    crons: decorated.crons,
    webhooks: webhooks.map(sanitizeWebhook),
    runs: runRows,
  });
});

automationRoutes.put("/api/automations/heartbeat", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, HeartbeatConfigSchema);
  await setPersonalSchedule(user.id, body);
  return c.json({ ok: true, heartbeat: body });
});

automationRoutes.put("/api/automations/dream", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, DreamConfigSchema);
  await setPersonalSchedule(user.id, body);
  return c.json({ ok: true, dream: body });
});

automationRoutes.post("/api/automations/crons", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, cronCreateSchema);
  const res = await createCronJob({
    userId: user.id,
    name: body.name ?? null,
    cronExpression: body.cronExpression,
    timezone: body.timezone,
    prompt: body.prompt,
    model: body.model ?? null,
    permissionMode: body.permissionMode ?? "plan",
    cancelOnTaskId: body.cancelOnTaskId,
    allowUnrestricted: true,
  });
  if (!res.ok) throwCronError(res);
  return c.json(res.cron, 201);
});

automationRoutes.patch("/api/automations/crons/:id", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, cronPatchSchema);
  const res = await updateCronJob({
    userId: user.id,
    jobId: c.req.param("id"),
    rawPatch: body as Record<string, unknown>,
    allowUnrestricted: true,
  });
  if (!res.ok) throwCronError(res);
  return c.json(res.cron);
});

automationRoutes.delete("/api/automations/crons/:id", async (c) => {
  const user = await requireUser(c);
  const res = await deleteCronJob(user.id, c.req.param("id"));
  if (!res.ok) throwCronError(res);
  return c.json({ ok: true });
});

automationRoutes.post("/api/automations/webhooks", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, webhookCreateSchema);
  const token = `ovo_wh_${generateToken(24)}`;
  const signingSecret = generateToken(32);
  const [created] = await db
    .insert(inboundWebhooks)
    .values({
      userId: user.id,
      name: body.name,
      tokenHash: sha256Hex(token),
      tokenPrefix: token.slice(0, 16),
      encryptedSigningSecret: encryptAtRest(signingSecret),
      prompt: body.prompt ?? "",
      modelJson: body.model ?? null,
      permissionMode: body.permissionMode ?? "plan",
    })
    .returning();
  return c.json(
    {
      webhook: sanitizeWebhook(created!),
      token,
      signingSecret,
    },
    201,
  );
});

automationRoutes.patch("/api/automations/webhooks/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const body = await parseJsonBody(c, webhookPatchSchema);
  const [row] = await db
    .select()
    .from(inboundWebhooks)
    .where(and(eq(inboundWebhooks.id, id), eq(inboundWebhooks.userId, user.id)))
    .limit(1);
  if (!row) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Webhook not found");
  }
  const now = new Date();
  const patch = buildWebhookUpdatePatch(row, body as Record<string, unknown>, now);
  if (!patch.ok) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, patch.message);
  }
  const updated = await db.transaction(async (tx) => {
    const [next] = await tx
      .update(inboundWebhooks)
      .set(patch.updates)
      .where(and(eq(inboundWebhooks.id, id), eq(inboundWebhooks.userId, user.id)))
      .returning();
    if (next && patch.changedFields.includes("name")) {
      await tx
        .update(conversations)
        .set({ title: webhookConversationTitle(next.name), updatedAt: now })
        .where(
          and(
            eq(conversations.ownerUserId, user.id),
            eq(conversations.kind, "automation"),
            eq(conversations.automationKey, webhookAutomationKey(id)),
          ),
        );
    }
    return next;
  });
  if (!updated) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Webhook not found");
  }
  return c.json(sanitizeWebhook(updated));
});

automationRoutes.delete("/api/automations/webhooks/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const [row] = await db
    .select()
    .from(inboundWebhooks)
    .where(and(eq(inboundWebhooks.id, id), eq(inboundWebhooks.userId, user.id)))
    .limit(1);
  if (!row) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Webhook not found");
  }
  await db
    .delete(inboundWebhooks)
    .where(and(eq(inboundWebhooks.id, id), eq(inboundWebhooks.userId, user.id)));
  return c.json({ ok: true });
});

// Public inbound webhook trigger endpoint (authenticated by per-webhook token).
automationRoutes.post("/api/webhooks/:id", async (c) => {
  const id = c.req.param("id");
  const token =
    c.req.header("x-ovo-webhook-token") ??
    c.req.header("x-webhook-token") ??
    (c.req.header("authorization")?.toLowerCase().startsWith("bearer ")
      ? c.req.header("authorization")!.slice(7).trim()
      : undefined);
  if (!token) {
    throw new ApiHttpError(401, ErrorCodes.UNAUTHORIZED, "Missing webhook token");
  }
  const [hook] = await db
    .select()
    .from(inboundWebhooks)
    .where(
      and(
        eq(inboundWebhooks.id, id),
        eq(inboundWebhooks.tokenHash, sha256Hex(token)),
        eq(inboundWebhooks.enabled, true),
      ),
    )
    .limit(1);
  if (!hook) {
    throw new ApiHttpError(401, ErrorCodes.UNAUTHORIZED, "Invalid webhook token");
  }
  const MAX_WEBHOOK_BYTES = 1024 * 1024;
  const declared = Number(c.req.header("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_WEBHOOK_BYTES) {
    return c.json(
      { error: { code: "payload_too_large", message: "Webhook payload exceeds 1 MiB limit" } },
      413,
    );
  }
  const reader = c.req.raw.body?.getReader();
  let rawBody = "";
  if (reader) {
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_WEBHOOK_BYTES) {
        await reader.cancel().catch(() => undefined);
        return c.json(
          { error: { code: "payload_too_large", message: "Webhook payload exceeds 1 MiB limit" } },
          413,
        );
      }
      chunks.push(Buffer.from(value));
    }
    rawBody = Buffer.concat(chunks).toString("utf8");
  } else {
    rawBody = await c.req.text().catch(() => "");
    if (Buffer.byteLength(rawBody, "utf8") > MAX_WEBHOOK_BYTES) {
      return c.json(
        { error: { code: "payload_too_large", message: "Webhook payload exceeds 1 MiB limit" } },
        413,
      );
    }
  }
  if (hook.encryptedSigningSecret) {
    const signature =
      c.req.header("x-ovo-webhook-signature") ??
      c.req.header("x-webhook-signature");
    if (!signature) {
      return c.json(
        { error: { code: ErrorCodes.UNAUTHORIZED, message: "Missing webhook signature" } },
        401,
      );
    }
    const signingSecret = decryptAtRest(hook.encryptedSigningSecret);
    if (!verifyWebhookSignature(rawBody, signature, signingSecret)) {
      return c.json(
        { error: { code: ErrorCodes.UNAUTHORIZED, message: "Invalid webhook signature" } },
        401,
      );
    }
  }
  let payload: unknown = {};
  if (rawBody) {
    try {
      payload = JSON.parse(rawBody);
    } catch {
      payload = { raw: rawBody };
    }
  }
  let jobId: string | null;
  try {
    jobId = await enqueueWebhookRun(id, payload);
  } catch (error) {
    console.error(`[webhooks] failed to enqueue webhook run id=${id}`, error);
    throw new ApiHttpError(
      503,
      ErrorCodes.SCHEDULER_UNAVAILABLE,
      "Webhook scheduler is unavailable. Try again later.",
    );
  }
  if (!jobId) {
    throw new ApiHttpError(
      503,
      ErrorCodes.SCHEDULER_UNAVAILABLE,
      "Webhook scheduler is unavailable. Try again later.",
    );
  }
  return c.json({ ok: true, jobId });
});
