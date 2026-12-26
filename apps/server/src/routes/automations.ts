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
  syncCronSchedule,
  syncDreamSchedule,
  syncHeartbeatSchedule,
  unscheduleCron,
} from "../scheduler/boss.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const automationRoutes = new Hono();

const cronCreateSchema = z.object({
  name: z.string().max(120).optional(),
  cronExpression: z.string().min(5).max(120),
  timezone: z.string().max(80).optional(),
  prompt: z.string().min(1),
  model: ModelRefSchema.nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
});

const webhookCreateSchema = z.object({
  name: z.string().min(1).max(120),
  prompt: z.string().optional(),
  model: ModelRefSchema.nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
});

const webhookPatchSchema = z.object({
  name: z.string().min(1).max(120).optional(),
  prompt: z.string().optional(),
  model: ModelRefSchema.nullable().optional(),
  permissionMode: PermissionModeSchema.optional(),
  enabled: z.boolean().optional(),
});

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
  try {
    const user = await requireUser(c);
    const [prefs] = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, user.id))
      .limit(1);
    const crons = await db
      .select()
      .from(automationJobs)
      .where(and(eq(automationJobs.userId, user.id), eq(automationJobs.kind, "cron")))
      .orderBy(desc(automationJobs.createdAt));
    const webhooks = await db
      .select()
      .from(inboundWebhooks)
      .where(eq(inboundWebhooks.userId, user.id))
      .orderBy(desc(inboundWebhooks.createdAt));
    const runRows = await db
      .select({ run: agentRuns })
      .from(agentRuns)
      .innerJoin(conversations, eq(conversations.id, agentRuns.conversationId))
      .where(
        and(
          eq(conversations.ownerUserId, user.id),
          eq(conversations.kind, "automation"),
        ),
      )
      .orderBy(desc(agentRuns.createdAt))
      .limit(50);
    return c.json({
      heartbeat: prefs?.heartbeatJson ?? null,
      dream: prefs?.dreamJson ?? null,
      crons,
      webhooks: webhooks.map(sanitizeWebhook),
      runs: runRows.map((row) => row.run),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.put("/api/automations/heartbeat", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, HeartbeatConfigSchema);
    await db
      .insert(userPreferences)
      .values({ userId: user.id, heartbeatJson: body })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { heartbeatJson: body, updatedAt: new Date() },
      });
    await syncHeartbeatSchedule(user.id, body.interval);
    return c.json({ ok: true, heartbeat: body });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.put("/api/automations/dream", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, DreamConfigSchema);
    await db
      .insert(userPreferences)
      .values({ userId: user.id, dreamJson: body })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { dreamJson: body, updatedAt: new Date() },
      });
    const [prefs] = await db
      .select({ timezone: userPreferences.timezone })
      .from(userPreferences)
      .where(eq(userPreferences.userId, user.id))
      .limit(1);
    await syncDreamSchedule(user.id, { ...body, timezone: prefs?.timezone ?? "UTC" });
    return c.json({ ok: true, dream: body });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.post("/api/automations/crons", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, cronCreateSchema);
    const [created] = await db
      .insert(automationJobs)
      .values({
        userId: user.id,
        kind: "cron",
        name: body.name ?? null,
        cronExpression: body.cronExpression,
        timezone: body.timezone ?? "UTC",
        prompt: body.prompt,
        modelJson: body.model ?? null,
        permissionMode: body.permissionMode ?? "read_only",
      })
      .returning();
    if (created) {
      await syncCronSchedule({
        jobId: created.id,
        cronExpression: created.cronExpression ?? body.cronExpression,
        timezone: created.timezone,
      });
    }
    return c.json(created, 201);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.delete("/api/automations/crons/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [row] = await db
      .select()
      .from(automationJobs)
      .where(
        and(
          eq(automationJobs.id, id),
          eq(automationJobs.userId, user.id),
          eq(automationJobs.kind, "cron"),
        ),
      )
      .limit(1);
    if (!row) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Cron job not found" } }, 404);
    }
    await db.delete(automationJobs).where(eq(automationJobs.id, id));
    await unscheduleCron(id);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.post("/api/automations/webhooks", async (c) => {
  try {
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
        permissionMode: body.permissionMode ?? "read_only",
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
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.patch("/api/automations/webhooks/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const body = await parseJsonBody(c, webhookPatchSchema);
    const [row] = await db
      .select()
      .from(inboundWebhooks)
      .where(and(eq(inboundWebhooks.id, id), eq(inboundWebhooks.userId, user.id)))
      .limit(1);
    if (!row) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Webhook not found" } }, 404);
    }
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.name !== undefined) updates.name = body.name;
    if (body.prompt !== undefined) updates.prompt = body.prompt;
    if (body.model !== undefined) updates.modelJson = body.model;
    if (body.permissionMode !== undefined) updates.permissionMode = body.permissionMode;
    if (body.enabled !== undefined) updates.enabled = body.enabled;
    const [updated] = await db
      .update(inboundWebhooks)
      .set(updates)
      .where(eq(inboundWebhooks.id, id))
      .returning();
    return c.json(sanitizeWebhook(updated!));
  } catch (error) {
    return handleRouteError(c, error);
  }
});

automationRoutes.delete("/api/automations/webhooks/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const [row] = await db
      .select()
      .from(inboundWebhooks)
      .where(and(eq(inboundWebhooks.id, id), eq(inboundWebhooks.userId, user.id)))
      .limit(1);
    if (!row) {
      return c.json({ error: { code: ErrorCodes.NOT_FOUND, message: "Webhook not found" } }, 404);
    }
    await db.delete(inboundWebhooks).where(eq(inboundWebhooks.id, id));
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

// Public inbound webhook trigger endpoint (authenticated by per-webhook token).
automationRoutes.post("/api/webhooks/:id", async (c) => {
  try {
    const id = c.req.param("id");
    const token =
      c.req.header("x-ovo-webhook-token") ??
      c.req.header("x-webhook-token") ??
      (c.req.header("authorization")?.toLowerCase().startsWith("bearer ")
        ? c.req.header("authorization")!.slice(7).trim()
        : undefined);
    if (!token) {
      return c.json({ error: { code: ErrorCodes.UNAUTHORIZED, message: "Missing webhook token" } }, 401);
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
      return c.json({ error: { code: ErrorCodes.UNAUTHORIZED, message: "Invalid webhook token" } }, 401);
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
    const jobId = await enqueueWebhookRun(id, payload);
    return c.json({ ok: true, jobId });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
