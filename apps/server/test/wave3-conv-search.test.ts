import { describe, expect, it, vi } from "vitest";
import {
  buildMatchExcerpt,
  clampReadLimit,
  clampSearchLimit,
  escapeLikePattern,
  extractMessageText,
  parseUtcDateBound,
  readConversation,
  searchConversations,
  tokenizeSearchTerms,
} from "../src/agent/conversation-search.js";
import {
  callSelfConfigTool,
  isSelfConfigTool,
  searchSelfConfigTools,
} from "../src/agent/self-tools.js";
import { FROZEN_TOOL_NAMES } from "../src/agent/tools.js";
import { BUILTIN_SKILLS } from "../src/skills/registry.js";

/** Build a lightweight fake Drizzle-like query builder that records calls and resolves queued results. */
function makeFakeDb(queue: unknown[]) {
  const calls: Array<{ kind: "select" | "where" | "limit" | "offset"; args: unknown[] }> = [];
  const nextResult = () => queue.shift() ?? [];
  const makeChain = () => {
    const chain: Record<string, unknown> = {
      from: () => chain,
      innerJoin: () => chain,
      where: (...args: unknown[]) => {
        calls.push({ kind: "where", args });
        return chain;
      },
      orderBy: () => chain,
      groupBy: () => chain,
      limit: (...args: unknown[]) => {
        calls.push({ kind: "limit", args });
        return chain;
      },
      offset: (...args: unknown[]) => {
        calls.push({ kind: "offset", args });
        return chain;
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
        Promise.resolve(nextResult()).then(resolve, reject),
    };
    return chain;
  };
  return {
    db: {
      select: (...args: unknown[]) => {
        calls.push({ kind: "select", args });
        return makeChain();
      },
    } as never,
    calls,
  };
}

describe("wave3 conversation_search & conversation_read pure helpers", () => {
  it("keeps Step 0 frozen tool list unchanged and registers deferred self-tools", () => {
    expect(FROZEN_TOOL_NAMES).not.toContain("conversation_search");
    expect(FROZEN_TOOL_NAMES).not.toContain("conversation_read");
    expect(isSelfConfigTool("ovo_conversation_search")).toBe(true);
    expect(isSelfConfigTool("ovo_conversation_read")).toBe(true);
    expect(searchSelfConfigTools("conversation").map((t) => t.name)).toEqual(
      expect.arrayContaining(["ovo_conversation_search", "ovo_conversation_read"]),
    );
    const selfSkill = BUILTIN_SKILLS.find((s) => s.id === "self-config");
    expect(selfSkill?.content).toContain("ovo_conversation_search");
    expect(selfSkill?.content).toContain("ovo_conversation_read");
  });

  it("escapes LIKE wildcards, tokenizes terms, and parses UTC date bounds strictly", () => {
    expect(escapeLikePattern("100%_done\\ok")).toBe("100\\%\\_done\\\\ok");
    expect(tokenizeSearchTerms("  deploy  API  deploy  prod ")).toEqual(["deploy", "API", "prod"]);

    const since = parseUtcDateBound("2026-12-01", "since");
    expect(since.ok).toBe(true);
    if (since.ok) expect(since.date.toISOString()).toBe("2026-12-01T00:00:00.000Z");

    const until = parseUtcDateBound("2026-12-31", "until");
    expect(until.ok).toBe(true);
    if (until.ok) expect(until.date.toISOString()).toBe("2026-12-31T23:59:59.999Z");

    expect(parseUtcDateBound("2026-02-31", "since").ok).toBe(false);
    expect(parseUtcDateBound("yesterday", "until").ok).toBe(false);
  });

  it("clamps search/list/read limits and extracts compact vs full message text safely", () => {
    expect(clampSearchLimit(undefined, false)).toBe(5);
    expect(clampSearchLimit(999, false)).toBe(20);
    expect(clampSearchLimit(undefined, true)).toBe(20);
    expect(clampSearchLimit(999, true)).toBe(100);
    expect(clampReadLimit(undefined)).toBe(7);
    expect(clampReadLimit(999)).toBe(50);

    const parts = [
      { type: "reasoning", text: "secret scratchpad thought" },
      { type: "text", text: "Checked the deployment logs." },
      { type: "tool-call", toolName: "exec", input: { command: "echo hi" } },
      { type: "tool-result", toolName: "exec", output: { stdout: "HUGE_PAYLOAD".repeat(50) } },
      { type: "file", filename: "report.pdf", mediaType: "application/pdf" },
    ];
    const compact = extractMessageText(parts, { full: false });
    expect(compact).toContain("Checked the deployment logs.");
    expect(compact).toContain("[tool_call: exec]");
    expect(compact).toContain("[tool_result: exec]");
    expect(compact).toContain("[file: report.pdf]");
    expect(compact).not.toContain("secret scratchpad thought");
    expect(compact).not.toContain("HUGE_PAYLOAD");

    const full = extractMessageText(parts, { full: true });
    expect(full).toContain("[reasoning] secret scratchpad thought");
    expect(full).toContain("echo hi");
    expect(full).toContain("HUGE_PAYLOAD");

    const longText = `${"prefix ".repeat(30)}NEEDLE_TOKEN${" suffix".repeat(30)}`;
    const excerpt = buildMatchExcerpt(longText, "needle_token", 80);
    expect(excerpt).toContain("NEEDLE_TOKEN");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });
});

describe("wave3 conversation_search & conversation_read runtime guards", () => {
  it("refuses personal conversation search/read in group chats (both direct and via callSelfConfigTool)", async () => {
    const s = await searchConversations({ userId: "u1", isGroupChannel: true, query: "secret" });
    expect(s).toEqual({
      ok: false,
      error: {
        code: "group_history_forbidden",
        message: "Personal conversation history cannot be searched or listed in group chats.",
      },
    });
    const r = await readConversation({ userId: "u1", isGroupChannel: true, conversation_id: "c1" });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.code).toBe("group_history_forbidden");

    const viaSelf = (await callSelfConfigTool(
      "u1",
      "ovo_conversation_search",
      { query: "secret" },
      undefined,
      { isGroupChannel: true },
    )) as { ok: boolean; error: { code: string } };
    expect(viaSelf.ok).toBe(false);
    expect(viaSelf.error.code).toBe("group_history_forbidden");
  });

  it("rejects reversed date ranges and lists newest conversations with limit+1 hasMore and message counts", async () => {
    const badRange = await searchConversations({
      userId: "u1",
      since: "2026-12-10",
      until: "2026-12-01",
    });
    expect(badRange.ok).toBe(false);
    if (!badRange.ok) expect(badRange.error.code).toBe("validation_error");

    const t1 = new Date("2026-12-20T10:00:00Z");
    const t2 = new Date("2026-12-19T10:00:00Z");
    const { db, calls } = makeFakeDb([
      [
        { id: "c1", kind: "main", title: "Main", parentConversationId: null, channelType: "web", createdAt: t1, updatedAt: t1 },
        { id: "c2", kind: "side_quest", title: "Side", parentConversationId: "c1", channelType: "web", createdAt: t2, updatedAt: t2 },
        { id: "c3", kind: "main", title: "Extra", parentConversationId: null, channelType: "web", createdAt: t2, updatedAt: t2 },
      ],
      [{ conversationId: "c1", total: 12 }],
    ]);
    const res = await searchConversations({ userId: "u1", limit: 2 }, db);
    expect(res.ok).toBe(true);
    if (res.ok && res.mode === "list") {
      expect(res.hasMore).toBe(true);
      expect(res.count).toBe(2);
      expect(res.conversations[0]).toMatchObject({ id: "c1", messageCount: 12 });
      expect(res.conversations[1]).toMatchObject({ id: "c2", messageCount: 0 });
    }
    expect(calls.some((c) => c.kind === "limit" && c.args[0] === 3)).toBe(true);
  });

  it("returns compact search snippets and hides non-owned conversations as not_found", async () => {
    const now = new Date("2026-12-25T12:00:00Z");
    const searchFake = makeFakeDb([
      [
        {
          conversationId: "c-sub",
          conversationTitle: "Subtask",
          conversationKind: "subagent",
          messageId: "m-9",
          seq: 9,
          role: "assistant",
          partsJson: [
            { type: "text", text: "Rotated the webhook secret cleanly." },
            { type: "tool-result", toolName: "exec", output: "RAW_SECRET_DUMP" },
          ],
          createdAt: now,
        },
      ],
    ]);
    const found = await searchConversations({ userId: "u1", query: "webhook" }, searchFake.db);
    expect(found.ok).toBe(true);
    if (found.ok && found.mode === "search") {
      expect(found.count).toBe(1);
      expect(found.hasMore).toBe(false);
      expect(found.matches[0]?.excerpt).toContain("webhook secret");
      expect(found.matches[0]?.excerpt).not.toContain("RAW_SECRET_DUMP");
    }

    const notOwnedSearch = makeFakeDb([[]]);
    const deniedSearch = await searchConversations(
      { userId: "u2", conversation_id: "c-u1-only", query: "hi" },
      notOwnedSearch.db,
    );
    expect(deniedSearch).toEqual({
      ok: false,
      error: { code: "not_found", message: "Conversation not found" },
    });

    const notOwnedRead = makeFakeDb([[]]);
    const deniedRead = await readConversation(
      { userId: "u2", conversation_id: "c-u1-only" },
      notOwnedRead.db,
    );
    expect(deniedRead).toEqual({
      ok: false,
      error: { code: "not_found", message: "Conversation not found" },
    });
  });

  it("reads an owned conversation around an anchor message with accurate hasBefore/hasAfter and compact tool masking", async () => {
    const base = new Date("2026-12-25T10:00:00Z");
    const fake = makeFakeDb([
      [{ id: "c1", kind: "main", title: "Demo", parentConversationId: null, createdAt: base, updatedAt: base }],
      [{ id: "m5", seq: 5, role: "assistant", partsJson: [{ type: "text", text: "anchor" }], isCompactedSummary: false, createdAt: base }],
      // beforeRows (desc order, beforeCount=1, limit=2 -> returns 2 so hasBefore=true)
      [
        { id: "m4", seq: 4, role: "tool", partsJson: [{ type: "tool-result", toolName: "grep", output: "GIANT_RAW" }], isCompactedSummary: false, createdAt: base },
        { id: "m3", seq: 3, role: "user", partsJson: [{ type: "text", text: "older" }], isCompactedSummary: false, createdAt: base },
      ],
      // afterRows (asc order, afterCount=1 -> returns 1 so hasAfter=false)
      [
        { id: "m6", seq: 6, role: "user", partsJson: [{ type: "text", text: "next" }], isCompactedSummary: false, createdAt: base },
      ],
    ]);

    const res = await readConversation(
      { userId: "u1", conversation_id: "c1", message_id: "m5", direction: "around", limit: 3 },
      fake.db,
    );
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.hasBefore).toBe(true);
      expect(res.hasAfter).toBe(false);
      expect(res.messages.map((m) => m.id)).toEqual(["m4", "m5", "m6"]);
      expect(res.messages[0]?.text).toBe("[tool_result: grep]");
      expect(res.messages[0]?.text).not.toContain("GIANT_RAW");
    }

    // Strict Zod validation rejects unknown args via self-tools wrapper.
    vi.restoreAllMocks();
    const badArgs = (await callSelfConfigTool("u1", "ovo_conversation_read", {
      conversation_id: "c1",
      bogus: true,
    })) as { ok: boolean; error: { code: string } };
    expect(badArgs.ok).toBe(false);
    expect(badArgs.error.code).toBe("validation_error");
  });
});
