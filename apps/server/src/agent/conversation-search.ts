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
  type SQL,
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

const READ_MSG_COLUMNS = {
  id: messages.id,
  seq: messages.seq,
  role: messages.role,
  partsJson: messages.partsJson,
  isCompactedSummary: messages.isCompactedSummary,
  createdAt: messages.createdAt,
};

type RawReadMessage = {
  id: string;
  seq: number;
  role: string;
  partsJson: unknown;
  isCompactedSummary: boolean;
  createdAt: Date;
};

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATETIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i;

const fail = (code: string, message: string) => ({ ok: false as const, error: { code, message } });

const clampInt = (raw: number | undefined, fallback: number, min: number, max: number) =>
  typeof raw === "number" && Number.isFinite(raw) ? Math.min(max, Math.max(min, Math.trunc(raw))) : fallback;

const truncate = (text: string, maxChars: number) =>
  text.length <= maxChars ? text : `${text.slice(0, Math.max(0, maxChars - 1))}…`;

const slicePage = <T>(rows: T[], limit: number) => ({
  hasMore: rows.length > limit,
  items: rows.length > limit ? rows.slice(0, limit) : rows,
});

function stringifyCompact(value: unknown, maxChars: number): string {
  if (typeof value === "string") return truncate(value, maxChars);
  try {
    return truncate(JSON.stringify(value) ?? "", maxChars);
  } catch {
    return "[unserializable]";
  }
}

/** Escape LIKE/ILIKE wildcard characters so user terms match literally with `ESCAPE '\'`. */
export const escapeLikePattern = (value: string): string =>
  value.replace(/[\\%_]/g, (ch) => `\\${ch}`);

export function tokenizeSearchTerms(query: string): string[] {
  const seen = new Set<string>();
  const terms: string[] = [];
  for (const term of query.trim().split(/\s+/)) {
    const key = term.toLowerCase();
    if (!term || seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= MAX_SEARCH_TERMS) break;
  }
  return terms;
}

/**
 * Parse a UTC ISO date (`YYYY-MM-DD`) or ISO datetime string strictly.
 * Date-only `since` -> `00:00:00.000Z`; date-only `until` -> `23:59:59.999Z`.
 */
export function parseUtcDateBound(
  raw: string,
  bound: "since" | "until",
): { ok: true; date: Date } | { ok: false; message: string } {
  const value = raw.trim();
  const m = DATE_ONLY_RE.exec(value);
  if (m) {
    const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const date = new Date(
      bound === "since" ? Date.UTC(y, mo - 1, d, 0, 0, 0, 0) : Date.UTC(y, mo - 1, d, 23, 59, 59, 999),
    );
    if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) {
      return { ok: false, message: `Invalid ${bound} date: "${raw}"` };
    }
    return { ok: true, date };
  }
  if (!ISO_DATETIME_RE.test(value)) {
    return {
      ok: false,
      message: `Invalid ${bound} timestamp "${raw}". Use ISO-8601 UTC (e.g. "2026-12-01" or "2026-12-01T12:00:00Z").`,
    };
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? { ok: false, message: `Invalid ${bound} timestamp: "${raw}"` }
    : { ok: true, date };
}

/**
 * Extract readable text from `messages.parts_json`.
 * When `full` is `false`, bulky tool payloads and reasoning are omitted/masked.
 */
export function extractMessageText(
  partsJson: unknown,
  options: { full?: boolean; maxChars?: number } = {},
): string {
  const full = options.full === true;
  const maxChars = options.maxChars ?? (full ? CONV_READ_FULL_MAX_CHARS : CONV_READ_COMPACT_MAX_CHARS);
  if (typeof partsJson === "string") return truncate(partsJson, maxChars);
  if (!Array.isArray(partsJson)) return "";

  const chunks: string[] = [];
  for (const part of partsJson) {
    if (typeof part === "string") {
      if (part.trim()) chunks.push(part);
      continue;
    }
    if (!part || typeof part !== "object") continue;
    const rec = part as Record<string, unknown>;
    const type = typeof rec.type === "string" ? rec.type : "";
    if (type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      chunks.push(rec.text);
    } else if (type === "reasoning" && full && typeof rec.text === "string" && rec.text.trim()) {
      chunks.push(`[reasoning] ${rec.text}`);
    } else if (type === "tool-call" || type === "tool-result") {
      const name = typeof rec.toolName === "string" ? rec.toolName : "tool";
      const isCall = type === "tool-call";
      const tag = isCall ? "tool_call" : "tool_result";
      const payload = isCall ? (rec.input ?? rec.args) : (rec.output ?? rec.result);
      chunks.push(full ? `[${tag}: ${name} ${stringifyCompact(payload, isCall ? 1000 : 2000)}]` : `[${tag}: ${name}]`);
    } else if (type === "file" || type === "image") {
      const label =
        typeof rec.filename === "string" ? rec.filename : typeof rec.mediaType === "string" ? rec.mediaType : type;
      chunks.push(`[${type}: ${label}]`);
    }
  }
  return truncate(chunks.join("\n").trim(), maxChars);
}

/** Produce a single-line excerpt centered around the first matching query term. */
export function buildMatchExcerpt(
  text: string,
  query?: string,
  maxChars = CONV_EXCERPT_MAX_CHARS,
): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (!flat || flat.length <= maxChars) return flat;

  const lower = flat.toLowerCase();
  let matchIndex = -1;
  for (const term of query ? tokenizeSearchTerms(query) : []) {
    const idx = lower.indexOf(term.toLowerCase());
    if (idx !== -1 && (matchIndex === -1 || idx < matchIndex)) matchIndex = idx;
  }
  if (matchIndex === -1) return `${flat.slice(0, maxChars - 1)}…`;

  const startRaw = Math.max(0, matchIndex - Math.floor(maxChars / 2));
  const end = Math.min(flat.length, startRaw + maxChars);
  const start = Math.max(0, end - maxChars);
  return `${start > 0 ? "…" : ""}${flat.slice(start, end).trim()}${end < flat.length ? "…" : ""}`;
}

export const clampConversationOffset = (raw?: number): number => clampInt(raw, 0, 0, MAX_OFFSET);

export const clampSearchLimit = (raw: number | undefined, isListMode: boolean): number =>
  clampInt(
    raw,
    isListMode ? CONV_LIST_DEFAULT_LIMIT : CONV_SEARCH_DEFAULT_LIMIT,
    1,
    isListMode ? CONV_LIST_MAX_LIMIT : CONV_SEARCH_MAX_LIMIT,
  );

export const clampReadLimit = (raw?: number): number =>
  clampInt(raw, CONV_READ_DEFAULT_LIMIT, 1, CONV_READ_MAX_LIMIT);

function fetchMessageSlice(
  database: Database,
  conversationId: string,
  direction: "before" | "after" | "latest",
  limit: number,
  anchorSeq?: number,
): Promise<RawReadMessage[]> {
  const conds: SQL[] = [eq(messages.conversationId, conversationId), isNull(messages.supersededBySeq)];
  if (direction === "before" && anchorSeq !== undefined) conds.push(lt(messages.seq, anchorSeq));
  if (direction === "after" && anchorSeq !== undefined) conds.push(gt(messages.seq, anchorSeq));
  const order = direction === "after" ? asc(messages.seq) : desc(messages.seq);
  return database.select(READ_MSG_COLUMNS).from(messages).where(and(...conds)).orderBy(order).limit(limit + 1);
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
    return fail("group_history_forbidden", "Personal conversation history cannot be searched or listed in group chats.");
  }

  let sinceDate: Date | undefined;
  let untilDate: Date | undefined;
  for (const bound of ["since", "until"] as const) {
    const raw = input[bound];
    if (!raw) continue;
    const parsed = parseUtcDateBound(raw, bound);
    if (!parsed.ok) return fail("validation_error", parsed.message);
    if (bound === "since") sinceDate = parsed.date;
    else untilDate = parsed.date;
  }
  if (sinceDate && untilDate && sinceDate.getTime() > untilDate.getTime()) {
    return fail("validation_error", "`since` must be earlier than or equal to `until`.");
  }

  const trimmedQuery = input.query?.trim() ?? "";
  const isListMode = trimmedQuery.length === 0;
  const includeSubagents = input.include_subagents ?? !isListMode;
  const limit = clampSearchLimit(input.limit, isListMode);
  const offset = clampConversationOffset(input.offset);
  const targetId = input.conversation_id?.trim() || undefined;

  if (targetId) {
    const [owned] = await database
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.id, targetId), eq(conversations.ownerUserId, input.userId)))
      .limit(1);
    if (!owned) return fail("not_found", "Conversation not found");
  }

  const dateCol = isListMode ? conversations.updatedAt : messages.createdAt;
  const whereConds: SQL[] = [eq(conversations.ownerUserId, input.userId)];
  if (targetId) whereConds.push(eq(conversations.id, targetId));
  if (!includeSubagents) whereConds.push(ne(conversations.kind, "subagent"));
  if (sinceDate) whereConds.push(gte(dateCol, sinceDate));
  if (untilDate) whereConds.push(lte(dateCol, untilDate));

  if (isListMode) {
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

    const { hasMore, items: sliced } = slicePage(rows, limit);
    const countMap = new Map<string, number>();
    if (sliced.length > 0) {
      const counts = await database
        .select({ conversationId: messages.conversationId, total: count() })
        .from(messages)
        .where(and(inArray(messages.conversationId, sliced.map((r) => r.id)), isNull(messages.supersededBySeq)))
        .groupBy(messages.conversationId);
      for (const row of counts) countMap.set(row.conversationId, Number(row.total));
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
    return { ok: true as const, mode: "list" as const, count: items.length, offset, limit, hasMore, conversations: items };
  }

  const terms = tokenizeSearchTerms(trimmedQuery);
  whereConds.push(isNull(messages.supersededBySeq));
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

  const { hasMore, items: sliced } = slicePage(rows, limit);
  const matches: ConversationSearchMatch[] = sliced.map((r) => {
    const compact = extractMessageText(r.partsJson, { full: false, maxChars: 1200 });
    const lower = compact.toLowerCase();
    const matched = terms.some((t) => lower.includes(t.toLowerCase()));
    return {
      conversationId: r.conversationId,
      conversationTitle: r.conversationTitle,
      conversationKind: r.conversationKind,
      messageId: r.messageId,
      seq: r.seq,
      role: r.role,
      createdAt: r.createdAt.toISOString(),
      excerpt: matched
        ? buildMatchExcerpt(compact, trimmedQuery)
        : buildMatchExcerpt(compact || (r.conversationTitle ?? "")),
    };
  });
  return { ok: true as const, mode: "search" as const, query: trimmedQuery, count: matches.length, offset, limit, hasMore, matches };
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
    return fail("group_history_forbidden", "Personal conversation history cannot be read in group chats.");
  }

  const conversationId = input.conversation_id.trim();
  if (!conversationId) return fail("validation_error", "conversation_id is required");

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
    .where(and(eq(conversations.id, conversationId), eq(conversations.ownerUserId, input.userId)))
    .limit(1);
  if (!conv) return fail("not_found", "Conversation not found");

  const direction = input.direction ?? "around";
  const limit = clampReadLimit(input.limit);
  const full = input.full === true;
  const anchorId = input.message_id?.trim() || undefined;

  let selectedRows: RawReadMessage[];
  let hasBefore = false;
  let hasAfter = false;

  if (!anchorId) {
    const page = slicePage(await fetchMessageSlice(database, conv.id, "latest", limit), limit);
    hasBefore = page.hasMore;
    selectedRows = page.items.reverse();
  } else {
    const [anchor] = await database
      .select(READ_MSG_COLUMNS)
      .from(messages)
      .where(and(eq(messages.id, anchorId), eq(messages.conversationId, conv.id)))
      .limit(1);
    if (!anchor) return fail("message_not_found", "Anchor message not found in this conversation");

    if (direction === "before") {
      const page = slicePage(await fetchMessageSlice(database, conv.id, "before", limit, anchor.seq), limit);
      hasBefore = page.hasMore;
      hasAfter = true;
      selectedRows = page.items.reverse();
    } else if (direction === "after") {
      const page = slicePage(await fetchMessageSlice(database, conv.id, "after", limit, anchor.seq), limit);
      hasBefore = true;
      hasAfter = page.hasMore;
      selectedRows = page.items;
    } else {
      const beforeCount = Math.floor((limit - 1) / 2);
      const afterCount = limit - 1 - beforeCount;
      const [beforeRows, afterRows] = await Promise.all([
        beforeCount > 0 ? fetchMessageSlice(database, conv.id, "before", beforeCount, anchor.seq) : [],
        afterCount > 0 ? fetchMessageSlice(database, conv.id, "after", afterCount, anchor.seq) : [],
      ]);
      const beforePage = slicePage(beforeRows, beforeCount);
      const afterPage = slicePage(afterRows, afterCount);
      hasBefore = beforePage.hasMore;
      hasAfter = afterPage.hasMore;
      selectedRows = [...beforePage.items.reverse(), anchor, ...afterPage.items];
    }
  }

  const maxChars = full ? CONV_READ_FULL_MAX_CHARS : CONV_READ_COMPACT_MAX_CHARS;
  const formatted: ConversationReadMessage[] = selectedRows.map((row) => ({
    id: row.id,
    seq: row.seq,
    role: row.role,
    createdAt: row.createdAt.toISOString(),
    text: extractMessageText(row.partsJson, { full, maxChars }),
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
