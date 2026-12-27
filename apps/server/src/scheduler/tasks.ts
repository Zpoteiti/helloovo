import { and, desc, eq, gte, inArray, notInArray } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  automationJobs,
  conversations,
  inboundWebhooks,
  messages,
  userPreferences,
  type Conversation,
} from "../db/schema.js";
import { startAutomationRun, reapStaleRuns } from "../agent/runtime.js";
import { isGroupChannelConversation } from "../channels/formatting.js";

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
  const digest = await collectRecentNonGroupDigest(userId).catch((error) => {
    console.warn("[dream] failed to collect recent conversation digest", error);
    return "";
  });
  if (!digest) return;
  const conversationId = await getOrCreateAutomationConversation(userId, "Dream");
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
