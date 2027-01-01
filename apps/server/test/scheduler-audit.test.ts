import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PgDialect, QueryBuilder } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { sha256Hex } from "../src/lib/crypto.js";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  user: { id: "user-1", email: "user@example.com", name: "User" },
  crons: [] as Row[],
  webhooks: [] as Row[],
  conversations: [] as Row[],
  agentRuns: [] as Row[],
  prefs: [] as Row[],
  nextId: 1,
  failCommit: false,
  onInsertConversationConflict: null as null | (() => void),
  throwOnLegacyClaimUniqueViolation: false,
  callOrder: [] as string[],
  syncCronSchedule: vi.fn(async (_input: { jobId: string; cronExpression: string; timezone?: string }) => true),
  unscheduleCron: vi.fn(async (_jobId: string) => true),
  enqueueWebhookRun: vi.fn(async (_webhookId: string, _payload: unknown): Promise<string | null> => "wh-job-1"),
  startAutomationRun: vi.fn(async (_input: Record<string, unknown>) => "run-1"),
  reapStaleRuns: vi.fn(async () => 0),
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...original,
    requireUser: vi.fn(async () => state.user),
  };
});

vi.mock("../src/agent/runtime.js", () => ({
  startAutomationRun: state.startAutomationRun,
  reapStaleRuns: state.reapStaleRuns,
}));

vi.mock("../src/scheduler/boss.js", () => ({
  syncCronSchedule: state.syncCronSchedule,
  unscheduleCron: state.unscheduleCron,
  syncDreamSchedule: vi.fn(async () => undefined),
  syncHeartbeatSchedule: vi.fn(async () => undefined),
  enqueueWebhookRun: state.enqueueWebhookRun,
}));

const pgDialect = new PgDialect();

function columnValue(row: Row, colName: string): unknown {
  const map: Record<string, string> = {
    id: "id",
    user_id: "userId",
    owner_user_id: "ownerUserId",
    kind: "kind",
    name: "name",
    title: "title",
    automation_key: "automationKey",
    cron_expression: "cronExpression",
    timezone: "timezone",
    enabled: "enabled",
    token_hash: "tokenHash",
    conversation_id: "conversationId",
    trigger_source: "triggerSource",
    source_ref: "sourceRef",
  };
  return row[map[colName] ?? colName];
}

function rowMatchesSimpleWhere(row: Row, whereExpr: unknown): boolean {
  if (!whereExpr) return true;
  const { sql: sqlText, params } = pgDialect.sqlToQuery(whereExpr as never);

  // Special-case legacy unmixed conversation query (uses EXISTS / NOT EXISTS on agent_runs).
  if (sqlText.includes("exists (") && sqlText.includes('"agent_runs"')) {
    if (row.ownerUserId !== params[0] || row.kind !== params[1] || row.automationKey != null) {
      return false;
    }
    const userId = params[2];
    const triggerSource = params[3];
    const sourceRef = params[4];
    const convRuns = state.agentRuns.filter((r) => r.conversationId === row.id);
    const hasMatch = convRuns.some(
      (r) =>
        r.userId === userId &&
        r.triggerSource === triggerSource &&
        r.sourceRef === sourceRef,
    );
    const hasOtherAutomation = convRuns.some(
      (r) =>
        ["cron", "heartbeat", "webhook"].includes(String(r.triggerSource)) &&
        (r.userId !== userId ||
          r.triggerSource !== triggerSource ||
          r.sourceRef == null ||
          r.sourceRef !== sourceRef),
    );
    return hasMatch && !hasOtherAutomation;
  }

  // Evaluate conjunctive leaf predicates emitted by Drizzle (`= $N` and `is null`).
  for (const match of sqlText.matchAll(/"[^"]+"\."([^"]+)"\s*=\s*\$(\d+)/g)) {
    const col = match[1]!;
    const idx = Number(match[2]!) - 1;
    if (columnValue(row, col) !== params[idx]) return false;
  }
  for (const match of sqlText.matchAll(/"[^"]+"\."([^"]+)"\s+is null/g)) {
    const col = match[1]!;
    if (columnValue(row, col) != null) return false;
  }
  return true;
}

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");

  const rowsRef = (table: unknown): Row[] => {
    if (table === schema.automationJobs) return state.crons;
    if (table === schema.inboundWebhooks) return state.webhooks;
    if (table === schema.conversations) return state.conversations;
    if (table === schema.agentRuns) return state.agentRuns;
    if (table === schema.userPreferences) return state.prefs;
    return [];
  };

  function makeDb(txSnapshot?: {
    crons: Row[];
    webhooks: Row[];
    conversations: Row[];
    agentRuns: Row[];
  }) {
    const getTable = (table: unknown): Row[] => {
      if (txSnapshot) {
        if (table === schema.automationJobs) return txSnapshot.crons;
        if (table === schema.inboundWebhooks) return txSnapshot.webhooks;
        if (table === schema.conversations) return txSnapshot.conversations;
        if (table === schema.agentRuns) return txSnapshot.agentRuns;
      }
      return rowsRef(table);
    };

    const queryBuilder = (table: unknown) => {
      let whereExpr: unknown;
      const run = () => {
        const rows = getTable(table).filter((r) => rowMatchesSimpleWhere(r, whereExpr));
        return rows.map((r) => ({ ...r }));
      };
      const chain = {
        getSQL: () => {
          const qb = new QueryBuilder();
          const built = qb.select().from(table as never);
          return (whereExpr ? built.where(whereExpr as never) : built).getSQL();
        },
        innerJoin: () => chain,
        where: (expr: unknown) => {
          whereExpr = expr;
          return chain;
        },
        orderBy: () => chain,
        limit: (n: number) => {
          const slice = () => run().slice(0, n);
          return {
            for: async () => slice(),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(slice()).then(onFulfilled, onRejected),
          };
        },
        for: async () => run(),
        then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
          Promise.resolve(run()).then(onFulfilled, onRejected),
      };
      return chain;
    };

    return {
      select: () => ({
        from: (table: unknown) => queryBuilder(table),
      }),
      insert: (table: unknown) => ({
        values: (vals: Row) => {
          const executeInsert = (ignoreConflict: boolean): Row[] => {
            const target = getTable(table);
            if (table === schema.conversations && vals.kind === "automation" && vals.automationKey != null) {
              if (ignoreConflict && state.onInsertConversationConflict) {
                const hook = state.onInsertConversationConflict;
                state.onInsertConversationConflict = null;
                hook();
              }
              const dup = target.find(
                (r) =>
                  r.ownerUserId === vals.ownerUserId &&
                  r.kind === "automation" &&
                  r.automationKey === vals.automationKey,
              );
              if (dup) {
                if (ignoreConflict) return [];
                throw Object.assign(new Error("duplicate key value violates unique constraint"), {
                  code: "23505",
                });
              }
            }
            const row: Row = {
              id: typeof vals.id === "string" ? vals.id : `id-${state.nextId++}`,
              enabled: true,
              automationKey: null,
              createdAt: new Date("2027-01-31T13:15:00.000Z"),
              updatedAt: new Date("2027-01-31T13:15:00.000Z"),
              lastRunAt: null,
              modelJson: null,
              ...vals,
            };
            target.push(row);
            return [{ ...row }];
          };

          return {
            returning: async () => executeInsert(false),
            onConflictDoNothing: () => ({
              returning: async () => executeInsert(true),
            }),
            onConflictDoUpdate: async () => undefined,
          };
        },
      }),
      update: (table: unknown) => ({
        set: (vals: Row) => ({
          where: (expr: unknown) => {
            const executeUpdate = (): Row[] => {
              if (
                table === schema.conversations &&
                vals.automationKey != null &&
                state.throwOnLegacyClaimUniqueViolation
              ) {
                state.throwOnLegacyClaimUniqueViolation = false;
                state.conversations.push({
                  id: "winner-raced",
                  ownerUserId: "user-1",
                  kind: "automation",
                  automationKey: "cron:job-raced",
                  title: "Raced",
                });
                throw Object.assign(new Error("duplicate key value violates unique constraint"), {
                  code: "23505",
                });
              }
              const target = getTable(table);
              const updated: Row[] = [];
              for (let i = 0; i < target.length; i++) {
                if (rowMatchesSimpleWhere(target[i]!, expr)) {
                  const next = { ...target[i]!, ...vals };
                  target[i] = next;
                  updated.push({ ...next });
                }
              }
              if (table === schema.automationJobs) {
                state.callOrder.push("update_automation_job");
              }
              return updated;
            };
            return {
              returning: async () => executeUpdate(),
              then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
                Promise.resolve(executeUpdate()).then(onFulfilled, onRejected),
            };
          },
        }),
      }),
      delete: (table: unknown) => ({
        where: (expr: unknown) => {
          const executeDelete = (): Row[] => {
            const target = getTable(table);
            const removed: Row[] = [];
            for (let i = target.length - 1; i >= 0; i--) {
              if (rowMatchesSimpleWhere(target[i]!, expr)) {
                removed.push({ ...target[i]! });
                target.splice(i, 1);
              }
            }
            return removed;
          };
          return {
            returning: async () => executeDelete(),
            then: (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
              Promise.resolve(executeDelete()).then(onFulfilled, onRejected),
          };
        },
      }),
      transaction: async <T>(fn: (tx: ReturnType<typeof makeDb>) => Promise<T>): Promise<T> => {
        const snapshot = {
          crons: state.crons.map((r) => ({ ...r })),
          webhooks: state.webhooks.map((r) => ({ ...r })),
          conversations: state.conversations.map((r) => ({ ...r })),
          agentRuns: state.agentRuns.map((r) => ({ ...r })),
        };
        const tx = makeDb(snapshot);
        const result = await fn(tx);
        if (state.failCommit) {
          state.failCommit = false;
          throw new Error("simulated commit failure");
        }
        state.crons = snapshot.crons;
        state.webhooks = snapshot.webhooks;
        state.conversations = snapshot.conversations;
        state.agentRuns = snapshot.agentRuns;
        return result;
      },
    };
  }

  return { db: makeDb() };
});

import {
  buildCronUpdatePatch,
  computeNextCronRun,
  cronAutomationKey,
  parseCronExpression,
  webhookAutomationKey,
} from "../src/scheduler/automation-helpers.js";
import {
  createCronJob,
  deleteCronJob,
  updateCronJob,
} from "../src/scheduler/cron-service.js";
import {
  getOrCreateAutomationConversation,
  runCronTask,
  runDreamTask,
  runWebhookTask,
} from "../src/scheduler/tasks.js";
import { automationRoutes } from "../src/routes/automations.js";
import { ApiHttpError } from "../src/routes/helpers.js";

function makeApp() {
  const app = new Hono();
  app.onError((err, c) => {
    if (err instanceof ApiHttpError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as never);
    }
    return c.json({ error: { code: "internal_error", message: err.message } }, 500);
  });
  app.route("/", automationRoutes);
  return app;
}

describe("Audit 27: cron-parser calculation and nextRunAt dispatch updates", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  beforeEach(() => {
    state.crons = [];
    state.webhooks = [];
    state.conversations = [];
    state.agentRuns = [];
    state.prefs = [];
    state.nextId = 1;
    state.failCommit = false;
    state.onInsertConversationConflict = null;
    state.throwOnLegacyClaimUniqueViolation = false;
    state.callOrder = [];
    vi.clearAllMocks();
    state.syncCronSchedule.mockImplementation(async () => true);
    state.unscheduleCron.mockImplementation(async () => true);
    state.enqueueWebhookRun.mockImplementation(async () => "wh-job-1");
    state.startAutomationRun.mockImplementation(async () => {
      state.callOrder.push("start_automation_run");
      return "run-1";
    });
  });

  it("computes UTC 2027-01-31 13:15 -> '0 0 1 2 *' as 2027-02-01 (not 2028) plus zones, DST, and boundaries", () => {
    const jan31Utc = new Date("2027-01-31T13:15:00.000Z");
    expect(computeNextCronRun("0 0 1 2 *", "UTC", jan31Utc)?.toISOString()).toBe(
      "2027-02-01T00:00:00.000Z",
    );
    expect(computeNextCronRun("0 0 1 2 *", "Asia/Shanghai", jan31Utc)?.toISOString()).toBe(
      "2027-01-31T16:00:00.000Z",
    );
    expect(computeNextCronRun("0 0 1 2 *", "America/New_York", jan31Utc)?.toISOString()).toBe(
      "2027-02-01T05:00:00.000Z",
    );
    expect(
      computeNextCronRun("0 0 1 2 *", "Asia/Shanghai", new Date("2027-01-31T16:00:00.000Z"))?.toISOString(),
    ).toBe("2028-01-31T16:00:00.000Z");
    expect(
      computeNextCronRun("0 0 1 2 *", "UTC", new Date("2027-01-31T23:59:59.999Z"))?.toISOString(),
    ).toBe("2027-02-01T00:00:00.000Z");
    expect(
      computeNextCronRun("0 9 * * *", "UTC", new Date("2027-01-31T09:00:00.500Z"))?.toISOString(),
    ).toBe("2027-02-01T09:00:00.000Z");

    // DST spring forward (normal and skipped gap hour) and fall back (normal and repeated hour).
    expect(
      computeNextCronRun("0 9 * * *", "America/New_York", new Date("2026-03-08T05:00:00.000Z"))?.toISOString(),
    ).toBe("2026-03-08T13:00:00.000Z");
    expect(
      computeNextCronRun("30 2 * * *", "America/New_York", new Date("2026-03-08T06:00:00.000Z"))?.toISOString(),
    ).toBe("2026-03-08T07:30:00.000Z");
    expect(
      computeNextCronRun("0 9 * * *", "America/New_York", new Date("2026-11-01T04:00:00.000Z"))?.toISOString(),
    ).toBe("2026-11-01T14:00:00.000Z");
    expect(
      computeNextCronRun("30 1 * * *", "America/New_York", new Date("2026-11-01T04:00:00.000Z"))?.toISOString(),
    ).toBe("2026-11-01T05:30:00.000Z");
    // Half-hour DST transition (Australia/Lord_Howe).
    expect(
      computeNextCronRun("0 2 * * *", "Australia/Lord_Howe", new Date("2026-10-03T15:00:00.000Z"))?.toISOString(),
    ).toBe("2026-10-03T16:00:00.000Z");
    // Leap day.
    expect(
      computeNextCronRun("0 0 29 2 *", "UTC", new Date("2027-01-31T13:15:00.000Z"))?.toISOString(),
    ).toBe("2028-02-29T00:00:00.000Z");
  });

  it("rejects invalid cron expressions, impossible dates, non-5-field strings, invalid zones, and invalid dates", () => {
    for (const bad of [
      "",
      "   ",
      "0 9 * *",
      "0 9 * * * *",
      "0 0 30 2 *",
      "0 0 31 4 *",
      "0 9 * * 8",
      "0 24 * * *",
      "0 9 * * FUNDAY",
      "@daily",
    ]) {
      expect(parseCronExpression(bad).ok).toBe(false);
      expect(computeNextCronRun(bad, "UTC", new Date("2027-01-31T13:15:00.000Z"))).toBeNull();
    }
    expect(computeNextCronRun("0 0 1 2 *", "Mars/Olympus", new Date("2027-01-31T13:15:00.000Z"))).toBeNull();
    expect(computeNextCronRun("0 0 1 2 *", "GMT+8", new Date("2027-01-31T13:15:00.000Z"))).toBeNull();
    expect(computeNextCronRun("0 0 1 2 *", "UTC", new Date("invalid"))).toBeNull();

    expect(
      buildCronUpdatePatch(
        {
          name: "Broken",
          cronExpression: null,
          timezone: "UTC",
          prompt: "p",
          modelJson: null,
          permissionMode: "plan",
          enabled: false,
          configJson: {},
        },
        { enabled: true },
      ).ok,
    ).toBe(false);
    expect(
      buildCronUpdatePatch(
        {
          name: "Bad tz",
          cronExpression: "0 9 * * *",
          timezone: "Mars/Olympus",
          prompt: "p",
          modelJson: null,
          permissionMode: "plan",
          enabled: false,
          configJson: {},
        },
        { enabled: true },
      ).ok,
    ).toBe(false);
  });

  it("updates lastRunAt and nextRunAt after dispatch without clobbering concurrent schedule changes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2027-01-31T13:15:00.000Z"));
    state.crons.push({
      id: "cron-feb",
      userId: "user-1",
      kind: "cron",
      name: "Feb Report",
      cronExpression: "0 0 1 2 *",
      timezone: "UTC",
      prompt: "Generate report",
      modelJson: null,
      permissionMode: "plan",
      enabled: true,
      nextRunAt: new Date("2027-02-01T00:00:00.000Z"),
      lastRunAt: null,
      configJson: {},
    });

    await runCronTask("cron-feb");

    expect(state.callOrder).toEqual(["start_automation_run", "update_automation_job"]);
    expect((state.crons[0]!.lastRunAt as Date).toISOString()).toBe("2027-01-31T13:15:00.000Z");
    expect((state.crons[0]!.nextRunAt as Date).toISOString()).toBe("2027-02-01T00:00:00.000Z");

    // Concurrent schedule change mid-dispatch must not be overwritten.
    state.callOrder = [];
    const newNext = new Date("2027-03-01T00:00:00.000Z");
    state.startAutomationRun.mockImplementationOnce(async () => {
      state.crons[0]!.cronExpression = "0 0 1 3 *";
      state.crons[0]!.nextRunAt = newNext;
      return "run-2";
    });
    await runCronTask("cron-feb");
    expect((state.crons[0]!.nextRunAt as Date).toISOString()).toBe(newNext.toISOString());
  });
});

describe("Audit 28: transactional cron registration compensation & durable-only webhooks", () => {
  beforeEach(() => {
    state.crons = [];
    state.webhooks = [];
    state.conversations = [];
    state.agentRuns = [];
    state.prefs = [];
    state.nextId = 1;
    state.failCommit = false;
    state.onInsertConversationConflict = null;
    state.throwOnLegacyClaimUniqueViolation = false;
    vi.clearAllMocks();
    state.syncCronSchedule.mockImplementation(async () => true);
    state.unscheduleCron.mockImplementation(async () => true);
    state.enqueueWebhookRun.mockImplementation(async () => "wh-job-1");
  });

  it("rolls back create when schedule registration fails or throws, in the same transaction on commit failure", async () => {
    state.syncCronSchedule.mockResolvedValueOnce(false);
    const failed = await createCronJob({
      userId: "user-1",
      name: "Daily",
      cronExpression: "0 0 1 2 *",
      timezone: "UTC",
      prompt: "Run",
    });
    expect(failed).toMatchObject({ ok: false, status: 503, code: "scheduler_unavailable" });
    expect(state.crons).toHaveLength(0);

    state.syncCronSchedule.mockRejectedValueOnce(new Error("pg-boss down"));
    const threw = await createCronJob({
      userId: "user-1",
      name: "Daily",
      cronExpression: "0 0 1 2 *",
      timezone: "UTC",
      prompt: "Run",
    });
    expect(threw).toMatchObject({ ok: false, status: 503, code: "scheduler_unavailable" });
    expect(state.crons).toHaveLength(0);
    expect(state.syncCronSchedule).toHaveBeenLastCalledWith(
      expect.objectContaining({ cronExpression: "0 0 1 2 *", timezone: "UTC" }),
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    expect(state.unscheduleCron).not.toHaveBeenCalled();

    state.unscheduleCron.mockClear();
    state.failCommit = true;
    await expect(
      createCronJob({
        userId: "user-1",
        name: "Daily",
        cronExpression: "0 0 1 2 *",
        timezone: "UTC",
        prompt: "Run",
      }),
    ).rejects.toThrow("simulated commit failure");
    expect(state.crons).toHaveLength(0);
    expect(state.syncCronSchedule).toHaveBeenLastCalledWith(
      expect.objectContaining({ cronExpression: "0 0 1 2 *", timezone: "UTC" }),
      expect.objectContaining({ insert: expect.any(Function) }),
    );
    expect(state.unscheduleCron).not.toHaveBeenCalled();
  });

  it("atomically rolls back update and delete while handling disabled schedules cleanly", async () => {
    state.crons.push({
      id: "cron-1",
      userId: "user-1",
      kind: "cron",
      name: "Original",
      cronExpression: "0 9 * * *",
      timezone: "UTC",
      prompt: "Prompt",
      modelJson: null,
      permissionMode: "plan",
      enabled: true,
      nextRunAt: new Date("2027-02-01T09:00:00.000Z"),
      lastRunAt: null,
      configJson: {},
    });
    state.conversations.push({
      id: "conv-1",
      ownerUserId: "user-1",
      kind: "automation",
      automationKey: cronAutomationKey("cron-1"),
      title: "Original",
    });

    // Failed reschedule rolls back both cron row and renamed conversation title.
    state.syncCronSchedule.mockResolvedValueOnce(false);
    const badReschedule = await updateCronJob({
      userId: "user-1",
      jobId: "cron-1",
      rawPatch: { name: "Renamed", cronExpression: "0 10 * * *" },
      allowUnrestricted: true,
    });
    expect(badReschedule).toMatchObject({ ok: false, status: 503, code: "scheduler_unavailable" });
    expect(state.crons[0]!.name).toBe("Original");
    expect(state.crons[0]!.cronExpression).toBe("0 9 * * *");
    expect(state.conversations[0]!.title).toBe("Original");

    // Failed unschedule on disable rolls back enabled -> true.
    state.unscheduleCron.mockResolvedValueOnce(false);
    const badDisable = await updateCronJob({
      userId: "user-1",
      jobId: "cron-1",
      rawPatch: { enabled: false },
      allowUnrestricted: true,
    });
    expect(badDisable).toMatchObject({ ok: false, status: 503, code: "scheduler_unavailable" });
    expect(state.crons[0]!.enabled).toBe(true);

    // Failed unschedule on delete preserves the enabled row.
    state.unscheduleCron.mockResolvedValueOnce(false);
    const badDelete = await deleteCronJob("user-1", "cron-1");
    expect(badDelete).toMatchObject({ ok: false, status: 503, code: "scheduler_unavailable" });
    expect(state.crons).toHaveLength(1);

    // Both writes use the same database transaction. No second connection may race a rollback.
    state.failCommit = true;
    await expect(deleteCronJob("user-1", "cron-1")).rejects.toThrow("simulated commit failure");
    expect(state.crons).toHaveLength(1);
    expect(state.unscheduleCron).toHaveBeenLastCalledWith("cron-1", expect.objectContaining({ delete: expect.any(Function) }));
    expect(state.crons[0]).toMatchObject({
      id: "cron-1", enabled: true, cronExpression: "0 9 * * *", timezone: "UTC",
    });

    // Successful disable, then editing schedule while disabled must NOT register.
    const disabled = await updateCronJob({
      userId: "user-1",
      jobId: "cron-1",
      rawPatch: { enabled: false },
      allowUnrestricted: true,
    });
    expect(disabled.ok).toBe(true);
    state.syncCronSchedule.mockClear();
    state.syncCronSchedule.mockResolvedValue(false);
    const editedDisabled = await updateCronJob({
      userId: "user-1",
      jobId: "cron-1",
      rawPatch: { cronExpression: "0 12 * * *" },
      allowUnrestricted: true,
    });
    expect(editedDisabled.ok).toBe(true);
    expect(state.syncCronSchedule).not.toHaveBeenCalled();
    expect(state.crons[0]!.nextRunAt).toBeNull();

    // Re-enable failure rolls back enabled=false.
    const badEnable = await updateCronJob({
      userId: "user-1",
      jobId: "cron-1",
      rawPatch: { enabled: true },
      allowUnrestricted: true,
    });
    expect(badEnable).toMatchObject({ ok: false, status: 503, code: "scheduler_unavailable" });
    expect(state.crons[0]!.enabled).toBe(false);

    // Deleting an already-disabled row succeeds even when unscheduleCron returns false.
    state.unscheduleCron.mockResolvedValueOnce(false);
    const deletedDisabled = await deleteCronJob("user-1", "cron-1");
    expect(deletedDisabled).toEqual({ ok: true, deletedId: "cron-1" });
    expect(state.crons).toHaveLength(0);
  });

  it("returns HTTP 503 on cron registration failure and rejects webhooks without durable acceptance", async () => {
    const app = makeApp();
    state.syncCronSchedule.mockResolvedValueOnce(false);
    const createRes = await app.request("/api/automations/crons", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Daily",
        cronExpression: "0 0 1 2 *",
        timezone: "UTC",
        prompt: "Run",
      }),
    });
    expect(createRes.status).toBe(503);
    expect(await createRes.json()).toMatchObject({
      error: { code: "scheduler_unavailable" },
    });

    const token = "ovo_wh_secret_token_123456";
    state.webhooks.push({
      id: "wh-1",
      userId: "user-1",
      name: "CI Hook",
      tokenHash: sha256Hex(token),
      tokenPrefix: token.slice(0, 16),
      encryptedSigningSecret: null,
      prompt: "Handle CI",
      modelJson: null,
      permissionMode: "plan",
      enabled: true,
      lastTriggeredAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });

    const body = JSON.stringify({ event: "push" });

    state.enqueueWebhookRun.mockResolvedValueOnce(null);
    const nullRes = await app.request("/api/webhooks/wh-1", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ovo-webhook-token": token,
      },
      body,
    });
    expect(nullRes.status).toBe(503);
    expect(await nullRes.json()).toMatchObject({
      error: { code: "scheduler_unavailable" },
    });

    state.enqueueWebhookRun.mockRejectedValueOnce(new Error("queue write failed"));
    const throwRes = await app.request("/api/webhooks/wh-1", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ovo-webhook-token": token,
      },
      body,
    });
    expect(throwRes.status).toBe(503);

    state.enqueueWebhookRun.mockResolvedValueOnce("durable-job-9");
    const okRes = await app.request("/api/webhooks/wh-1", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ovo-webhook-token": token,
      },
      body,
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ ok: true, jobId: "durable-job-9" });
  });

  it("keeps scheduler/boss.ts free of static task/runtime cycles and has no local webhook fallback", async () => {
    const bossSrc = readFileSync(
      resolve(process.cwd(), "src/scheduler/boss.ts"),
      "utf8",
    );
    expect(bossSrc).not.toMatch(/^\s*import\s+[\s\S]*?from\s+["']\.\/tasks\.js["']/m);
    expect(bossSrc).not.toMatch(/^\s*import\s+[\s\S]*?from\s+["']\.\.\/agent\/approval-resume\.js["']/m);
    expect(bossSrc).not.toContain("void runWebhookTask(");

    const realBoss = await vi.importActual<typeof import("../src/scheduler/boss.js")>(
      "../src/scheduler/boss.js",
    );
    expect(await realBoss.syncCronSchedule({ jobId: "j1", cronExpression: "0 9 * * *" })).toBe(false);
    expect(await realBoss.unscheduleCron("j1")).toBe(false);
    expect(await realBoss.enqueueWebhookRun("wh-1", { ok: true })).toBeNull();
    expect(state.startAutomationRun).not.toHaveBeenCalled();
  });
});

describe("Audit 29: stable automation identity, concurrent idempotency, rename, and Dream source check", () => {
  beforeEach(() => {
    state.crons = [];
    state.webhooks = [];
    state.conversations = [];
    state.agentRuns = [];
    state.prefs = [];
    state.nextId = 1;
    state.failCommit = false;
    state.onInsertConversationConflict = null;
    state.throwOnLegacyClaimUniqueViolation = false;
    vi.clearAllMocks();
    state.syncCronSchedule.mockImplementation(async () => true);
    state.unscheduleCron.mockImplementation(async () => true);
    state.startAutomationRun.mockImplementation(async () => "run-1");
  });

  it("separates same-title automations, preserves history across rename, and converges on insert conflict", async () => {
    state.crons.push(
      {
        id: "job-a",
        userId: "user-1",
        kind: "cron",
        name: "Daily Check",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        prompt: "Check A",
        modelJson: null,
        permissionMode: "plan",
        enabled: true,
        nextRunAt: null,
        lastRunAt: null,
        configJson: {},
      },
      {
        id: "job-b",
        userId: "user-1",
        kind: "cron",
        name: "Daily Check",
        cronExpression: "0 10 * * *",
        timezone: "UTC",
        prompt: "Check B",
        modelJson: null,
        permissionMode: "plan",
        enabled: true,
        nextRunAt: null,
        lastRunAt: null,
        configJson: {},
      },
    );

    await runCronTask("job-a");
    await runCronTask("job-b");
    expect(state.conversations).toHaveLength(2);
    const convA = state.conversations.find((c) => c.automationKey === cronAutomationKey("job-a"));
    const convB = state.conversations.find((c) => c.automationKey === cronAutomationKey("job-b"));
    expect(convA?.id).toBeTruthy();
    expect(convB?.id).toBeTruthy();
    expect(convA?.id).not.toBe(convB?.id);

    // Renaming job-a updates the same conversation title and keeps the same conversation ID.
    const renamed = await updateCronJob({
      userId: "user-1",
      jobId: "job-a",
      rawPatch: { name: "Morning Check" },
      allowUnrestricted: true,
    });
    expect(renamed.ok).toBe(true);
    expect(state.conversations.find((c) => c.id === convA!.id)?.title).toBe("Morning Check");
    await runCronTask("job-a");
    expect(state.startAutomationRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationId: convA!.id, sourceRef: "job-a" }),
    );
    expect(state.conversations).toHaveLength(2);

    // Webhook rename updates the same conversation title keyed by webhook:<id>.
    state.webhooks.push({
      id: "wh-1",
      userId: "user-1",
      name: "Old Hook",
      tokenHash: sha256Hex("t"),
      tokenPrefix: "ovo_wh_1",
      encryptedSigningSecret: null,
      prompt: "Run",
      modelJson: null,
      permissionMode: "plan",
      enabled: true,
      lastTriggeredAt: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await runWebhookTask("wh-1", { hello: "world" });
    const whConv = state.conversations.find((c) => c.automationKey === webhookAutomationKey("wh-1"));
    expect(whConv?.title).toBe("Webhook Old Hook");
    const app = makeApp();
    const patchWh = await app.request("/api/automations/webhooks/wh-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "New Hook" }),
    });
    expect(patchWh.status).toBe(200);
    expect(state.conversations.find((c) => c.id === whConv!.id)?.title).toBe("Webhook New Hook");

    // Concurrent first-insert conflict resolves to the winning row.
    state.onInsertConversationConflict = () => {
      state.conversations.push({
        id: "winner-conv",
        ownerUserId: "user-1",
        kind: "automation",
        automationKey: "cron:race-job",
        title: "Race",
      });
    };
    const resolved = await getOrCreateAutomationConversation({
      userId: "user-1",
      automationKey: "cron:race-job",
      triggerSource: "cron",
      sourceRef: "race-job",
      title: "Race",
    });
    expect(resolved).toBe("winner-conv");
  });

  it("adopts unmixed legacy history by source, preserves mixed legacy records, and keeps cron 'Dream' separate", async () => {
    // Legacy unmixed cron conversation (even with a stale title and a web follow-up).
    state.conversations.push({
      id: "legacy-clean",
      ownerUserId: "user-1",
      kind: "automation",
      automationKey: null,
      title: "Old Name",
    });
    state.agentRuns.push(
      {
        id: "r1",
        conversationId: "legacy-clean",
        userId: "user-1",
        triggerSource: "cron",
        sourceRef: "job-legacy",
      },
      {
        id: "r2",
        conversationId: "legacy-clean",
        userId: "user-1",
        triggerSource: "web",
        sourceRef: null,
      },
    );
    const adoptedId = await getOrCreateAutomationConversation({
      userId: "user-1",
      automationKey: cronAutomationKey("job-legacy"),
      triggerSource: "cron",
      sourceRef: "job-legacy",
      title: "Renamed Legacy",
    });
    expect(adoptedId).toBe("legacy-clean");
    expect(state.conversations[0]!.automationKey).toBe("cron:job-legacy");
    expect(state.conversations[0]!.title).toBe("Renamed Legacy");

    // Legacy mixed conversation titled "Dream" (contains both Dream and a colliding cron run).
    state.conversations.push({
      id: "legacy-mixed",
      ownerUserId: "user-1",
      kind: "automation",
      automationKey: null,
      title: "Dream",
    });
    state.agentRuns.push(
      {
        id: "r3",
        conversationId: "legacy-mixed",
        userId: "user-1",
        triggerSource: "cron",
        sourceRef: "dream",
      },
      {
        id: "r4",
        conversationId: "legacy-mixed",
        userId: "user-1",
        triggerSource: "cron",
        sourceRef: "impostor-cron",
      },
    );
    const dreamConvId = await getOrCreateAutomationConversation({
      userId: "user-1",
      automationKey: "dream",
      triggerSource: "cron",
      sourceRef: "dream",
      title: "Dream",
    });
    expect(dreamConvId).not.toBe("legacy-mixed");
    expect(state.conversations.find((c) => c.id === "legacy-mixed")?.automationKey).toBeNull();

    // A cron job named "Dream" stays on cron:<id> and never uses automationKey "dream".
    state.crons.push({
      id: "impostor-2",
      userId: "user-1",
      kind: "cron",
      name: "Dream",
      cronExpression: "0 3 * * *",
      timezone: "UTC",
      prompt: "Pretend dream",
      modelJson: null,
      permissionMode: "plan",
      enabled: true,
      nextRunAt: null,
      lastRunAt: null,
      configJson: {},
    });
    await runCronTask("impostor-2");
    const impostorConv = state.conversations.find((c) => c.automationKey === "cron:impostor-2");
    expect(impostorConv).toBeTruthy();
    expect(impostorConv?.id).not.toBe(dreamConvId);
    expect(state.startAutomationRun).toHaveBeenLastCalledWith(
      expect.objectContaining({ conversationId: impostorConv!.id, sourceRef: "impostor-2" }),
    );

    // Unique violation race during legacy claim falls back cleanly to the winner.
    state.conversations.push({
      id: "legacy-raced",
      ownerUserId: "user-1",
      kind: "automation",
      automationKey: null,
      title: "Raced",
    });
    state.agentRuns.push({
      id: "r5",
      conversationId: "legacy-raced",
      userId: "user-1",
      triggerSource: "cron",
      sourceRef: "job-raced",
    });
    state.throwOnLegacyClaimUniqueViolation = true;
    const racedResult = await getOrCreateAutomationConversation({
      userId: "user-1",
      automationKey: "cron:job-raced",
      triggerSource: "cron",
      sourceRef: "job-raced",
      title: "Raced",
    });
    expect(racedResult).toBe("winner-raced");
    expect(state.conversations.find((c) => c.id === "legacy-raced")?.automationKey).toBeNull();

    // Dream detection in runtime.ts checks source, never title.
    const runtimeSrc = readFileSync(
      resolve(process.cwd(), "src/agent/runtime.ts"),
      "utf8",
    );
    expect(runtimeSrc).not.toContain('conversation.title === "Dream"');
    expect(runtimeSrc).toContain('run.sourceRef === "dream"');
    expect(runtimeSrc).toContain('run.triggerSource === "cron"');
    expect(runtimeSrc).toContain('conversation.automationKey === "dream"');

    // Also sanity-check runDreamTask exits cleanly when digest is empty without creating duplicates.
    state.prefs.push({ userId: "user-1", dreamJson: { enabled: true } });
    await runDreamTask("user-1");
  });
});
