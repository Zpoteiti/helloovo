import { and, desc, eq, exists, gte, inArray, isNull, ne, notExists, notInArray, or, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  agentRuns,
  automationJobs,
  conversations,
  inboundWebhooks,
  messages,
  userPreferences,
  type Conversation,
} from "../db/schema.js";
import {
  reapStaleRuns,
  recoverOrphanedPendingMessages,
  recoverQueuedRuns,
  startAutomationRun,
} from "../agent/runtime.js";
import { isGroupChannelConversation } from "../channels/formatting.js";
import {
  DREAM_AUTOMATION_KEY,
  HEARTBEAT_AUTOMATION_KEY,
  computeNextCronRun,
  cronAutomationKey,
  cronConversationTitle,
  webhookAutomationKey,
  webhookConversationTitle,
} from "./automation-helpers.js";
import { unscheduleCron } from "./boss.js";

export const DREAM_DIGEST_MAX_CHARS = 100_000;
export const DREAM_CODE_BLOCK_MAX_CHARS = 600;
export const DREAM_MESSAGE_MAX_CHARS = 4_000;
const DREAM_MAX_CONVERSATIONS = 100;
const DREAM_MAX_MESSAGES = 1_000;

export function truncateDigestTail(
  lines: string[],
  maxChars = DREAM_DIGEST_MAX_CHARS,
): string {
  const joined = lines.join("\n");
  return joined.length > maxChars ? joined.slice(-maxChars) : joined;
}

/**
 * Keep full user-visible prose for Dream while collapsing oversized fenced code
 * blocks or giant log pastes so they don't crowd out real decisions/context.
 */
export function formatDigestMessageText(rawText: string): string {
  const folded = rawText.replace(
    /```([a-zA-Z0-9_+-]*)[ \t]*\r?\n([\s\S]*?)```/g,
    (full, lang: string, body: string) => {
      if (body.length <= DREAM_CODE_BLOCK_MAX_CHARS) return full;
      const label = lang ? `${lang} code block` : "code block";
      return `[${label} omitted: ${body.length} chars]`;
    },
  );
  const normalized = folded.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= DREAM_MESSAGE_MAX_CHARS) return normalized;
  return `${normalized.slice(0, DREAM_MESSAGE_MAX_CHARS)} ... [truncated ${normalized.length - DREAM_MESSAGE_MAX_CHARS} chars]`;
}

export function isDreamEligibleConversation(
  conv: Pick<Conversation, "kind" | "title">,
): boolean {
  if (conv.kind === "automation" || conv.kind === "subagent") return false;
  if (isGroupChannelConversation(conv)) return false;
  return true;
}

async function collectRecentNonGroupDigest(userId: string): Promise<string> {
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const convRows = await db
    .select({ id: conversations.id, title: conversations.title, kind: conversations.kind })
    .from(conversations)
    .where(
      and(
        eq(conversations.ownerUserId, userId),
        notInArray(conversations.kind, ["automation", "subagent"]),
        gte(conversations.updatedAt, since),
      ),
    )
    .orderBy(desc(conversations.updatedAt))
    .limit(DREAM_MAX_CONVERSATIONS);
  const eligible = convRows.filter(isDreamEligibleConversation);
  if (eligible.length === 0) return "";
  const msgRows = await db
    .select({
      conversationId: messages.conversationId,
      role: messages.role,
      partsJson: messages.partsJson,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        inArray(messages.conversationId, eligible.map((c) => c.id)),
        gte(messages.createdAt, since),
        inArray(messages.role, ["user", "assistant"]),
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(DREAM_MAX_MESSAGES);
  const titleMap = new Map(eligible.map((c) => [c.id, c.title || c.kind]));
  const lines: string[] = [];
  for (const row of msgRows.reverse()) {
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    const joinedText = parts
      .filter(
        (p): p is { type: string; text?: string } =>
          !!p && typeof p === "object" && (p as { type?: string }).type === "text",
      )
      .map((p) => p.text ?? "")
      .join("\n");
    const text = formatDigestMessageText(joinedText);
    if (!text) continue;
    lines.push(`[${titleMap.get(row.conversationId) ?? "chat"}] ${row.role}: ${text}`);
  }
  return truncateDigestTail(lines, DREAM_DIGEST_MAX_CHARS);
}

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; cause?: { code?: unknown } };
  return err.code === "23505" || err.cause?.code === "23505";
}

async function findAutomationConversationByKey(
  userId: string,
  automationKey: string,
): Promise<{ id: string; title: string | null } | null> {
  const [row] = await db
    .select({ id: conversations.id, title: conversations.title })
    .from(conversations)
    .where(
      and(
        eq(conversations.ownerUserId, userId),
        eq(conversations.kind, "automation"),
        eq(conversations.automationKey, automationKey),
      ),
    )
    .limit(1);
  return row ?? null;
}

async function findUnmixedLegacyAutomationConversation(input: {
  userId: string;
  triggerSource: "heartbeat" | "cron" | "webhook";
  sourceRef: string;
}): Promise<{ id: string; title: string | null } | null> {
  const [legacy] = await db
    .select({ id: conversations.id, title: conversations.title })
    .from(conversations)
    .where(
      and(
        eq(conversations.ownerUserId, input.userId),
        eq(conversations.kind, "automation"),
        isNull(conversations.automationKey),
        exists(
          db
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(
              and(
                eq(agentRuns.conversationId, conversations.id),
                eq(agentRuns.userId, input.userId),
                eq(agentRuns.triggerSource, input.triggerSource),
                eq(agentRuns.sourceRef, input.sourceRef),
              ),
            ),
        ),
        notExists(
          db
            .select({ id: agentRuns.id })
            .from(agentRuns)
            .where(
              and(
                eq(agentRuns.conversationId, conversations.id),
                inArray(agentRuns.triggerSource, ["cron", "heartbeat", "webhook"]),
                or(
                  ne(agentRuns.userId, input.userId),
                  ne(agentRuns.triggerSource, input.triggerSource),
                  isNull(agentRuns.sourceRef),
                  ne(agentRuns.sourceRef, input.sourceRef),
                ),
              ),
            ),
        ),
      ),
    )
    .orderBy(desc(conversations.updatedAt))
    .limit(1);
  return legacy ?? null;
}

async function syncAutomationTitle(
  row: { id: string; title: string | null },
  title: string,
): Promise<string> {
  if (row.title !== title) {
    await db
      .update(conversations)
      .set({ title, updatedAt: new Date() })
      .where(eq(conversations.id, row.id));
  }
  return row.id;
}

export async function getOrCreateAutomationConversation(input: {
  userId: string;
  automationKey: string;
  triggerSource: "heartbeat" | "cron" | "webhook";
  sourceRef: string;
  title: string;
}): Promise<string> {
  const existing = await findAutomationConversationByKey(
    input.userId,
    input.automationKey,
  );
  if (existing) return syncAutomationTitle(existing, input.title);

  const legacy = await findUnmixedLegacyAutomationConversation(input);
  if (legacy) {
    try {
      const [claimed] = await db
        .update(conversations)
        .set({
          automationKey: input.automationKey,
          title: input.title,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(conversations.id, legacy.id),
            eq(conversations.ownerUserId, input.userId),
            eq(conversations.kind, "automation"),
            isNull(conversations.automationKey),
          ),
        )
        .returning({ id: conversations.id });
      if (claimed) return claimed.id;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
    }
    const raced = await findAutomationConversationByKey(
      input.userId,
      input.automationKey,
    );
    if (raced) return syncAutomationTitle(raced, input.title);
  }

  const [created] = await db
    .insert(conversations)
    .values({
      id: crypto.randomUUID(),
      ownerUserId: input.userId,
      kind: "automation",
      automationKey: input.automationKey,
      title: input.title,
      permissionMode: "plan",
      unread: true,
    })
    .onConflictDoNothing({
      target: [conversations.ownerUserId, conversations.automationKey],
      where: sql`${conversations.kind} = 'automation' AND ${conversations.automationKey} IS NOT NULL`,
    })
    .returning({ id: conversations.id });
  if (created) return created.id;

  const winner = await findAutomationConversationByKey(
    input.userId,
    input.automationKey,
  );
  if (!winner) {
    throw new Error(
      `Failed to resolve automation conversation for key=${input.automationKey}`,
    );
  }
  return syncAutomationTitle(winner, input.title);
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
  const conversationId = await getOrCreateAutomationConversation({
    userId,
    automationKey: HEARTBEAT_AUTOMATION_KEY,
    triggerSource: "heartbeat",
    sourceRef: "heartbeat",
    title: "Heartbeat",
  });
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
    permissionMode: (heartbeat.permissionMode as never) ?? "plan",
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
  const digest = await collectRecentNonGroupDigest(userId).catch((error) => {
    console.warn("[dream] failed to collect recent conversation digest", error);
    return "";
  });
  if (!digest) return;
  const conversationId = await getOrCreateAutomationConversation({
    userId,
    automationKey: DREAM_AUTOMATION_KEY,
    triggerSource: "cron",
    sourceRef: "dream",
    title: "Dream",
  });
  await startAutomationRun({
    conversationId,
    userId,
    triggerSource: "cron",
    sourceRef: "dream",
    prompt: [
      "Daily dream: review the past 24 hours of personal and 1:1 DM conversations below and consolidate durable facts into long-term Memory using memory_update_doc.",
      "Organize long-term Memory concisely under these headings (aim to stay under 200 lines / 25 KB):",
      "## Profile\n## Preferences\n## Areas & Projects\n## People\n## Topics & Decisions",
      "Preserve accurate prior notes, prune stale ephemera, and never modify Soul (user-only).",
      "Call message with channel NO_ACTION if nothing needs updating.",
      `\n<recent_conversations>\n${digest}\n</recent_conversations>`,
    ].join("\n"),
    model: (dream.model as never) ?? null,
    permissionMode: "plan",
  });
}

export async function runCronTask(jobId: string): Promise<void> {
  const [job] = await db
    .select()
    .from(automationJobs)
    .where(and(eq(automationJobs.id, jobId), eq(automationJobs.enabled, true)))
    .limit(1);
  if (!job || job.kind !== "cron") {
    await db
      .transaction(async (tx) => {
        const [current] = await tx
          .select({ id: automationJobs.id, enabled: automationJobs.enabled, kind: automationJobs.kind })
          .from(automationJobs)
          .where(eq(automationJobs.id, jobId))
          .limit(1)
          .for("update");
        if (current?.enabled && current.kind === "cron") return;
        const removed = await unscheduleCron(jobId);
        if (!removed) console.warn(`[cron] ghost schedule unschedule returned false jobId=${jobId}`);
      })
      .catch((err) => console.warn(`[cron] ghost schedule cleanup failed jobId=${jobId}`, err));
    return;
  }
  const conversationId = await getOrCreateAutomationConversation({
    userId: job.userId,
    automationKey: cronAutomationKey(job.id),
    triggerSource: "cron",
    sourceRef: job.id,
    title: cronConversationTitle(job.id, job.name),
  });
  await startAutomationRun({
    conversationId,
    userId: job.userId,
    triggerSource: "cron",
    sourceRef: job.id,
    prompt: job.prompt,
    model: job.modelJson,
    permissionMode: job.permissionMode,
  });
  const dispatchedAt = new Date();
  const nextRunAt = computeNextCronRun(job.cronExpression, job.timezone, dispatchedAt);
  await db
    .update(automationJobs)
    .set({ lastRunAt: dispatchedAt, nextRunAt, updatedAt: dispatchedAt })
    .where(
      and(
        eq(automationJobs.id, job.id),
        eq(automationJobs.enabled, true),
        job.cronExpression === null
          ? isNull(automationJobs.cronExpression)
          : eq(automationJobs.cronExpression, job.cronExpression),
        eq(automationJobs.timezone, job.timezone),
      ),
    );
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
  const conversationId = await getOrCreateAutomationConversation({
    userId: hook.userId,
    automationKey: webhookAutomationKey(hook.id),
    triggerSource: "webhook",
    sourceRef: hook.id,
    title: webhookConversationTitle(hook.name),
  });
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
  const dispatchedAt = new Date();
  await db
    .update(inboundWebhooks)
    .set({ lastTriggeredAt: dispatchedAt, updatedAt: dispatchedAt })
    .where(eq(inboundWebhooks.id, hook.id));
}

export async function runReaperTask(): Promise<number> {
  await recoverQueuedRuns().catch((err) => {
    console.warn("[reaper] recover queued runs failed", err);
    return 0;
  });
  const reaped = await reapStaleRuns();
  await recoverOrphanedPendingMessages().catch((err) => {
    console.warn("[reaper] recover orphaned pending messages failed", err);
    return 0;
  });
  return reaped;
}
