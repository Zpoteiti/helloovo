import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelRef, SendMessageInput } from "@helloovo/shared";
import { handoffPending } from "../src/agent/pending-delivery.js";
import { REPLICA_ID } from "../src/infra/redis.js";

type ConvRow = {
  id: string;
  ownerUserId: string;
  kind: string;
  permissionMode: "plan" | "build" | "unrestricted";
  lastUsedModelJson: ModelRef | null;
};

type RunRow = {
  id: string;
  conversationId: string;
  userId: string;
  status: "queued" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled" | "interrupted";
  triggerSource: string;
  sourceRef: string | null;
  modelJson: ModelRef | null;
  permissionMode: "plan" | "build" | "unrestricted";
  leaseOwner: string | null;
  leaseExpiresAt: Date | null;
  cancelRequested: boolean;
  startedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
};

type PendingRow = {
  id: string;
  conversationId: string;
  runId: string | null;
  userId: string;
  content: string;
  attachmentsJson: SendMessageInput["attachments"];
  modelJson: ModelRef | null;
  steer: boolean;
  interrupt: boolean;
  status: string;
  createdAt: Date;
  updatedAt: Date;
};

type MsgRow = {
  id: string;
  conversationId: string;
  seq: number;
  role: string;
  partsJson: unknown[];
  supersededBySeq: number | null;
  isCompactedSummary: boolean;
  userId: string | null;
  createdAt: Date;
  updatedAt: Date;
};

const dialect = new PgDialect();
const ACTIVE_STATUSES = new Set(["queued", "running", "waiting_approval"]);

const state = vi.hoisted(() => ({
  conversations: [] as ConvRow[],
  runs: [] as RunRow[],
  pending: [] as PendingRow[],
  messages: [] as MsgRow[],
  txCount: 0,
  inTx: false,
  txLockQueue: Promise.resolve(),
  events: [] as string[],
  sqlLog: [] as Array<{ inTx: boolean; sql: string; params: unknown[] }>,
  failOn: null as null | "insert_messages" | "insert_runs" | "update_pending" | "short_update_pending" | "commit",
  onBeforeCommit: null as null | (() => void),
  workspaceLookup: vi.fn(async (_userId: string) => [] as Array<{ storagePrefix: string }>),
  claimQueuedRunSpy: vi.fn(),
  reapStaleRunsSpy: vi.fn(async () => 0),
  insertSeq: 0,
  runExecGate: null as null | ((runId: string) => void),
}));

function cloneStore() {
  return {
    conversations: structuredClone(state.conversations),
    runs: structuredClone(state.runs),
    pending: structuredClone(state.pending),
    messages: structuredClone(state.messages),
  };
}

function restoreStore(snapshot: ReturnType<typeof cloneStore>) {
  state.conversations = snapshot.conversations;
  state.runs = snapshot.runs;
  state.pending = snapshot.pending;
  state.messages = snapshot.messages;
}

function camelOf(col: string): string {
  return col.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function sqlOf(node: unknown): { sql: string; params: unknown[] } {
  if (!node) return { sql: "", params: [] };
  return dialect.sqlToQuery(node as never);
}

function evalAtom(row: Record<string, unknown>, raw: string, params: unknown[]): boolean {
  const atom = raw.trim().replace(/^\(+|\)+$/g, "").trim();
  if (!atom) return true;
  if (atom.toLowerCase().startsWith("not exists")) {
    const convId = String(row.conversationId);
    return !state.runs.some((r) => r.conversationId === convId && ACTIVE_STATUSES.has(r.status));
  }
  const isNull = /^(?:"[^"]+"\.)?"([^"]+)"\s+is\s+null$/i.exec(atom);
  if (isNull) {
    const val = row[camelOf(isNull[1]!)];
    return val === null || val === undefined;
  }
  const notLike = /^(?:"[^"]+"\.)?"([^"]+)"\s+not\s+like\s+\$(\d+)$/i.exec(atom);
  if (notLike) {
    const val = row[camelOf(notLike[1]!)];
    const pattern = String(params[Number(notLike[2]) - 1]).replace(/%/g, ".*");
    return val === null || val === undefined || !new RegExp(`^${pattern}$`).test(String(val));
  }
  const inMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s*\(([^)]+)\)?$/i.exec(atom);
  if (inMatch) {
    const val = row[camelOf(inMatch[1]!)];
    const expected = [...inMatch[2]!.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
    return expected.includes(val);
  }
  const neMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s*<>\s*\$(\d+)$/i.exec(atom);
  if (neMatch) {
    return row[camelOf(neMatch[1]!)] !== params[Number(neMatch[2]) - 1];
  }
  const cmp = /^(?:"[^"]+"\.)?"([^"]+)"\s*(=|<)\s*\$(\d+)$/i.exec(atom);
  if (cmp) {
    const val = row[camelOf(cmp[1]!)];
    const expected = params[Number(cmp[3]) - 1];
    if (cmp[2] === "<") {
      const a = val instanceof Date ? val.getTime() : Date.parse(String(val));
      const b = expected instanceof Date ? expected.getTime() : Date.parse(String(expected));
      return a < b;
    }
    return val === expected;
  }
  throw new Error(`Unhandled SQL atom in queued-delivery test mock: ${atom}`);
}

function splitTopLevel(sql: string, sep: "and" | "or"): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  const re = new RegExp(`\\s+${sep}\\s+`, "gi");
  for (let i = 0; i < sql.length; i += 1) {
    if (sql[i] === "(") depth += 1;
    else if (sql[i] === ")") depth -= 1;
    else if (depth === 0) {
      re.lastIndex = i;
      const match = re.exec(sql);
      if (match && match.index === i) {
        out.push(sql.slice(start, i));
        i += match[0].length - 1;
        start = i + 1;
      }
    }
  }
  out.push(sql.slice(start));
  return out;
}

function evalCond(row: Record<string, unknown>, cond: unknown): boolean {
  if (!cond) return true;
  const { sql, params } = sqlOf(cond);
  const unwrap = (raw: string): string => {
    let s = raw.trim();
    while (s.startsWith("(") && s.endsWith(")")) {
      let depth = 0;
      let balanced = true;
      for (let i = 0; i < s.length - 1; i += 1) {
        if (s[i] === "(") depth += 1;
        else if (s[i] === ")") depth -= 1;
        if (depth === 0) {
          balanced = false;
          break;
        }
      }
      if (!balanced) break;
      s = s.slice(1, -1).trim();
    }
    return s;
  };
  const evalExpr = (raw: string): boolean => {
    const expr = unwrap(raw);
    const orParts = splitTopLevel(expr, "or");
    if (orParts.length > 1) return orParts.some(evalExpr);
    const andParts = splitTopLevel(expr, "and");
    if (andParts.length > 1) return andParts.every(evalExpr);
    return evalAtom(row, expr, params);
  };
  return evalExpr(sql);
}

vi.mock("../src/security/access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/security/access.js")>();
  return {
    ...actual,
    listAccessibleWorkspacesForUser: (userId: string) => {
      state.events.push(`workspace_lookup:inTx=${state.inTx}:${userId}`);
      return state.workspaceLookup(userId);
    },
  };
});

vi.mock("../src/agent/run-lease.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/run-lease.js")>();
  return {
    ...actual,
    claimQueuedRun: async (id: string) => {
      state.claimQueuedRunSpy(id);
      state.events.push(`claimQueuedRun:${id}`);
      state.runExecGate?.(id);
      const run = state.runs.find(
        (r) => r.id === id && r.status === "queued" && r.leaseOwner === null && r.cancelRequested === false,
      );
      if (!run) return undefined;
      const now = new Date();
      run.status = "running";
      run.leaseOwner = REPLICA_ID;
      run.leaseExpiresAt = new Date(now.getTime() + 60_000);
      run.startedAt = now;
      run.updatedAt = now;
      return { ...run };
    },
  };
});

vi.mock("../src/agent/task-completion.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/task-completion.js")>();
  return {
    ...actual,
    claimTaskCompletions: async () => [],
  };
});

vi.mock("../src/agent/reaper.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/reaper.js")>();
  return {
    ...actual,
    reapStaleRuns: async () => {
      state.events.push("reapStaleRuns");
      return state.reapStaleRunsSpy();
    },
  };
});

vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();
  const { agentRuns, conversations, messages, pendingMessages } = await import("../src/db/schema.js");

  const tableNameOf = (table: unknown): string => {
    if (table === conversations) return "conversations";
    if (table === agentRuns) return "agent_runs";
    if (table === pendingMessages) return "pending_messages";
    if (table === messages) return "messages";
    throw new Error("Unexpected table in queued-delivery mock");
  };

  const rowsOf = (name: string): Array<Record<string, unknown>> => {
    if (name === "conversations") return state.conversations as unknown as Array<Record<string, unknown>>;
    if (name === "agent_runs") return state.runs as unknown as Array<Record<string, unknown>>;
    if (name === "pending_messages") return state.pending as unknown as Array<Record<string, unknown>>;
    if (name === "messages") return state.messages as unknown as Array<Record<string, unknown>>;
    throw new Error(`Unexpected table name: ${name}`);
  };

  const makeRunner = (inTx: boolean) => {
    const makeSelect = (distinct: boolean, projection?: Record<string, unknown>) => {
      let tblName = "";
      let joinedConv = false;
      let whereCond: unknown = null;
      let maxRows: number | undefined;
      let orderCols: Array<{ col: string }> = [];
      let lockStrength: string | null = null;
      const exec = () => {
        const whereSql = sqlOf(whereCond);
        const orderSql = orderCols.map((o) => o.col).join(", ");
        const sqlText = [
          distinct ? "select distinct" : "select",
          `from "${tblName}"`,
          joinedConv ? 'inner join "conversations"' : "",
          whereSql.sql ? `where ${whereSql.sql}` : "",
          orderSql ? `order by ${orderSql}` : "",
          lockStrength ? `for ${lockStrength}` : "",
        ].filter(Boolean).join(" ");
        state.sqlLog.push({ inTx, sql: sqlText, params: whereSql.params });
        if (lockStrength) state.events.push(`lock:${tblName}:${lockStrength}`);

        let rows = rowsOf(tblName).filter((r) => evalCond(r, whereCond));
        if (joinedConv) {
          rows = rows.filter((r) => {
            const conv = state.conversations.find((c) => c.id === r.conversationId);
            return conv && conv.kind !== "channel_mirror";
          });
        }
        if (orderCols.length > 0) {
          rows = [...rows].sort((a, b) => {
            for (const { col } of orderCols) {
              const av = a[col];
              const bv = b[col];
              if (av instanceof Date && bv instanceof Date) {
                const diff = av.getTime() - bv.getTime();
                if (diff !== 0) return diff;
              } else {
                const cmp = String(av ?? "").localeCompare(String(bv ?? ""));
                if (cmp !== 0) return cmp;
              }
            }
            return 0;
          });
        }
        let out = projection
          ? rows.map((row) => {
              if ("maxSeq" in projection) {
                return { maxSeq: rows.reduce((m, r) => Math.max(m, Number(r.seq ?? 0)), 0) };
              }
              const obj: Record<string, unknown> = {};
              for (const [k, expr] of Object.entries(projection)) {
                const colName = (expr as { name?: string })?.name;
                obj[k] = colName ? row[camelOf(colName)] : undefined;
              }
              return obj;
            })
          : rows.map((r) => ({ ...r }));
        if (projection && "maxSeq" in projection) {
          out = [{ maxSeq: rows.reduce((m, r) => Math.max(m, Number(r.seq ?? 0)), 0) }];
        }
        if (distinct) {
          const seen = new Set<string>();
          out = out.filter((r) => {
            const key = JSON.stringify(r);
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });
        }
        return maxRows !== undefined ? out.slice(0, maxRows) : out;
      };
      const chain: Record<string, unknown> = {
        from: (t: unknown) => {
          tblName = tableNameOf(t);
          return chain;
        },
        innerJoin: () => {
          joinedConv = true;
          return chain;
        },
        where: (cond: unknown) => {
          whereCond = cond;
          return chain;
        },
        orderBy: (...exprs: unknown[]) => {
          orderCols = exprs.map((e) => {
            const q = sqlOf(e).sql;
            const cols = [...q.matchAll(/"([^"]+)"/g)];
            return { col: camelOf(cols.at(-1)?.[1] ?? "id") };
          });
          return chain;
        },
        limit: (n: number) => {
          maxRows = n;
          return chain;
        },
        for: (strength: string) => {
          lockStrength = strength;
          return Promise.resolve(exec());
        },
        then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
          Promise.resolve(exec()).then(resolve, reject),
      };
      return chain;
    };

    return {
      execute: async (query: unknown) => {
        const q = sqlOf(query);
        state.sqlLog.push({ inTx, sql: q.sql, params: q.params });
        if (q.sql.includes("pg_advisory_xact_lock")) {
          state.events.push(`advisory_lock:${String(q.params[0] ?? "")}`);
        }
        return { rows: [] };
      },
      select: (projection?: Record<string, unknown>) => makeSelect(false, projection),
      selectDistinct: (projection?: Record<string, unknown>) => makeSelect(true, projection),
      insert: (table: unknown) => {
        const tblName = tableNameOf(table);
        return {
          values: (rawVals: Record<string, unknown> | Array<Record<string, unknown>>) => {
            const list = Array.isArray(rawVals) ? rawVals : [rawVals];
            const exec = () => {
              state.sqlLog.push({ inTx, sql: `insert into "${tblName}"`, params: [list.length] });
              state.events.push(`insert:${tblName}:${list.length}`);
              if (tblName === "messages" && state.failOn === "insert_messages") {
                throw new Error("simulated messages insert failure");
              }
              if (tblName === "agent_runs" && state.failOn === "insert_runs") {
                throw new Error("simulated agent_runs insert failure");
              }
              const inserted = list.map((vals) => {
                state.insertSeq += 1;
                const now = new Date();
                const row: Record<string, unknown> = {
                  id: String(vals.id ?? `${tblName}-${state.insertSeq}`),
                  createdAt: now,
                  updatedAt: now,
                  ...vals,
                };
                if (tblName === "agent_runs") {
                  row.sourceRef ??= null;
                  row.modelJson ??= null;
                  row.leaseOwner ??= null;
                  row.leaseExpiresAt ??= null;
                  row.cancelRequested ??= false;
                  row.startedAt ??= null;
                }
                rowsOf(tblName).push(row);
                return { ...row };
              });
              return inserted;
            };
            return {
              returning: async () => exec(),
              then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
                Promise.resolve(exec()).then(resolve, reject),
            };
          },
        };
      },
      update: (table: unknown) => {
        const tblName = tableNameOf(table);
        return {
          set: (patch: Record<string, unknown>) => ({
            where: (cond: unknown) => {
              const exec = () => {
                const q = sqlOf(cond);
                state.sqlLog.push({ inTx, sql: `update "${tblName}" where ${q.sql}`, params: q.params });
                state.events.push(`update:${tblName}`);
                if (tblName === "pending_messages" && state.failOn === "update_pending") {
                  throw new Error("simulated pending_messages update failure");
                }
                const matched: Array<Record<string, unknown>> = [];
                for (const row of rowsOf(tblName)) {
                  if (evalCond(row, cond)) {
                    Object.assign(row, patch);
                    matched.push({ ...row });
                  }
                }
                if (tblName === "pending_messages" && state.failOn === "short_update_pending") {
                  return matched.slice(0, Math.max(0, matched.length - 1));
                }
                return matched;
              };
              return {
                returning: async () => exec(),
                then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
                  Promise.resolve(exec()).then(resolve, reject),
              };
            },
          }),
        };
      },
    };
  };

  const base = makeRunner(false);
  const mockDb = {
    ...actual.db,
    ...base,
    // Serialize transactions like Postgres row locks so concurrency tests observe real handoff ordering.
    transaction: async <T>(fn: (tx: ReturnType<typeof makeRunner>) => Promise<T>): Promise<T> => {
      let release!: () => void;
      const prev = state.txLockQueue;
      state.txLockQueue = new Promise<void>((resolve) => {
        release = resolve;
      });
      await prev;
      state.txCount += 1;
      state.inTx = true;
      state.events.push(`tx:begin:${state.txCount}`);
      const snapshot = cloneStore();
      try {
        const result = await fn(makeRunner(true));
        state.onBeforeCommit?.();
        if (state.failOn === "commit") throw new Error("simulated commit failure");
        state.events.push(`tx:commit:${state.txCount}`);
        return result;
      } catch (err) {
        restoreStore(snapshot);
        state.events.push(`tx:rollback:${state.txCount}`);
        throw err;
      } finally {
        state.inTx = false;
        release();
      }
    },
  };

  return {
    ...actual,
    db: mockDb,
  };
});

import {
  QUEUED_RECOVERY_GRACE_MS,
  drainPendingAndContinue,
  flushSteeredMessages,
  recoverOrphanedPendingMessages,
  recoverQueuedRuns,
} from "../src/agent/runtime.js";
import { runReaperTask } from "../src/scheduler/tasks.js";

const flushImmediate = () => new Promise<void>((resolve) => setImmediate(resolve));

function makePending(overrides: Partial<PendingRow> & Pick<PendingRow, "id" | "content" | "createdAt">): PendingRow {
  return {
    conversationId: "conv-1",
    runId: "run-prev",
    userId: "u1",
    attachmentsJson: [],
    modelJson: null,
    steer: false,
    interrupt: false,
    status: "pending",
    updatedAt: overrides.createdAt,
    ...overrides,
  };
}

function makeRun(overrides: Partial<RunRow> & Pick<RunRow, "id">): RunRow {
  const now = new Date();
  return {
    conversationId: "conv-1",
    userId: "u1",
    status: "queued",
    triggerSource: "web",
    sourceRef: null,
    modelJson: null,
    permissionMode: "build",
    leaseOwner: null,
    leaseExpiresAt: null,
    cancelRequested: false,
    startedAt: null,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe("Audit 30: durable idempotent queued message handoff", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.conversations = [
      {
        id: "conv-1",
        ownerUserId: "u1",
        kind: "main",
        permissionMode: "build",
        lastUsedModelJson: { provider: "openai", modelId: "default-model", reasoning: "provider-default" },
      },
      {
        id: "conv-auto",
        ownerUserId: "u1",
        kind: "automation",
        permissionMode: "plan",
        lastUsedModelJson: null,
      },
      {
        id: "conv-mirror",
        ownerUserId: "u1",
        kind: "channel_mirror",
        permissionMode: "plan",
        lastUsedModelJson: null,
      },
    ];
    state.runs = [];
    state.pending = [];
    state.messages = [];
    state.txCount = 0;
    state.inTx = false;
    state.txLockQueue = Promise.resolve();
    state.events = [];
    state.sqlLog = [];
    state.failOn = null;
    state.onBeforeCommit = null;
    state.workspaceLookup.mockResolvedValue([]);
    state.reapStaleRunsSpy.mockResolvedValue(0);
    state.insertSeq = 0;
    state.runExecGate = null;
  });

  it("commits messages, follow-up run, and delivered status in one transaction with consistent lock order and schedules execution only after commit", async () => {
    const modelFirst: ModelRef = { provider: "openai", modelId: "first", reasoning: "provider-default" };
    const modelLast: ModelRef = { provider: "openai", modelId: "last", reasoning: "provider-default" };
    // Insert IDs out of timestamp order to verify lock order is id ASC while message order is createdAt ASC, id ASC.
    state.pending = [
      makePending({ id: "z-first", content: "First message", createdAt: new Date("2027-01-01T00:00:01Z"), modelJson: modelFirst }),
      makePending({ id: "a-second", content: "Second message", createdAt: new Date("2027-01-01T00:00:02Z"), modelJson: modelLast }),
    ];

    const runId = await drainPendingAndContinue("conv-1");
    expect(runId).toBeTruthy();

    // Must not schedule execution synchronously before commit completes; claim happens after tx:commit.
    const commitIdx = state.events.indexOf("tx:commit:1");
    expect(commitIdx).toBeGreaterThan(-1);
    expect(state.events.slice(0, commitIdx)).toEqual([
      "tx:begin:1",
      "lock:conversations:no key update",
      "lock:pending_messages:update",
      "advisory_lock:msg:conv-1",
      "insert:messages:2",
      "insert:agent_runs:1",
      "update:pending_messages",
    ]);
    expect(state.claimQueuedRunSpy).not.toHaveBeenCalled();

    const pendingLockSql = state.sqlLog.find((entry) => entry.sql.includes('from "pending_messages"') && entry.sql.includes("for update"));
    expect(pendingLockSql?.sql).toContain('order by id');
    expect(pendingLockSql?.inTx).toBe(true);
    const pendingUpdateSql = state.sqlLog.find((entry) => entry.sql.startsWith('update "pending_messages"'));
    expect(pendingUpdateSql?.sql).toContain('"status" =');
    expect(pendingUpdateSql?.inTx).toBe(true);

    expect(state.messages.map((m) => [m.seq, m.partsJson])).toEqual([
      [1, [{ type: "text", text: "First message" }]],
      [2, [{ type: "text", text: "Second message" }]],
    ]);
    expect(state.runs).toHaveLength(1);
    expect(state.runs[0]).toMatchObject({
      id: runId,
      conversationId: "conv-1",
      status: "queued",
      triggerSource: "web",
      modelJson: modelLast,
      permissionMode: "build",
    });
    expect(state.pending.every((p) => p.status === "delivered")).toBe(true);

    await flushImmediate();
    expect(state.claimQueuedRunSpy).toHaveBeenCalledExactlyOnceWith(runId);
    expect(state.events.indexOf(`claimQueuedRun:${runId}`)).toBeGreaterThan(commitIdx);
  });

  it("uses heartbeat triggerSource for automation conversations", async () => {
    state.pending = [
      makePending({ id: "p1", conversationId: "conv-auto", content: "Auto follow-up", createdAt: new Date() }),
    ];
    const runId = await drainPendingAndContinue("conv-auto");
    expect(state.runs.find((r) => r.id === runId)).toMatchObject({
      triggerSource: "heartbeat",
      permissionMode: "plan",
    });
    await flushImmediate();
  });

  it.each(["insert_messages", "insert_runs", "update_pending", "short_update_pending", "commit"] as const)(
    "rolls back completely on %s failure without losing messages or scheduling execution",
    async (failure) => {
      state.pending = [
        makePending({ id: "p1", content: "One", createdAt: new Date("2027-01-01T00:00:01Z") }),
        makePending({ id: "p2", content: "Two", createdAt: new Date("2027-01-01T00:00:02Z") }),
      ];
      state.failOn = failure;

      await expect(drainPendingAndContinue("conv-1")).rejects.toThrow();
      await flushImmediate();

      expect(state.messages).toHaveLength(0);
      expect(state.runs).toHaveLength(0);
      expect(state.pending.map((p) => p.status)).toEqual(["pending", "pending"]);
      expect(state.claimQueuedRunSpy).not.toHaveBeenCalled();
    },
  );

  it("leaves pending rows untouched if conversation is missing or already has an active run", async () => {
    state.pending = [
      makePending({ id: "p-missing", conversationId: "no-such-conv", content: "Keep me", createdAt: new Date() }),
      makePending({ id: "p-active", conversationId: "conv-1", content: "Wait for run", createdAt: new Date() }),
      makePending({ id: "p-mirror", conversationId: "conv-mirror", content: "Mirror", createdAt: new Date() }),
    ];
    state.runs = [makeRun({ id: "run-active", conversationId: "conv-1", status: "running" })];

    expect(await drainPendingAndContinue("no-such-conv")).toBeNull();
    expect(await drainPendingAndContinue("conv-1")).toBeNull();
    expect(await drainPendingAndContinue("conv-mirror")).toBeNull();
    await flushImmediate();

    expect(state.messages).toHaveLength(0);
    expect(state.runs).toHaveLength(1);
    expect(state.pending.map((p) => p.status)).toEqual(["pending", "pending", "pending"]);
    expect(state.claimQueuedRunSpy).not.toHaveBeenCalled();
  });

  it("creates only one run and persists each message once when two replicas drain concurrently", async () => {
    state.pending = [
      makePending({ id: "p1", content: "Alpha", createdAt: new Date("2027-01-01T00:00:01Z") }),
      makePending({ id: "p2", content: "Beta", createdAt: new Date("2027-01-01T00:00:02Z") }),
    ];

    const results = await Promise.all([
      drainPendingAndContinue("conv-1"),
      drainPendingAndContinue("conv-1"),
    ]);
    await flushImmediate();

    const createdIds = results.filter((id): id is string => id !== null);
    expect(createdIds).toHaveLength(1);
    expect(state.runs).toHaveLength(1);
    expect(state.messages).toHaveLength(2);
    expect(state.pending.map((p) => p.status)).toEqual(["delivered", "delivered"]);
    expect(state.claimQueuedRunSpy).toHaveBeenCalledExactlyOnceWith(createdIds[0]);
  });

  it("resolves attachment workspace prefixes outside the DB transaction and retries cleanly", async () => {
    const attachment = {
      storageKey: "users/u1/workspace/uploads/note.txt",
      filename: "note.txt",
      mimeType: "text/plain",
      sizeBytes: 12,
    };
    state.pending = [
      makePending({ id: "p1", content: "See file", attachmentsJson: [attachment], createdAt: new Date() }),
    ];
    state.workspaceLookup.mockResolvedValueOnce([{ storagePrefix: "users/u1/workspace" }]);

    const runId = await drainPendingAndContinue("conv-1");
    expect(runId).toBeTruthy();
    expect(state.workspaceLookup).toHaveBeenCalledExactlyOnceWith("u1");
    expect(state.events).toContain("workspace_lookup:inTx=false:u1");
    expect(state.events.some((e) => e.startsWith("workspace_lookup:inTx=true"))).toBe(false);
    expect(state.messages[0]?.partsJson).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "file-ref", storageKey: attachment.storageKey }),
      ]),
    );
    await flushImmediate();
  });

  it("retries outside-transaction prefix lookup if a new attachment user arrives before commit", async () => {
    const attachment1 = {
      storageKey: "users/u1/workspace/one.txt",
      filename: "one.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
    };
    const attachment2 = {
      storageKey: "users/u2/workspace/two.txt",
      filename: "two.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
    };
    state.pending = [
      makePending({ id: "p1", userId: "u1", content: "First", attachmentsJson: [attachment1], createdAt: new Date("2027-01-01T00:00:01Z") }),
    ];
    state.workspaceLookup.mockImplementationOnce(async () => {
      state.pending.push(
        makePending({ id: "p2", userId: "u2", content: "Second", attachmentsJson: [attachment2], createdAt: new Date("2027-01-01T00:00:02Z") }),
      );
      return [{ storagePrefix: "users/u1/workspace" }];
    });
    state.workspaceLookup.mockImplementationOnce(async () => [{ storagePrefix: "users/u2/workspace" }]);

    const runId = await drainPendingAndContinue("conv-1");
    expect(runId).toBeTruthy();
    expect(state.events.filter((e) => e.startsWith("workspace_lookup:"))).toEqual([
      "workspace_lookup:inTx=false:u1",
      "workspace_lookup:inTx=false:u2",
    ]);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]?.partsJson).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "file-ref", storageKey: attachment2.storageKey }),
      ]),
    );
    expect(state.pending.every((p) => p.status === "delivered")).toBe(true);
    await flushImmediate();
  });

  it("does not lose messages when attachment permission lookup fails", async () => {
    state.pending = [
      makePending({
        id: "p1",
        content: "See file",
        attachmentsJson: [{ storageKey: "users/u1/workspace/a.txt", filename: "a.txt", mimeType: "text/plain", sizeBytes: 5 }],
        createdAt: new Date(),
      }),
    ];
    state.workspaceLookup.mockRejectedValueOnce(new Error("access query failed"));

    await expect(drainPendingAndContinue("conv-1")).rejects.toThrow("access query failed");
    await flushImmediate();

    expect(state.messages).toHaveLength(0);
    expect(state.runs).toHaveLength(0);
    expect(state.pending[0]?.status).toBe("pending");
  });

  it("flushes steered messages atomically only for the owned active uncancelled run", async () => {
    state.runs = [
      makeRun({
        id: "run-owned",
        status: "running",
        leaseOwner: REPLICA_ID,
        leaseExpiresAt: new Date(Date.now() + 60_000),
      }),
    ];
    state.pending = [
      makePending({ id: "p-steer", content: "Steer now", steer: true, createdAt: new Date("2027-01-01T00:00:01Z") }),
      makePending({ id: "p-normal", content: "Later", steer: false, createdAt: new Date("2027-01-01T00:00:02Z") }),
    ];

    // Wrong lease owner cannot consume steered messages.
    state.runs[0]!.leaseOwner = "other-replica";
    expect(await flushSteeredMessages("conv-1", "run-owned")).toEqual([]);
    expect(state.pending[0]?.status).toBe("pending");

    // Cancelled run cannot consume steered messages.
    state.runs[0]!.leaseOwner = REPLICA_ID;
    state.runs[0]!.cancelRequested = true;
    expect(await flushSteeredMessages("conv-1", "run-owned")).toEqual([]);
    expect(state.pending[0]?.status).toBe("pending");

    // Insert failure rolls back delivered status.
    state.runs[0]!.cancelRequested = false;
    state.failOn = "insert_messages";
    await expect(flushSteeredMessages("conv-1", "run-owned")).rejects.toThrow();
    expect(state.pending[0]?.status).toBe("pending");
    expect(state.messages).toHaveLength(0);

    // Count mismatch rolls back message insertion too.
    state.failOn = "short_update_pending";
    await expect(flushSteeredMessages("conv-1", "run-owned")).rejects.toThrow();
    expect(state.pending[0]?.status).toBe("pending");
    expect(state.messages).toHaveLength(0);

    // Happy path commits only steer=true rows and returns real persisted MessageRow[].
    state.failOn = null;
    state.events = [];
    const inserted = await flushSteeredMessages("conv-1", "run-owned");
    expect(inserted).toHaveLength(1);
    expect(inserted[0]).toMatchObject({ seq: 1, role: "user", partsJson: [{ type: "text", text: "Steer now" }] });
    expect(state.pending.find((p) => p.id === "p-steer")?.status).toBe("delivered");
    expect(state.pending.find((p) => p.id === "p-normal")?.status).toBe("pending");
    expect(state.events).toEqual([
      "tx:begin:5",
      "lock:conversations:no key update",
      "lock:agent_runs:no key update",
      "lock:pending_messages:update",
      "advisory_lock:msg:conv-1",
      "insert:messages:1",
      "update:pending_messages",
      "tx:commit:5",
    ]);
  });

  it("handoffPending locks rows in a transaction and leaves non-matching rows pending", async () => {
    state.pending = [
      makePending({ id: "p-b", content: "Second", steer: true, createdAt: new Date("2027-01-01T00:00:02Z") }),
      makePending({ id: "p-a", content: "First", steer: true, createdAt: new Date("2027-01-01T00:00:01Z") }),
      makePending({ id: "p-c", content: "Keep", steer: false, createdAt: new Date("2027-01-01T00:00:03Z") }),
    ];

    state.runs = [makeRun({ id: "run-claim", status: "running", leaseOwner: REPLICA_ID })];
    const batch = await handoffPending("conv-1", "run-claim");
    const claimed = batch!.rows;
    expect(batch?.messages).toHaveLength(2);
    expect(claimed.map((r) => r.id)).toEqual(["p-a", "p-b"]);
    expect(state.pending.find((p) => p.id === "p-c")?.status).toBe("pending");
    expect(state.events).toEqual([
      "tx:begin:1",
      "lock:conversations:no key update",
      "lock:agent_runs:no key update",
      "lock:pending_messages:update",
      "advisory_lock:msg:conv-1",
      "insert:messages:2",
      "update:pending_messages",
      "tx:commit:1",
    ]);
  });

  it("recovers stranded unstarted non-channel queued runs exactly once across concurrent sweeps", async () => {
    const staleAt = new Date(Date.now() - QUEUED_RECOVERY_GRACE_MS - 5_000);
    const freshAt = new Date(Date.now() - 1_000);
    state.runs = [
      makeRun({ id: "run-stale-web", createdAt: staleAt, sourceRef: null }),
      makeRun({ id: "run-stale-hb", createdAt: staleAt, triggerSource: "heartbeat", sourceRef: null }),
      makeRun({ id: "run-fresh", createdAt: freshAt, sourceRef: null }),
      makeRun({ id: "run-cancelled", createdAt: staleAt, cancelRequested: true }),
      makeRun({ id: "run-leased", createdAt: staleAt, leaseOwner: "other-replica" }),
      makeRun({ id: "run-channel", createdAt: staleAt, sourceRef: "channel:inbox-1" }),
    ];

    const [first, second] = await Promise.all([recoverQueuedRuns(), recoverQueuedRuns()]);
    expect(first + second).toBe(2);
    const recoverySelect = state.sqlLog.find((entry) => entry.sql.includes('from "agent_runs"') && entry.sql.includes("not like"));
    expect(recoverySelect?.sql).toContain('"status" =');
    expect(recoverySelect?.sql).toContain('"lease_owner" is null');
    expect(recoverySelect?.sql).toContain('"lease_expires_at" is null');
    expect(recoverySelect?.sql).toContain('"started_at" is null');
    expect(recoverySelect?.sql).toContain('"cancel_requested" =');
    expect(recoverySelect?.sql).toContain('"created_at" <');
    expect(recoverySelect?.params).toContain("channel:%");
    expect(state.runs.find((r) => r.id === "run-stale-web")?.status).toBe("running");
    expect(state.runs.find((r) => r.id === "run-stale-hb")?.status).toBe("running");
    expect(state.runs.find((r) => r.id === "run-fresh")?.status).toBe("queued");
    expect(state.runs.find((r) => r.id === "run-cancelled")?.status).toBe("queued");
    expect(state.runs.find((r) => r.id === "run-leased")?.status).toBe("queued");
    expect(state.runs.find((r) => r.id === "run-channel")?.status).toBe("queued");
    await flushImmediate();
  });

  it("recovers orphaned pending messages on idle conversations without touching active or mirror conversations", async () => {
    state.pending = [
      makePending({ id: "p-idle", conversationId: "conv-1", content: "Orphaned", createdAt: new Date() }),
      makePending({ id: "p-busy", conversationId: "conv-auto", content: "Active", createdAt: new Date() }),
      makePending({ id: "p-mirror", conversationId: "conv-mirror", content: "Mirror", createdAt: new Date() }),
    ];
    state.runs = [makeRun({ id: "run-busy", conversationId: "conv-auto", status: "running" })];

    const recovered = await recoverOrphanedPendingMessages();
    expect(recovered).toBe(1);
    expect(state.messages.map((m) => [m.conversationId, m.partsJson])).toEqual([
      ["conv-1", [{ type: "text", text: "Orphaned" }]],
    ]);
    expect(state.pending.find((p) => p.id === "p-idle")?.status).toBe("delivered");
    expect(state.pending.find((p) => p.id === "p-busy")?.status).toBe("pending");
    expect(state.pending.find((p) => p.id === "p-mirror")?.status).toBe("pending");
    await flushImmediate();
  });

  it("runReaperTask recovers queued runs before reaping and drains orphaned pending messages after reaping", async () => {
    const staleAt = new Date(Date.now() - QUEUED_RECOVERY_GRACE_MS - 5_000);
    state.runs = [makeRun({ id: "run-stranded", createdAt: staleAt })];
    state.reapStaleRunsSpy.mockImplementationOnce(async () => {
      // Simulate reaper freeing conv-auto so post-reap orphaned pending recovery picks it up.
      state.pending.push(
        makePending({ id: "p-after-reap", conversationId: "conv-auto", content: "After reap", createdAt: new Date() }),
      );
      return 1;
    });

    const reaped = await runReaperTask();
    expect(reaped).toBe(1);
    const claimIdx = state.events.indexOf("claimQueuedRun:run-stranded");
    const reapIdx = state.events.indexOf("reapStaleRuns");
    const afterReapInsertIdx = state.events.indexOf("insert:agent_runs:1");
    expect(claimIdx).toBeGreaterThan(-1);
    expect(reapIdx).toBeGreaterThan(claimIdx);
    expect(afterReapInsertIdx).toBeGreaterThan(reapIdx);
    expect(state.pending.find((p) => p.id === "p-after-reap")?.status).toBe("delivered");
    await flushImmediate();
  });
});
