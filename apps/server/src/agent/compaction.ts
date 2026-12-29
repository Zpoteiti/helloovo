import {
  createSummaryMessage,
  generateText,
  pruneMessages,
  splitMessages,
  type LanguageModel,
  type ModelMessage,
} from "ai";
import { and, eq, isNull, lte, sql } from "drizzle-orm";
import {
  extractLatestTodosFromMessages,
  formatRemainingTodosForCompaction,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { conversations, messages, type MessageRow } from "../db/schema.js";
import { appendMessage, findConversationById, listMessages } from "../db/conversation-repo.js";
import { createLanguageModel } from "../models/registry.js";
import { resolveChatCredential } from "./run-resources.js";

const COMPACTION_MAX_TRANSCRIPT_CHARS = 120_000;
const COMPACTION_MAX_TOOL_CHARS = 1_200;
const COMPACTION_TIMEOUT_MS = 45_000;
const COMPACTION_MAX_OUTPUT_TOKENS = 1_600;

const COMPACTION_SYSTEM_PROMPT = [
  "You are compacting an earlier portion of an AI assistant conversation so work can continue seamlessly without losing important context.",
  "Write a concise, factual summary in the same language as the conversation (usually Chinese or English).",
  "Structure the summary with short sections covering only what actually occurred:",
  "- Goal & constraints (user requirements, preferences, explicit prohibitions)",
  "- Completed work & verified outcomes (exact results, commands, configs)",
  "- Key paths, IDs & decisions (file paths, URLs, credential/workspace/org IDs, chosen approach)",
  "- Open issues / next steps (anything unfinished or pending)",
  "Do not invent facts, API keys, or tool results. Never output secrets.",
].join("\n");

/**
 * Deterministic fallback summary built from active message text plus any
 * remaining (`pending` / `in_progress`) items from the latest `todowrite`.
 */
export function buildCompactedSummary(
  active: ReadonlyArray<{ role: string; partsJson: unknown }>,
): string {
  const textLines: string[] = [];
  for (const message of active) {
    const parts = Array.isArray(message.partsJson) ? message.partsJson : [];
    const text = parts
      .filter(
        (part): part is { type: string; text?: string } =>
          !!part && typeof part === "object" && (part as { type?: string }).type === "text",
      )
      .map((part) => part.text ?? "")
      .join(" ");
    if (text.trim()) textLines.push(`${message.role}: ${text.trim()}`);
  }
  const joined = textLines.join("\n");
  const summaryBody =
    joined.length > 12_000 ? `${joined.slice(0, 12_000)}\n...[truncated]` : joined;
  const latestTodos = extractLatestTodosFromMessages(active);
  const todoBlock = formatRemainingTodosForCompaction(latestTodos);
  const parts = [
    `[Compacted summary of ${active.length} messages]\n${summaryBody || "(no text content)"}`,
  ];
  if (todoBlock) parts.push(todoBlock);
  return parts.join("\n\n");
}

function clipText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n...[truncated]`;
}

function stringifyCompact(value: unknown, maxChars: number): string {
  if (typeof value === "string") return clipText(value, maxChars);
  try {
    return clipText(JSON.stringify(value ?? null), maxChars);
  } catch {
    return clipText(String(value), maxChars);
  }
}

function extractTextOnly(partsJson: unknown): string {
  const parts = Array.isArray(partsJson) ? partsJson : [];
  return parts
    .filter(
      (part): part is { type: string; text?: string } =>
        !!part && typeof part === "object" && (part as { type?: string }).type === "text",
    )
    .map((part) => part.text ?? "")
    .filter((t) => t.trim().length > 0)
    .join("\n");
}

function rowsToSplittableMessages(rows: readonly MessageRow[]): {
  messages: ModelMessage[];
  rowByMessage: Map<ModelMessage, MessageRow>;
} {
  const out: ModelMessage[] = [];
  const rowByMessage = new Map<ModelMessage, MessageRow>();

  for (const row of rows) {
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    let msg: ModelMessage;
    if (row.isCompactedSummary) {
      msg = createSummaryMessage(extractTextOnly(parts) || "(previous summary)");
    } else if (row.role === "system_divider") {
      // Skip plain topic dividers (e.g. "New topic") so they never appear as user messages in summaries.
      const noticeText = parts
        .filter(
          (p): p is { type: string; text?: string } =>
            !!p &&
            typeof p === "object" &&
            ((p as { type?: string }).type === "background-task-notice" ||
              (p as { type?: string }).type === "restart-resume-notice") &&
            typeof (p as { text?: unknown }).text === "string",
        )
        .map((p) => p.text ?? "")
        .filter(Boolean)
        .join("\n\n");
      if (!noticeText) continue;
      msg = { role: "user", content: noticeText };
    } else if (row.role === "user") {
      const text = extractTextOnly(parts) || "(empty message)";
      msg = { role: "user", content: text };
    } else if (row.role === "assistant") {
      const assistantParts: Array<Record<string, unknown>> = [];
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
          assistantParts.push({ type: "text", text: p.text });
        } else if (p.type === "tool-call" && typeof p.toolCallId === "string") {
          assistantParts.push({
            type: "tool-call",
            toolCallId: p.toolCallId,
            toolName: String(p.toolName ?? "tool"),
            input: p.input ?? {},
          });
        }
      }
      msg =
        assistantParts.length > 0
          ? ({ role: "assistant", content: assistantParts } as ModelMessage)
          : { role: "assistant", content: "(empty)" };
    } else {
      const toolParts: Array<Record<string, unknown>> = [];
      for (const part of parts) {
        if (!part || typeof part !== "object") continue;
        const p = part as Record<string, unknown>;
        if (p.type === "tool-result" && typeof p.toolCallId === "string") {
          const output =
            p.output && typeof p.output === "object" && "type" in (p.output as Record<string, unknown>)
              ? p.output
              : { type: "json", value: p.output ?? null };
          toolParts.push({
            type: "tool-result",
            toolCallId: p.toolCallId,
            toolName: String(p.toolName ?? "tool"),
            output,
          });
        }
      }
      msg =
        toolParts.length > 0
          ? ({ role: "tool", content: toolParts } as ModelMessage)
          : { role: "user", content: extractTextOnly(parts) || "(tool)" };
    }
    out.push(msg);
    rowByMessage.set(msg, row);
  }
  return { messages: out, rowByMessage };
}

function formatMessagesForSummarizer(olderMessages: readonly ModelMessage[]): string {
  const pruned = pruneMessages({
    messages: [...olderMessages],
    reasoning: "all",
    emptyMessages: "remove",
  });
  const lines: string[] = [];
  for (const msg of pruned) {
    if (typeof msg.content === "string") {
      if (msg.content.trim()) {
        lines.push(`${msg.role}: ${clipText(msg.content.trim(), COMPACTION_MAX_TOOL_CHARS * 4)}`);
      }
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    const segments: string[] = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string" && p.text.trim()) {
        segments.push(clipText(p.text.trim(), COMPACTION_MAX_TOOL_CHARS * 4));
      } else if (p.type === "tool-call") {
        segments.push(
          `[tool_call ${String(p.toolName ?? "tool")}] ${stringifyCompact(p.input, COMPACTION_MAX_TOOL_CHARS)}`,
        );
      } else if (p.type === "tool-result") {
        const out = p.output as Record<string, unknown> | undefined;
        const val = out && "value" in out ? out.value : p.output;
        segments.push(
          `[tool_result ${String(p.toolName ?? "tool")}] ${stringifyCompact(val, COMPACTION_MAX_TOOL_CHARS)}`,
        );
      }
    }
    if (segments.length > 0) {
      lines.push(`${msg.role}: ${segments.join(" | ")}`);
    }
  }
  const joined = lines.join("\n");
  if (joined.length <= COMPACTION_MAX_TRANSCRIPT_CHARS) return joined;
  return `...[earlier messages truncated]\n${joined.slice(joined.length - COMPACTION_MAX_TRANSCRIPT_CHARS)}`;
}

async function resolveFallbackSummaryModel(
  userId: string,
  conversationModelJson: unknown,
): Promise<LanguageModel | null> {
  try {
    const modelRef =
      conversationModelJson && typeof conversationModelJson === "object"
        ? (conversationModelJson as {
            credentialId?: string;
            modelId?: string;
            reasoning?: string;
          })
        : null;
    const { credential, modelId } = await resolveChatCredential(
      userId,
      modelRef?.credentialId && modelRef?.modelId
        ? {
            credentialId: modelRef.credentialId,
            modelId: modelRef.modelId,
            reasoning: "provider-default",
          }
        : null,
      { allowFallback: true },
    );
    return createLanguageModel(
      {
        id: credential.id,
        provider: credential.provider,
        capability: credential.capability,
        baseUrl: credential.baseUrl,
        encryptedApiKey: credential.encryptedApiKey,
      },
      modelId,
      { capability: "chat" },
    );
  } catch {
    return null;
  }
}

async function buildSummaryText(input: {
  olderRows: readonly MessageRow[];
  olderMessages: readonly ModelMessage[];
  model: LanguageModel | null;
  instruction?: string;
  abortSignal?: AbortSignal;
}): Promise<{ text: string; usedLlm: boolean }> {
  const latestTodos = extractLatestTodosFromMessages(input.olderRows);
  const todoBlock = formatRemainingTodosForCompaction(latestTodos);
  const guidance = input.instruction?.trim();
  const systemPrompt = guidance
    ? `${COMPACTION_SYSTEM_PROMPT}\n\nFocus / preservation instructions from the user:\n${guidance}`
    : COMPACTION_SYSTEM_PROMPT;

  if (input.model) {
    const transcript = formatMessagesForSummarizer(input.olderMessages);
    if (transcript.trim()) {
      const timeoutSignal = AbortSignal.timeout(COMPACTION_TIMEOUT_MS);
      const signal = input.abortSignal
        ? AbortSignal.any([input.abortSignal, timeoutSignal])
        : timeoutSignal;
      try {
        const result = await generateText({
          model: input.model,
          system: systemPrompt,
          prompt: transcript,
          maxOutputTokens: COMPACTION_MAX_OUTPUT_TOKENS,
          abortSignal: signal,
        });
        const generated = result.text?.trim();
        if (generated) {
          const parts = [
            `[Compacted summary of ${input.olderRows.length} messages]\n${generated}`,
          ];
          if (todoBlock) parts.push(todoBlock);
          return { text: parts.join("\n\n"), usedLlm: true };
        }
      } catch (error) {
        console.warn("[compaction] LLM summary failed, falling back to deterministic summary", error);
      }
    }
  }

  return { text: buildCompactedSummary(input.olderRows), usedLlm: false };
}

export interface CompactConversationOptions {
  languageModel?: LanguageModel | null;
  keepRecentExchanges?: number;
  source?: "manual" | "auto";
  instruction?: string;
  abortSignal?: AbortSignal;
}

/**
 * Compact conversation history into a single `isCompactedSummary` message using
 * AI SDK `splitMessages` (to keep tool-call/result exchanges intact), `pruneMessages`,
 * and LLM summarization with deterministic fallback.
 *
 * Manual `/compact` summarizes all active messages by default (unless
 * `keepRecentExchanges` is provided); automatic compaction keeps the most recent
 * exchanges and the in-progress user turn untouched.
 */
export async function compactConversation(
  conversationId: string,
  userId: string,
  options: CompactConversationOptions = {},
): Promise<{
  compacted: boolean;
  summarySeq?: number;
  summarizedCount?: number;
  keptCount?: number;
  usedLlm?: boolean;
}> {
  const conversation = await findConversationById(conversationId);
  if (!conversation || conversation.ownerUserId !== userId) {
    throw Object.assign(new Error("Conversation not found"), { code: "not_found" });
  }
  const all = await listMessages(conversationId, {
    minSeq: conversation.topicStartSeq,
  });
  const active = all.filter((message) => message.supersededBySeq === null);
  if (active.length === 0) return { compacted: false };

  const source = options.source ?? "manual";
  const keepRecentExchanges = options.keepRecentExchanges ?? (source === "auto" ? 8 : 0);

  const { messages: splittable, rowByMessage } = rowsToSplittableMessages(active);
  if (splittable.length === 0) return { compacted: false };
  let olderRows: MessageRow[];
  let olderMessages: ModelMessage[];
  let recentRows: MessageRow[];

  if (keepRecentExchanges > 0) {
    const split = splitMessages({
      messages: splittable,
      keepRecentExchanges,
      keepCurrentTurn: source === "auto",
    });
    if (split.older.length === 0) {
      return { compacted: false };
    }
    olderMessages = split.older;
    olderRows = split.older
      .map((msg) => rowByMessage.get(msg))
      .filter((row): row is MessageRow => Boolean(row));
    recentRows = split.recent
      .map((msg) => rowByMessage.get(msg))
      .filter((row): row is MessageRow => Boolean(row));
  } else {
    olderMessages = splittable;
    olderRows = active;
    recentRows = [];
  }

  if (olderRows.length === 0) return { compacted: false };

  const model =
    options.languageModel !== undefined
      ? options.languageModel
      : await resolveFallbackSummaryModel(userId, conversation.lastUsedModelJson);

  const { text: summary, usedLlm } = await buildSummaryText({
    olderRows,
    olderMessages,
    model,
    instruction: options.instruction,
    abortSignal: options.abortSignal,
  });

  const lastOlderSeq = olderRows[olderRows.length - 1]!.seq;
  const firstKeptSeq =
    recentRows.length > 0 && recentRows[0]!.seq > lastOlderSeq ? recentRows[0]!.seq : null;

  let summaryRow: MessageRow;
  if (firstKeptSeq === null) {
    summaryRow = await appendMessage({
      conversationId,
      role: "assistant",
      partsJson: [{ type: "text", text: summary }],
      userId,
      isCompactedSummary: true,
    });
    await db
      .update(messages)
      .set({ supersededBySeq: summaryRow.seq, updatedAt: new Date() })
      .where(
        and(
          eq(messages.conversationId, conversationId),
          isNull(messages.supersededBySeq),
          lte(messages.seq, lastOlderSeq),
        ),
      );
  } else {
    summaryRow = await db.transaction(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${`msg:${conversationId}`}))`,
      );
      // Shift kept recent rows (and any already-superseded rows at/after firstKeptSeq)
      // up by 1 using negative temp seqs so the summary sits cleanly before recent turns.
      await tx.execute(
        sql`UPDATE messages SET seq = -seq WHERE conversation_id = ${conversationId} AND seq >= ${firstKeptSeq}`,
      );
      await tx.execute(
        sql`UPDATE messages SET superseded_by_seq = superseded_by_seq + 1 WHERE conversation_id = ${conversationId} AND superseded_by_seq >= ${firstKeptSeq}`,
      );
      const [inserted] = await tx
        .insert(messages)
        .values({
          conversationId,
          seq: firstKeptSeq,
          role: "assistant",
          partsJson: [{ type: "text", text: summary }],
          userId,
          supersededBySeq: null,
          isCompactedSummary: true,
        })
        .returning();
      await tx.execute(
        sql`UPDATE messages SET seq = -seq + 1 WHERE conversation_id = ${conversationId} AND seq < 0`,
      );
      await tx
        .update(messages)
        .set({ supersededBySeq: inserted!.seq, updatedAt: new Date() })
        .where(
          and(
            eq(messages.conversationId, conversationId),
            isNull(messages.supersededBySeq),
            lte(messages.seq, lastOlderSeq),
          ),
        );
      return inserted!;
    });
  }

  await db
    .update(conversations)
    .set({ topicStartSeq: summaryRow.seq, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));

  return {
    compacted: true,
    summarySeq: summaryRow.seq,
    summarizedCount: olderRows.length,
    keptCount: recentRows.length,
    usedLlm,
  };
}
