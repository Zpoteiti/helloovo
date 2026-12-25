import { and, asc, eq, inArray, max } from "drizzle-orm";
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

export async function appendMessage(input: {
  conversationId: string;
  role: "user" | "assistant" | "tool" | "system_divider";
  partsJson: unknown[];
  userId?: string | null;
  supersededBySeq?: number | null;
  isCompactedSummary?: boolean;
}, database: Database = db): Promise<MessageRow> {
  const seq = await nextMessageSeq(input.conversationId, database);
  const [row] = await database
    .insert(messages)
    .values({
      conversationId: input.conversationId,
      seq,
      role: input.role,
      partsJson: input.partsJson,
      userId: input.userId ?? null,
      supersededBySeq: input.supersededBySeq ?? null,
      isCompactedSummary: input.isCompactedSummary ?? false,
    })
    .returning();
  return row!;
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
