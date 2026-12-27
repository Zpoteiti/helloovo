import { and, asc, eq, inArray, max, sql } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import {
  agentRuns,
  conversations,
  messages,
  pendingApprovals,
  type Conversation,
  type MessageRow,
} from "../db/schema.js";

export async function findConversationById(
  conversationId: string,
  database: Database = db,
): Promise<Conversation | null> {
  const [row] = await database
    .select()
    .from(conversations)
    .where(eq(conversations.id, conversationId))
    .limit(1);
  return row ?? null;
}

export async function findConversationForUser(
  conversationId: string,
  userId: string,
  database: Database = db,
): Promise<Conversation | null> {
  const [row] = await database
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.ownerUserId, userId),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function getOrCreateMainConversation(
  userId: string,
  database: Database = db,
): Promise<Conversation> {
  const [existing] = await database
    .select()
    .from(conversations)
    .where(
      and(
        eq(conversations.ownerUserId, userId),
        eq(conversations.kind, "main"),
      ),
    )
    .limit(1);
  if (existing) return existing;
  const [created] = await database
    .insert(conversations)
    .values({ ownerUserId: userId, kind: "main", title: "OvO" })
    .returning();
  return created!;
}

export async function nextMessageSeq(
  conversationId: string,
  database: Database = db,
): Promise<number> {
  const [row] = await database
    .select({ maxSeq: max(messages.seq) })
    .from(messages)
    .where(eq(messages.conversationId, conversationId));
  return (row?.maxSeq ?? 0) + 1;
}

export interface AppendMessageInput {
  role: "user" | "assistant" | "tool" | "system_divider";
  partsJson: unknown[];
  userId?: string | null;
  supersededBySeq?: number | null;
  isCompactedSummary?: boolean;
}

/**
 * Append one or more messages atomically in a single transaction guarded by a
 * per-conversation advisory lock so concurrent chat runs, voice turns, and
 * background task notices never race on `messages_conversation_seq_uidx` or
 * interleave between an assistant `tool-call` and its paired `tool-result`.
 */
export async function appendMessagesAtomic(
  conversationId: string,
  items: AppendMessageInput[],
  database: Database = db,
): Promise<MessageRow[]> {
  if (items.length === 0) return [];
  return database.transaction(async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`msg:${conversationId}`}))`,
    );
    const [row] = await tx
      .select({ maxSeq: max(messages.seq) })
      .from(messages)
      .where(eq(messages.conversationId, conversationId));
    let seq = (row?.maxSeq ?? 0) + 1;
    const inserted: MessageRow[] = [];
    for (const item of items) {
      const [created] = await tx
        .insert(messages)
        .values({
          conversationId,
          seq,
          role: item.role,
          partsJson: item.partsJson,
          userId: item.userId ?? null,
          supersededBySeq: item.supersededBySeq ?? null,
          isCompactedSummary: item.isCompactedSummary ?? false,
        })
        .returning();
      inserted.push(created!);
      seq += 1;
    }
    return inserted;
  });
}

export async function appendMessage(
  input: AppendMessageInput & { conversationId: string },
  database: Database = db,
): Promise<MessageRow> {
  const [created] = await appendMessagesAtomic(
    input.conversationId,
    [
      {
        role: input.role,
        partsJson: input.partsJson,
        userId: input.userId,
        supersededBySeq: input.supersededBySeq,
        isCompactedSummary: input.isCompactedSummary,
      },
    ],
    database,
  );
  return created!;
}

export async function listMessages(
  conversationId: string,
  opts: { afterSeq?: number; limit?: number } = {},
  database: Database = db,
): Promise<MessageRow[]> {
  const rows = await database
    .select()
    .from(messages)
    .where(eq(messages.conversationId, conversationId))
    .orderBy(asc(messages.seq));
  const filtered = opts.afterSeq
    ? rows.filter((row) => row.seq > opts.afterSeq!)
    : rows;
  return opts.limit ? filtered.slice(0, opts.limit) : filtered;
}

export async function findActiveRun(
  conversationId: string,
  database: Database = db,
) {
  const [row] = await database
    .select()
    .from(agentRuns)
    .where(
      and(
        eq(agentRuns.conversationId, conversationId),
        inArray(agentRuns.status, ["queued", "running", "waiting_approval"]),
      ),
    )
    .orderBy(asc(agentRuns.createdAt))
    .limit(1);
  return row ?? null;
}

export async function listPendingApprovalsForConversation(
  conversationId: string,
  database: Database = db,
) {
  return database
    .select()
    .from(pendingApprovals)
    .where(
      and(
        eq(pendingApprovals.conversationId, conversationId),
        eq(pendingApprovals.status, "pending"),
      ),
    );
}

/**
 * Clone all messages from `sourceConversationId` into `targetConversationId`
 * inside the caller's transaction/db without mutating the source rows.
 */
export async function cloneConversationMessages(
  sourceConversationId: string,
  targetConversationId: string,
  database: Pick<Database, "select" | "insert"> = db,
): Promise<number> {
  const sourceRows = await database
    .select()
    .from(messages)
    .where(eq(messages.conversationId, sourceConversationId))
    .orderBy(asc(messages.seq));
  if (sourceRows.length === 0) return 0;
  const cloned = sourceRows.map((msg) => ({
    conversationId: targetConversationId,
    seq: msg.seq,
    role: msg.role,
    partsJson: structuredClone(msg.partsJson),
    supersededBySeq: msg.supersededBySeq,
    isCompactedSummary: msg.isCompactedSummary,
    userId: msg.userId,
    createdAt: msg.createdAt,
    updatedAt: msg.updatedAt,
  }));
  await database.insert(messages).values(cloned);
  return cloned.length;
}

export interface RepairableMessageLike {
  role: string;
  partsJson: unknown;
  supersededBySeq?: number | null;
}

/**
 * Pure helper ensuring every active `assistant` `tool-call` part has a paired
 * `tool-result` part in the immediately following `tool` message(s) so resuming
 * a cancelled/failed/interrupted subagent never triggers provider HTTP 400.
 */
export function repairDanglingToolCalls<T extends RepairableMessageLike>(
  rows: T[],
): {
  messages: Array<T | { role: "tool"; partsJson: unknown[]; supersededBySeq: null }>;
  syntheticCount: number;
  syntheticToolResults: Array<{ toolCallId: string; toolName: string }>;
  tailSyntheticToolResults: Array<{ toolCallId: string; toolName: string }>;
} {
  const out: Array<T | { role: "tool"; partsJson: unknown[]; supersededBySeq: null }> = [];
  const syntheticToolResults: Array<{ toolCallId: string; toolName: string }> = [];
  let lastActiveAssistantIdx = -1;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const r = rows[i]!;
    if (r.supersededBySeq !== null && r.supersededBySeq !== undefined) continue;
    if (r.role === "assistant") {
      lastActiveAssistantIdx = i;
      break;
    }
    if (r.role !== "tool") break;
  }
  const tailSyntheticToolResults: Array<{ toolCallId: string; toolName: string }> = [];

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]!;
    out.push(row);
    if (row.role !== "assistant") continue;
    if (row.supersededBySeq !== null && row.supersededBySeq !== undefined) continue;

    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    const calls: Array<{ toolCallId: string; toolName: string }> = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      const item = part as { type?: unknown; toolCallId?: unknown; toolName?: unknown };
      if (
        item.type === "tool-call" &&
        typeof item.toolCallId === "string" &&
        typeof item.toolName === "string"
      ) {
        calls.push({ toolCallId: item.toolCallId, toolName: item.toolName });
      }
    }
    if (calls.length === 0) continue;

    // Collect contiguous following `tool` messages so missing synthetic
    // results merge into the existing tool block rather than splitting it.
    const resolvedIds = new Set<string>();
    const toolIndices: number[] = [];
    let j = i + 1;
    while (j < rows.length) {
      const next = rows[j]!;
      if (next.supersededBySeq !== null && next.supersededBySeq !== undefined) {
        j += 1;
        continue;
      }
      if (next.role !== "tool") break;
      toolIndices.push(j);
      const nextParts = Array.isArray(next.partsJson) ? next.partsJson : [];
      for (const part of nextParts) {
        if (!part || typeof part !== "object") continue;
        const item = part as { type?: unknown; toolCallId?: unknown };
        if (item.type === "tool-result" && typeof item.toolCallId === "string") {
          resolvedIds.add(item.toolCallId);
        }
      }
      j += 1;
    }

    const missing = calls.filter((call) => !resolvedIds.has(call.toolCallId));
    if (missing.length > 0) {
      for (const call of missing) {
        syntheticToolResults.push(call);
        if (i === lastActiveAssistantIdx) tailSyntheticToolResults.push(call);
      }
      const syntheticParts = missing.map((call) => ({
        type: "tool-result",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        output: {
          type: "text",
          value:
            "Tool execution was interrupted before a result was recorded. Verify state before retrying.",
        },
      }));
      if (toolIndices.length > 0) {
        const lastToolIdx = toolIndices[toolIndices.length - 1]!;
        for (let k = i + 1; k < j; k += 1) {
          const next = rows[k]!;
          if (k === lastToolIdx) {
            const existingParts = Array.isArray(next.partsJson) ? next.partsJson : [];
            out.push({
              ...next,
              role: "tool",
              partsJson: [...existingParts, ...syntheticParts],
            });
          } else {
            out.push(next);
          }
        }
        i = j - 1;
      } else {
        out.push({
          role: "tool",
          supersededBySeq: null,
          partsJson: syntheticParts,
        });
      }
    }
  }

  return {
    messages: out,
    syntheticCount: syntheticToolResults.length,
    syntheticToolResults,
    tailSyntheticToolResults,
  };
}
