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
