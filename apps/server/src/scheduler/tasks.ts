import { and, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  automationJobs,
  conversations,
  inboundWebhooks,
  userPreferences,
} from "../db/schema.js";
import { startAutomationRun, reapStaleRuns } from "../agent/runtime.js";

async function getOrCreateAutomationConversation(
  userId: string,
  title: string,
): Promise<string> {
  const [existing] = await db
    .select({ id: conversations.id })
    .from(conversations)
    .where(
      and(
        eq(conversations.ownerUserId, userId),
        eq(conversations.kind, "automation"),
        eq(conversations.title, title),
      ),
    )
    .limit(1);
  if (existing) return existing.id;
  const [created] = await db
    .insert(conversations)
    .values({
      id: crypto.randomUUID(),
      ownerUserId: userId,
      kind: "automation",
      title,
      permissionMode: "read_only",
      unread: true,
    })
    .returning({ id: conversations.id });
  return created!.id;
}

export async function runHeartbeatTask(userId: string): Promise<void> {
  const [prefs] = await db
    .select()
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);
  const heartbeat = prefs?.heartbeatJson as
    | { interval?: string; prompt?: string; model?: unknown; permissionMode?: string }
    | null
    | undefined;
  if (!heartbeat || !heartbeat.interval || heartbeat.interval === "off") return;
  const prompt =
    typeof heartbeat.prompt === "string" && heartbeat.prompt.trim()
      ? heartbeat.prompt
      : "Check in with the user if there is anything useful to share. Use NO_ACTION if there is nothing to say.";
  const conversationId = await getOrCreateAutomationConversation(userId, "Heartbeat");
  await db
    .update(conversations)
    .set({ unread: true, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
  await startAutomationRun({
    conversationId,
    userId,
    triggerSource: "heartbeat",
    sourceRef: "heartbeat",
    prompt,
    model: (heartbeat.model as never) ?? null,
    permissionMode: (heartbeat.permissionMode as never) ?? "read_only",
  });
}

export async function runDreamTask(userId: string): Promise<void> {
  const [prefs] = await db
    .select()
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);
  const dream = prefs?.dreamJson as
    | { enabled?: boolean; model?: unknown }
    | null
    | undefined;
  if (!dream?.enabled) return;
  const conversationId = await getOrCreateAutomationConversation(userId, "Dream");
  await startAutomationRun({
    conversationId,
    userId,
    triggerSource: "cron",
    sourceRef: "dream",
    prompt: [
      "Daily dream: review recent conversations and consolidate durable facts into MEMORY.md using memory_update_doc.",
      "Organize MEMORY.md cleanly under these headings:",
      "## Profile\n## Preferences\n## Areas & Projects\n## People\n## Topics & Decisions",
      "Preserve accurate prior notes, prune stale ephemera, and never modify SOUL.md.",
      "Call message with channel NO_ACTION if nothing needs updating.",
    ].join("\n"),
    model: (dream.model as never) ?? null,
    permissionMode: "read_only",
  });
}

export async function runCronTask(jobId: string): Promise<void> {
  const [job] = await db
    .select()
    .from(automationJobs)
    .where(and(eq(automationJobs.id, jobId), eq(automationJobs.enabled, true)))
    .limit(1);
  if (!job || job.kind !== "cron") return;
  const conversationId = await getOrCreateAutomationConversation(
    job.userId,
    job.name ?? `Cron ${job.id.slice(0, 8)}`,
  );
  await db
    .update(automationJobs)
    .set({ lastRunAt: new Date(), updatedAt: new Date() })
    .where(eq(automationJobs.id, job.id));
  await startAutomationRun({
    conversationId,
    userId: job.userId,
    triggerSource: "cron",
    sourceRef: job.id,
    prompt: job.prompt,
    model: job.modelJson,
    permissionMode: job.permissionMode,
  });
}

export async function runWebhookTask(
  webhookId: string,
  payload: unknown,
): Promise<void> {
  const [hook] = await db
    .select()
    .from(inboundWebhooks)
    .where(and(eq(inboundWebhooks.id, webhookId), eq(inboundWebhooks.enabled, true)))
    .limit(1);
  if (!hook) return;
  await db
    .update(inboundWebhooks)
    .set({ lastTriggeredAt: new Date(), updatedAt: new Date() })
    .where(eq(inboundWebhooks.id, hook.id));
  const conversationId = await getOrCreateAutomationConversation(
    hook.userId,
    `Webhook ${hook.name}`,
  );
  const payloadText = JSON.stringify(payload ?? {}).slice(0, 8_000);
  await startAutomationRun({
    conversationId,
    userId: hook.userId,
    triggerSource: "webhook",
    sourceRef: hook.id,
    prompt: `${hook.prompt}\n\nWebhook payload:\n${payloadText}`.trim(),
    model: hook.modelJson,
    permissionMode: hook.permissionMode,
  });
}

export async function runReaperTask(): Promise<number> {
  return reapStaleRuns();
}
