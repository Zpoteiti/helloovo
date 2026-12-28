import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import { conversations, messages } from "../db/schema.js";

export const CONV_SEARCH_DEFAULT_LIMIT = 5;
export const CONV_SEARCH_MAX_LIMIT = 20;
export const CONV_LIST_DEFAULT_LIMIT = 20;
export const CONV_LIST_MAX_LIMIT = 100;
export const CONV_READ_DEFAULT_LIMIT = 7;
export const CONV_READ_MAX_LIMIT = 50;
export const CONV_EXCERPT_MAX_CHARS = 240;
export const CONV_READ_COMPACT_MAX_CHARS = 800;
export const CONV_READ_FULL_MAX_CHARS = 8_000;
const MAX_SEARCH_TERMS = 8;
const MAX_OFFSET = 10_000;

export interface ConversationSearchInput {
  userId: string;
  isGroupChannel?: boolean;
  query?: string;
  conversation_id?: string;
  include_subagents?: boolean;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

export interface ConversationReadInput {
  userId: string;
  isGroupChannel?: boolean;
  conversation_id: string;
  message_id?: string;
  direction?: "around" | "before" | "after";
  limit?: number;
  full?: boolean;
}

export interface ConversationListItem {
  id: string;
  kind: string;
  title: string | null;
  parentConversationId: string | null;
  channelType: string | null;
  messageCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ConversationSearchMatch {
  conversationId: string;
  conversationTitle: string | null;
  conversationKind: string;
  messageId: string;
  seq: number;
  role: string;
  createdAt: string;
  excerpt: string;
}

export interface ConversationReadMessage {
  id: string;
  seq: number;
  role: string;
  createdAt: string;
  text: string;
  isCompactedSummary?: boolean;
}

function fail(code: string, message: string) {
  return { ok: false as const, error: { code, message } };
}

/** Escape LIKE/ILIKE wildcard characters so user terms match literally with `ESCAPE '\'`. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function tokenizeSearchTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const raw of query.trim().split(/\s+/)) {
    const term = raw.trim();
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_SEARCH_TERMS) break;
  }
  return terms;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/**
 * Parse a UTC ISO date (`YYYY-MM-DD`) or ISO datetime string strictly.
 * Date-only `since` resolves to `00:00:00.000Z`; date-only `until` resolves to `23:59:59.999Z`.
 */
export function parseUtcDateBound(
  raw: string,
  bound: "since" | "until",
): { ok: true; date: Date } | { ok: false; message: string } {
  const value = raw.trim();
  const dateOnly = DATE_ONLY_RE.exec(value);
  if (dateOnly) {
    const year = Number(dateOnly[1]);
    const month = Number(dateOnly[2]);
    const day = Number(dateOnly[3]);
    const candidate = new Date(
      bound === "since"
        ? Date.UTC(year, month - 1, day, 0, 0, 0, 0)
        : Date.UTC(year, month - 1, day, 23, 59, 59, 999),
    );
    if (
      candidate.getUTCFullYear() !== year ||
      candidate.getUTCMonth() !== month - 1 ||
      candidate.getUTCDate() !== day
    ) {
      return { ok: false, message: `Invalid ${bound} date: "${raw}"` };
    }
    return { ok: true, date: candidate };
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value)) {
    return {
      ok: false,
      message: `Invalid ${bound} timestamp "${raw}". Use ISO-8601 UTC (e.g. "2026-12-01" or "2026-12-01T12:00:00Z").`,
    };
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    return { ok: false, message: `Invalid ${bound} timestamp: "${raw}"` };
  }
  return { ok: true, date: parsed };
}

function safeTruncate(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1))}…`;
}

function stringifyCompact(value: unknown, maxChars: number): string {
  if (typeof value === "string") return safeTruncate(value, maxChars);
  try {
    return safeTruncate(JSON.stringify(value) ?? "", maxChars);
  } catch {
    return "[unserializable]";
  }
}

/**
 * Extract compact readable text from `messages.parts_json`.
 * When `full` is `false` (default), bulky tool inputs/outputs are replaced with
 * short placeholders so searches and reads never leak raw multi-KB payloads.
 */
export function extractMessageText(
  partsJson: unknown,
  options: { full?: boolean; maxChars?: number } = {},
): string {
  const full = options.full === true;
  const maxChars =
    options.maxChars ?? (full ? CONV_READ_FULL_MAX_CHARS : CONV_READ_COMPACT_MAX_CHARS);
  if (typeof partsJson === "string") {
    return safeTruncate(partsJson, maxChars);
  }
  if (!Array.isArray(partsJson)) {
    return "";
  }
  const chunks: string[] = [];
  for (const part of partsJson) {
    if (typeof part === "string") {
      if (part.trim()) chunks.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (type === "text" && typeof rec.text === "string") {
      if (rec.text.trim()) chunks.push(rec.text);
      continue;
    }
    if (type === "reasoning" && typeof rec.text === "string") {
      if (full && rec.text.trim()) {
        chunks.push(`[reasoning] ${rec.text}`);
      }
      continue;
    }
    if (type === "tool-call") {
      const name = typeof rec.toolName === "string" ? rec.toolName : "tool";
      if (full) {
        const inputVal = rec.input !== undefined ? rec.input : rec.args;
        chunks.push(`[tool_call: ${name} ${stringifyCompact(inputVal, 1000)}]`);
      } else {
        chunks.push(`[tool_call: ${name}]`);
      }
      continue;
    }
    if (type === "tool-result") {
      const name = typeof rec.toolName === "string" ? rec.toolName : "tool";
      if (full) {
        const outputVal = rec.output !== undefined ? rec.output : rec.result;
        chunks.push(`[tool_result: ${name} ${stringifyCompact(outputVal, 2000)}]`);
      } else {
        chunks.push(`[tool_result: ${name}]`);
      }
      continue;
    }
    if (type === "file" || type === "image") {
      const label =
        typeof rec.filename === "string"
          ? rec.filename
          : typeof rec.mediaType === "string"
            ? rec.mediaType
            : type;
      chunks.push(`[${type}: ${label}]`);
    }
  }
  return safeTruncate(chunks.join("\n").trim(), maxChars);
}

/**
 * Produce a compact single-line excerpt centered around the first matching query term.
 */
export function buildMatchExcerpt(
  text: string,
  query?: string,
  maxChars = CONV_EXCERPT_MAX_CHARS,
): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat) return "";
  if (flat.length <= maxChars) return flat;

  const terms = query ? tokenizeSearchTerms(query) : [];
  const lower = flat.toLowerCase();
  let matchIndex = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) {
      matchIndex = idx;
    }
  }
  if (matchIndex === -1) {
    return `${flat.slice(0, maxChars - 1)}…`;
  }
  const half = Math.floor(maxChars / 2);
  let start = Math.max(0, matchIndex - half);
  let end = start + maxChars;
  if (end > flat.length) {
    end = flat.length;
    start = Math.max(0, end - maxChars);
  }
  const prefix = start > 0 ? "…" : "";
  const suffix = end < flat.length ? "…" : "";
  const body = flat.slice(start, end).trim();
  return `${prefix}${body}${suffix}`;
}

export function clampConversationOffset(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return 0;
  return Math.min(MAX_OFFSET, Math.max(0, Math.trunc(raw)));
}

export function clampSearchLimit(raw: number | undefined, isListMode: boolean): number {
  const def = isListMode ? CONV_LIST_DEFAULT_LIMIT : CONV_SEARCH_DEFAULT_LIMIT;
  const max = isListMode ? CONV_LIST_MAX_LIMIT : CONV_SEARCH_MAX_LIMIT;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return def;
  return Math.min(max, Math.max(1, Math.trunc(raw)));
}

export function clampReadLimit(raw?: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return CONV_READ_DEFAULT_LIMIT;
  return Math.min(CONV_READ_MAX_LIMIT, Math.max(1, Math.trunc(raw)));
}

/**
 * Search or list conversations strictly owned by `input.userId` using
 * parameterized Drizzle queries. Refuses execution in group chats.
 */
export async function searchConversations(
  input: ConversationSearchInput,
  database: Database = db,
) {
  if (input.isGroupChannel) {
    return fail(
      "group_history_forbidden",
      "Personal conversation history cannot be searched or listed in group chats.",
    );
  }

  let sinceDate: Date | undefined;
  let untilDate: Date | undefined;
  if (input.since) {
    const parsed = parseUtcDateBound(input.since, "since");
    if (!parsed.ok) return fail("validation_error", parsed.message);
    sinceDate = parsed.date;
  }
  if (input.until) {
    const parsed = parseUtcDateBound(input.until, "until");
    if (!parsed.ok) return fail("validation_error", parsed.message);
    untilDate = parsed.date;
  }
  if (sinceDate && untilDate && sinceDate.getTime() > untilDate.getTime()) {
    return fail("validation_error", "`since` must be earlier than or equal to `until`.");
  }

  const trimmedQuery = input.query?.trim() ?? "";
  const isListMode = trimmedQuery.length === 0;
  const includeSubagents = input.include_subagents ?? !isListMode;
  const limit = clampSearchLimit(input.limit, isListMode);
  const offset = clampConversationOffset(input.offset);
  const targetConversationId = input.conversation_id?.trim() || undefined;

  if (targetConversationId) {
    const [owned] = await database
      .select({ id: conversations.id })
      .from(conversations)
      .where(
        and(
          eq(conversations.id, targetConversationId),
          eq(conversations.ownerUserId, input.userId),
        ),
      )
      .limit(1);
    if (!owned) {
      return fail("not_found", "Conversation not found");
    }
  }

  if (isListMode) {
    const whereConds = [eq(conversations.ownerUserId, input.userId)];
    if (targetConversationId) {
      whereConds.push(eq(conversations.id, targetConversationId));
    }
    if (!includeSubagents) {
      whereConds.push(ne(conversations.kind, "subagent"));
    }
    if (sinceDate) {
      whereConds.push(gte(conversations.updatedAt, sinceDate));
    }
    if (untilDate) {
      whereConds.push(lte(conversations.updatedAt, untilDate));
    }

    const rows = await database
      .select({
        id: conversations.id,
        kind: conversations.kind,
        title: conversations.title,
        parentConversationId: conversations.parentConversationId,
        channelType: conversations.channelType,
        createdAt: conversations.createdAt,
        updatedAt: conversations.updatedAt,
      })
      .from(conversations)
      .where(and(...whereConds))
      .orderBy(desc(conversations.updatedAt), desc(conversations.createdAt))
      .limit(limit + 1)
      .offset(offset);

    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const countMap = new Map<string, number>();
    if (sliced.length > 0) {
      const counts = await database
        .select({
          conversationId: messages.conversationId,
          total: count(),
        })
        .from(messages)
        .where(
          and(
            inArray(
              messages.conversationId,
              sliced.map((r) => r.id),
            ),
            isNull(messages.supersededBySeq),
          ),
        )
        .groupBy(messages.conversationId);
      for (const row of counts) {
        countMap.set(row.conversationId, Number(row.total));
      }
    }

    const items: ConversationListItem[] = sliced.map((r) => ({
      id: r.id,
      kind: r.kind,
      title: r.title,
      parentConversationId: r.parentConversationId,
      channelType: r.channelType,
      messageCount: countMap.get(r.id) ?? 0,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
    }));

    return {
      ok: true as const,
      mode: "list" as const,
      count: items.length,
      offset,
      limit,
      hasMore,
      conversations: items,
    };
  }

  const terms = tokenizeSearchTerms(trimmedQuery);
  const whereConds = [
    eq(conversations.ownerUserId, input.userId),
    isNull(messages.supersededBySeq),
  ];
  if (targetConversationId) {
    whereConds.push(eq(conversations.id, targetConversationId));
  }
  if (!includeSubagents) {
    whereConds.push(ne(conversations.kind, "subagent"));
  }
  if (sinceDate) {
    whereConds.push(gte(messages.createdAt, sinceDate));
  }
  if (untilDate) {
    whereConds.push(lte(messages.createdAt, untilDate));
  }
  for (const term of terms) {
    const pattern = `%${escapeLikePattern(term)}%`;
    whereConds.push(
      or(
        sql`${messages.partsJson}::text ILIKE ${pattern} ESCAPE '\\'`,
        sql`COALESCE(${conversations.title}, '') ILIKE ${pattern} ESCAPE '\\'`,
      )!,
    );
  }

  const rows = await database
    .select({
      conversationId: conversations.id,
      conversationTitle: conversations.title,
      conversationKind: conversations.kind,
      messageId: messages.id,
      seq: messages.seq,
      role: messages.role,
      partsJson: messages.partsJson,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .innerJoin(conversations, eq(messages.conversationId, conversations.id))
    .where(and(...whereConds))
    .orderBy(desc(messages.createdAt), desc(messages.seq))
    .limit(limit + 1)
    .offset(offset);

  const hasMore = rows.length > limit;
  const sliced = hasMore ? rows.slice(0, limit) : rows;
  const matches: ConversationSearchMatch[] = sliced.map((r) => {
    const compact = extractMessageText(r.partsJson, {
      full: false,
      maxChars: 1200,
    });
    const loweredCompact = compact.toLowerCase();
    const matchedInCompact = terms.some((t) => loweredCompact.includes(t.toLowerCase()));
    const excerpt = matchedInCompact
      ? buildMatchExcerpt(compact, trimmedQuery, CONV_EXCERPT_MAX_CHARS)
      : buildMatchExcerpt(compact || (r.conversationTitle ?? ""), undefined, CONV_EXCERPT_MAX_CHARS);
    return {
      conversationId: r.conversationId,
      conversationTitle: r.conversationTitle,
      conversationKind: r.conversationKind,
      messageId: r.messageId,
      seq: r.seq,
      role: r.role,
      createdAt: r.createdAt.toISOString(),
      excerpt,
    };
  });

  return {
    ok: true as const,
    mode: "search" as const,
    query: trimmedQuery,
    count: matches.length,
    offset,
    limit,
    hasMore,
    matches,
  };
}

/**
 * Read a bounded slice of messages from an owned conversation, optionally
 * anchored on `message_id` (`around`, `before`, or `after`).
 */
export async function readConversation(
  input: ConversationReadInput,
  database: Database = db,
) {
  if (input.isGroupChannel) {
    return fail(
      "group_history_forbidden",
      "Personal conversation history cannot be read in group chats.",
    );
  }

  const conversationId = input.conversation_id.trim();
  if (!conversationId) {
    return fail("validation_error", "conversation_id is required");
  }
  const [conv] = await database
    .select({
      id: conversations.id,
      kind: conversations.kind,
      title: conversations.title,
      parentConversationId: conversations.parentConversationId,
      createdAt: conversations.createdAt,
      updatedAt: conversations.updatedAt,
    })
    .from(conversations)
    .where(
      and(
        eq(conversations.id, conversationId),
        eq(conversations.ownerUserId, input.userId),
      ),
    )
    .limit(1);
  if (!conv) {
    return fail("not_found", "Conversation not found");
  }

  const direction = input.direction ?? "around";
  const limit = clampReadLimit(input.limit);
  const full = input.full === true;
  const anchorId = input.message_id?.trim() || undefined;

  let selectedRows: Array<{
    id: string;
    seq: number;
    role: string;
    partsJson: unknown;
    isCompactedSummary: boolean;
    createdAt: Date;
  }> = [];
  let hasBefore = false;
  let hasAfter = false;

  if (!anchorId) {
    const rows = await database
      .select({
        id: messages.id,
        seq: messages.seq,
        role: messages.role,
        partsJson: messages.partsJson,
        isCompactedSummary: messages.isCompactedSummary,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.conversationId, conv.id),
          isNull(messages.supersededBySeq),
        ),
      )
      .orderBy(desc(messages.seq))
      .limit(limit + 1);
    hasBefore = rows.length > limit;
    selectedRows = (hasBefore ? rows.slice(0, limit) : rows).reverse();
  } else {
    const [anchor] = await database
      .select({
        id: messages.id,
        seq: messages.seq,
        role: messages.role,
        partsJson: messages.partsJson,
        isCompactedSummary: messages.isCompactedSummary,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(
        and(
          eq(messages.id, anchorId),
          eq(messages.conversationId, conv.id),
        ),
      )
      .limit(1);
    if (!anchor) {
      return fail("message_not_found", "Anchor message not found in this conversation");
    }

    if (direction === "before") {
      const rows = await database
        .select({
          id: messages.id,
          seq: messages.seq,
          role: messages.role,
          partsJson: messages.partsJson,
          isCompactedSummary: messages.isCompactedSummary,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conv.id),
            isNull(messages.supersededBySeq),
            lt(messages.seq, anchor.seq),
          ),
        )
        .orderBy(desc(messages.seq))
        .limit(limit + 1);
      hasBefore = rows.length > limit;
      hasAfter = true;
      selectedRows = (hasBefore ? rows.slice(0, limit) : rows).reverse();
    } else if (direction === "after") {
      const rows = await database
        .select({
          id: messages.id,
          seq: messages.seq,
          role: messages.role,
          partsJson: messages.partsJson,
          isCompactedSummary: messages.isCompactedSummary,
          createdAt: messages.createdAt,
        })
        .from(messages)
        .where(
          and(
            eq(messages.conversationId, conv.id),
            isNull(messages.supersededBySeq),
            gt(messages.seq, anchor.seq),
          ),
        )
        .orderBy(asc(messages.seq))
        .limit(limit + 1);
      hasBefore = true;
      hasAfter = rows.length > limit;
      selectedRows = hasAfter ? rows.slice(0, limit) : rows;
    } else {
      const beforeCount = Math.floor((limit - 1) / 2);
      const afterCount = limit - 1 - beforeCount;
      const beforeRows =
        beforeCount > 0
          ? await database
              .select({
                id: messages.id,
                seq: messages.seq,
                role: messages.role,
                partsJson: messages.partsJson,
                isCompactedSummary: messages.isCompactedSummary,
                createdAt: messages.createdAt,
              })
              .from(messages)
              .where(
                and(
                  eq(messages.conversationId, conv.id),
                  isNull(messages.supersededBySeq),
                  lt(messages.seq, anchor.seq),
                ),
              )
              .orderBy(desc(messages.seq))
              .limit(beforeCount + 1)
          : [];
      const afterRows =
        afterCount > 0
          ? await database
              .select({
                id: messages.id,
                seq: messages.seq,
                role: messages.role,
                partsJson: messages.partsJson,
                isCompactedSummary: messages.isCompactedSummary,
                createdAt: messages.createdAt,
              })
              .from(messages)
              .where(
                and(
                  eq(messages.conversationId, conv.id),
                  isNull(messages.supersededBySeq),
                  gt(messages.seq, anchor.seq),
                ),
              )
              .orderBy(asc(messages.seq))
              .limit(afterCount + 1)
          : [];
      hasBefore = beforeRows.length > beforeCount;
      hasAfter = afterRows.length > afterCount;
      const keptBefore = (hasBefore ? beforeRows.slice(0, beforeCount) : beforeRows).reverse();
      const keptAfter = hasAfter ? afterRows.slice(0, afterCount) : afterRows;
      selectedRows = [...keptBefore, anchor, ...keptAfter];
    }
  }

  const formatted: ConversationReadMessage[] = selectedRows.map((row) => ({
    id: row.id,
    seq: row.seq,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
    text: extractMessageText(row.partsJson, {
      full,
      maxChars: full ? CONV_READ_FULL_MAX_CHARS : CONV_READ_COMPACT_MAX_CHARS,
    }),
    ...(row.isCompactedSummary ? { isCompactedSummary: true } : {}),
  }));

  return {
    ok: true as const,
    conversation: {
      id: conv.id,
      kind: conv.kind,
      title: conv.title,
      parentConversationId: conv.parentConversationId,
      createdAt: conv.createdAt.toISOString(),
      updatedAt: conv.updatedAt.toISOString(),
    },
    ...(anchorId ? { anchorMessageId: anchorId, direction } : {}),
    full,
    count: formatted.length,
    hasBefore,
    hasAfter,
    messages: formatted,
  };
}
