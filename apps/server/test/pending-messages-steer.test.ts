import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

type PendingRow = {
  id: string;
  conversationId: string;
  runId: string | null;
  userId: string;
  content: string;
  attachmentsJson: Array<{
    storageKey: string;
    filename: string;
    mimeType: string;
    sizeBytes: number;
  }>;
  modelJson: null;
  steer: boolean;
  interrupt: boolean;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

const state = vi.hoisted(() => ({
  pending: [] as PendingRow[],
  conversations: new Map<string, { id: string; ownerUserId: string; kind: string; permissionMode: string; lastUsedModelJson: null }>(),
  activeRun: null as null | { id: string; status: string },
  appendedMessages: [] as Array<{ role: string; partsJson: unknown[]; userId: string }>,
  enqueuedRuns: 0,
  idSeq: 0,
}));

vi.mock("../src/auth/context.js", () => ({
  resolveRequestUser: async () => ({
    id: "u1",
    email: "u1@example.com",
    name: "User 1",
    image: null,
  }),
}));

vi.mock("../src/db/conversation-repo.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/conversation-repo.js")>();
  return {
    ...actual,
    findConversationForUser: async (id: string, userId: string) => {
      const conv = state.conversations.get(id);
      return conv && conv.ownerUserId === userId ? (conv as never) : null;
    },
    findConversationById: async (id: string) => {
      return (state.conversations.get(id) as never) ?? null;
    },
    findActiveRun: async () => state.activeRun as never,
    appendMessagesInTx: async (_tx: unknown, _id: string, items: typeof state.appendedMessages) => items.map(input => {
      state.appendedMessages.push(input);
      return { id: `msg-${++state.idSeq}`, seq: state.idSeq, ...input };
    }),
    appendMessage: async (input: { role: string; partsJson: unknown[]; userId: string }) => {
      state.appendedMessages.push(input);
      state.idSeq += 1;
      return { id: `msg-${state.idSeq}`, seq: state.idSeq, ...input } as never;
    },
  };
});

vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();

  const getTableName = (table: unknown): string =>
    String(
      (table as { [key: symbol]: unknown })[Symbol.for("drizzle:Name")] ??
        (table as { _?: { name?: string } })?._?.name ??
        "",
    );

  const parseFilters = async (node: unknown): Promise<{
    convId?: string;
    userId?: string;
    id?: string;
    ids?: string[];
    status?: string;
    steer?: boolean;
  }> => {
    const out: {
      convId?: string;
      userId?: string;
      id?: string;
      ids?: string[];
      status?: string;
      steer?: boolean;
    } = {};
    if (!node) return out;
    const { PgDialect } = await import("drizzle-orm/pg-core");
    const { sql, params } = new PgDialect().sqlToQuery(node as never);
    const eqRe = /"([^"]+)"\s*=\s*\$(\d+)/g;
    for (const match of sql.matchAll(eqRe)) {
      const col = match[1];
      const val = params[Number(match[2]) - 1];
      if (col === "conversation_id") out.convId = String(val);
      if (col === "user_id" || col === "owner_user_id") out.userId = String(val);
      if (col === "id") out.id = String(val);
      if (col === "status") out.status = String(val);
      if (col === "steer") out.steer = Boolean(val);
    }
    const inRe = /"id"\s+in\s*\(([^)]+)\)/i;
    const inMatch = inRe.exec(sql);
    if (inMatch) {
      out.ids = [...inMatch[1]!.matchAll(/\$(\d+)/g)].map((m) => String(params[Number(m[1]) - 1]));
    }
    return out;
  };

  const mockDb = {
    ...actual.db,
    select: () => ({
      from: (table: unknown) => {
        const tblName = getTableName(table);
        return {
          leftJoin: (_table: unknown, on: unknown) => ({
            where: (cond: unknown) => ({
              orderBy: async () => {
                const { id, userId } = await parseFilters(cond);
                const conv = id && state.conversations.get(id);
                if (!conv || conv.ownerUserId !== userId) return [];
                const filter = await parseFilters(on);
                const items = state.pending
                  .filter(row => conv.kind !== "channel_mirror" && row.conversationId === id &&
                    row.userId === filter.userId && row.status === filter.status)
                  .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
                return items.length ? items.map(item => ({ item })) : [{ item: null }];
              },
            }),
          }),
          where: (cond: unknown) => {
            const runSelect = async () => {
              const f = await parseFilters(cond);
              if (tblName === "agent_runs") return state.activeRun ? [state.activeRun] : [];
              if (tblName === "conversations") {
                const conv = f.id ? state.conversations.get(f.id) : undefined;
                return conv ? [conv] : [];
              }
              return state.pending
                .filter((row) =>
                  (f.id === undefined || row.id === f.id) &&
                  (f.ids === undefined || f.ids.includes(row.id)) &&
                  (f.convId === undefined || row.conversationId === f.convId) &&
                  (f.userId === undefined || row.userId === f.userId) &&
                  (f.status === undefined || row.status === f.status) &&
                  (f.steer === undefined || row.steer === f.steer),
                )
                .sort((a, b) => a.id.localeCompare(b.id));
            };
            const chain = {
              limit: () => chain,
              orderBy: () => chain,
              for: () => runSelect(),
              then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
                runSelect().then(resolve, reject),
            };
            return chain;
          },
        };
      },
    }),
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown>) => {
        const tblName = getTableName(table);
        if (tblName === "agent_runs" || "triggerSource" in vals) {
          state.enqueuedRuns += 1;
          const id = String(vals.id);
          state.activeRun = { id, status: "queued" };
          return {
            returning: async () => [{ id }],
            onConflictDoUpdate: async () => undefined,
          };
        }
        if ("steer" in vals) {
          state.idSeq += 1;
          const now = new Date(Date.now() + state.idSeq * 10);
          const row: PendingRow = {
            id: `pend-${state.idSeq}`,
            conversationId: String(vals.conversationId),
            runId: (vals.runId as string | null) ?? null,
            userId: String(vals.userId),
            content: String(vals.content ?? ""),
            attachmentsJson: (vals.attachmentsJson as PendingRow["attachmentsJson"]) ?? [],
            modelJson: null,
            steer: Boolean(vals.steer),
            interrupt: Boolean(vals.interrupt),
            status: "pending",
            createdAt: now,
            updatedAt: now,
          };
          state.pending.push(row);
          return {
            returning: async () => [row],
          };
        }
        return {
          returning: async () => [{ id: `row-${++state.idSeq}` }],
          onConflictDoUpdate: async () => undefined,
        };
      },
    }),
    update: () => ({
      set: (vals: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          const apply = async () => {
            const f = await parseFilters(cond);
            const matched: PendingRow[] = [];
            for (const row of state.pending) {
              if (f.id !== undefined && row.id !== f.id) continue;
              if (f.ids !== undefined && !f.ids.includes(row.id)) continue;
              if (f.convId !== undefined && row.conversationId !== f.convId) continue;
              if (f.userId !== undefined && row.userId !== f.userId) continue;
              if (f.status !== undefined && row.status !== f.status) continue;
              if (f.steer !== undefined && row.steer !== f.steer) continue;
              if (vals.content !== undefined) row.content = String(vals.content);
              if (vals.steer !== undefined) row.steer = Boolean(vals.steer);
              if (vals.status !== undefined) row.status = String(vals.status);
              row.updatedAt = new Date();
              matched.push(row);
            }
            return matched;
          };
          return {
            returning: () => apply(),
            then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
              apply().then(resolve, reject),
          };
        },
      }),
    }),
    delete: () => ({
      where: (cond: unknown) => ({
        returning: async () => {
          const f = await parseFilters(cond);
          const removed: Array<{ id: string }> = [];
          state.pending = state.pending.filter((row) => {
            const match =
              (f.id === undefined || row.id === f.id) &&
              (f.convId === undefined || row.conversationId === f.convId) &&
              (f.userId === undefined || row.userId === f.userId) &&
              (f.status === undefined || row.status === f.status);
            if (match) {
              removed.push({ id: row.id });
              return false;
            }
            return true;
          });
          return removed;
        },
      }),
    }),
    transaction: async <T>(fn: (tx: typeof mockDb) => Promise<T>): Promise<T> => {
      const snapshot = structuredClone(state.pending);
      try {
        return await fn(mockDb);
      } catch (err) {
        state.pending = snapshot;
        throw err;
      }
    },
  };

  return {
    ...actual,
    db: mockDb,
  };
});

import {
  dispatchUserMessage,
  sortPendingMessageRows,
  startApprovalResumeRun,
  startRestartResumeRun,
} from "../src/agent/runtime.js";
import { handoffPending } from "../src/agent/pending-delivery.js";
import { conversationRoutes } from "../src/routes/conversations.js";
import { handleRouteError } from "../src/routes/helpers.js";

const app = new Hono();
app.onError((err, c) => handleRouteError(c, err));
app.route("/", conversationRoutes);

describe("pending messages queue & mid-run steering", () => {
  beforeEach(() => {
    state.pending = [];
    state.conversations = new Map([
      ["c1", { id: "c1", ownerUserId: "u1", kind: "main", permissionMode: "build", lastUsedModelJson: null }],
      ["mirror-1", { id: "mirror-1", ownerUserId: "u1", kind: "channel_mirror", permissionMode: "plan", lastUsedModelJson: null }],
    ]);
    state.activeRun = null;
    state.appendedMessages = [];
    state.enqueuedRuns = 0;
    state.idSeq = 0;
  });

  it("starts only one run when two sends reach the same idle conversation together", async () => {
    const messages = ["first", "second"];
    const results = await Promise.all(messages.map(content =>
      dispatchUserMessage({ conversationId: "c1", userId: "u1", content })));
    expect(state.enqueuedRuns).toBe(1);
    expect(results.map(r => r.queued).sort()).toEqual([false, true]);
    expect(results[0]!.runId).toBe(results[1]!.runId);
    expect(state.pending).toMatchObject([{ runId: results[0]!.runId, content: messages[results.findIndex(r => r.queued)] }]);
    expect(state.appendedMessages).toMatchObject([{ role: "user", partsJson: [
      { type: "text", text: messages[results.findIndex(r => !r.queued)] },
    ] }]);
  });

  it("keeps a single successor if approval and restart recovery race", async () => {
    const owner = { conversationId: "c1", userId: "u1" };
    const [approval, restart] = await Promise.all([
      startApprovalResumeRun(owner),
      startRestartResumeRun({ ...owner, triggerSource: "web" }),
    ]);
    expect(approval).toBe(restart);
    expect(state.activeRun?.id).toBe(approval);
    expect(state.enqueuedRuns).toBe(1);
  });

  it("queues multiple messages separately without appending to messages yet", async () => {
    state.activeRun = { id: "run-active", status: "running" };
    const r1 = await dispatchUserMessage({
      conversationId: "c1",
      userId: "u1",
      content: "First follow-up",
    });
    const r2 = await dispatchUserMessage({
      conversationId: "c1",
      userId: "u1",
      content: "Second follow-up",
      steer: true,
    });
    expect(r1).toEqual({ runId: "run-active", messageId: "pend-1", queued: true });
    expect(r2).toEqual({ runId: "run-active", messageId: "pend-2", queued: true });
    expect(state.pending).toHaveLength(2);
    expect(state.pending.map((p) => p.content)).toEqual([
      "First follow-up",
      "Second follow-up",
    ]);
    expect(state.appendedMessages).toHaveLength(0);
  });

  it("distinguishes an empty queue from a conversation owned by another user", async () => {
    const url = "/api/conversations/c1/pending-messages";
    const empty = await app.request(url);
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ items: [] });
    state.conversations.get("c1")!.ownerUserId = "u2";
    expect((await app.request(url)).status).toBe(404);
  });

  it("supports GET, PATCH (edit & steer), DELETE routes and enforces validation/404", async () => {
    state.activeRun = { id: "run-active", status: "running" };
    await app.request("/api/conversations/c1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Alpha" }),
    });
    const send2 = await app.request("/api/conversations/c1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Beta" }),
    });
    expect(await send2.json()).toMatchObject({ runId: "run-active", queued: true });

    const listRes = await app.request("/api/conversations/c1/pending-messages");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{ id: string; content: string; steer: boolean }>;
    };
    expect(listBody.items.map((i) => i.content)).toEqual(["Alpha", "Beta"]);

    // Mirror returns empty list cleanly
    const mirrorList = await app.request("/api/conversations/mirror-1/pending-messages");
    expect(mirrorList.status).toBe(200);
    expect(await mirrorList.json()).toEqual({ items: [] });

    // Empty body / whitespace content rejected
    const badPatch = await app.request(`/api/conversations/c1/pending-messages/${listBody.items[0]!.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "   " }),
    });
    expect(badPatch.status).toBe(400);

    // Edit content + toggle steer
    const patchRes = await app.request(`/api/conversations/c1/pending-messages/${listBody.items[1]!.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "Beta edited", steer: true }),
    });
    expect(patchRes.status).toBe(200);
    expect(await patchRes.json()).toMatchObject({
      item: { id: listBody.items[1]!.id, content: "Beta edited", steer: true },
    });

    // Claiming steered rows returns only steer=true and leaves Alpha pending
    const delivery = await handoffPending("c1", "run-active");
    const claimed = delivery!.rows;
    expect(delivery?.messages[0]?.partsJson).toEqual([{ type: "text", text: "Beta edited" }]);
    expect(claimed.map((r) => r.content)).toEqual(["Beta edited"]);
    expect(state.pending.find((r) => r.id === listBody.items[0]!.id)?.status).toBe("pending");

    // Deleting already-delivered row returns 404
    const delDelivered = await app.request(`/api/conversations/c1/pending-messages/${listBody.items[1]!.id}`, {
      method: "DELETE",
    });
    expect(delDelivered.status).toBe(404);

    // Deleting pending row succeeds
    const delPending = await app.request(`/api/conversations/c1/pending-messages/${listBody.items[0]!.id}`, {
      method: "DELETE",
    });
    expect(delPending.status).toBe(200);
    expect(await delPending.json()).toEqual({ ok: true });
    expect(state.pending.filter((r) => r.status === "pending")).toHaveLength(0);
  });

  it("sorts claimed rows deterministically by createdAt ASC then id ASC", () => {
    const t1 = new Date("2026-12-28T00:00:01.000Z");
    const t2 = new Date("2026-12-28T00:00:02.000Z");
    const sorted = sortPendingMessageRows([
      { id: "b", createdAt: t2 },
      { id: "c", createdAt: t1 },
      { id: "a", createdAt: t1 },
    ]);
    expect(sorted.map((r) => r.id)).toEqual(["a", "c", "b"]);
  });

  it("appends immediately and returns queued=false when no active run exists", async () => {
    state.activeRun = null;
    const res = await dispatchUserMessage({
      conversationId: "c1",
      userId: "u1",
      content: "Start fresh",
    });
    expect(res.queued).toBe(false);
    expect(state.appendedMessages).toHaveLength(1);
    expect(state.pending).toHaveLength(0);
  });
});
