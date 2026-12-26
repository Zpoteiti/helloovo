import { and, eq, isNull, lte } from "drizzle-orm";
import {
  extractLatestTodosFromMessages,
  formatRemainingTodosForCompaction,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { conversations, messages } from "../db/schema.js";
import { appendMessage, findConversationById, listMessages } from "../db/conversation-repo.js";

/**
 * Build a compacted summary string from active messages, appending any active
 * (`pending` / `in_progress`) items from the latest `todowrite` tool result.
 */
export function buildCompactedSummary(
  active: ReadonlyArray<{ role: string; partsJson: unknown }>,
): string {
  const textLines: string[] = [];
  for (const message of active) {
    const parts = Array.isArray(message.partsJson) ? message.partsJson : [];
    const text = parts
      .filter((part): part is { type: string; text?: string } =>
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
  const parts = [`[Compacted summary of ${active.length} messages]\n${summaryBody || "(no text content)"}`];
  if (todoBlock) parts.push(todoBlock);
  return parts.join("\n\n");
}

/**
 * Manual `/compact` only. There is intentionally NO idle auto-compaction timer.
 */
export async function compactConversation(
  conversationId: string,
  userId: string,
): Promise<{ compacted: boolean; summarySeq?: number; summarizedCount?: number }> {
  const conversation = await findConversationById(conversationId);
  if (!conversation || conversation.ownerUserId !== userId) {
    throw Object.assign(new Error("Conversation not found"), { code: "not_found" });
  }
  const all = await listMessages(conversationId);
  const active = all.filter((message) => message.supersededBySeq === null);
  if (active.length === 0) return { compacted: false };

  const summary = buildCompactedSummary(active);

  const summaryRow = await appendMessage({
    conversationId,
    role: "assistant",
    partsJson: [{ type: "text", text: summary }],
    userId,
    isCompactedSummary: true,
  });
  const lastSeq = active[active.length - 1]!.seq;
  await db
    .update(messages)
    .set({ supersededBySeq: summaryRow.seq, updatedAt: new Date() })
    .where(
      and(
        eq(messages.conversationId, conversationId),
        isNull(messages.supersededBySeq),
        lte(messages.seq, lastSeq),
      ),
    );
  await db
    .update(conversations)
    .set({ topicStartSeq: summaryRow.seq, updatedAt: new Date() })
    .where(eq(conversations.id, conversationId));
  return {
    compacted: true,
    summarySeq: summaryRow.seq,
    summarizedCount: active.length,
  };
}
