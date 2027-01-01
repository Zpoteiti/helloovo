import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  ASK_QUESTION_MAX_OPTIONS,
  ASK_QUESTION_MAX_QUESTIONS,
  ASK_QUESTION_TOOL_DESCRIPTION,
  ASK_QUESTION_TOOL_NAME,
  AskQuestionInputSchema,
  formatAskQuestionAnswers,
  isReservedOtherOptionLabel,
  normalizeAskQuestions,
  validateAskQuestionAnswers,
} from "@helloovo/shared";

const mockState = vi.hoisted(() => ({
  user: { id: "user-1", email: "user@example.com", name: "User" },
  prefs: { heartbeatJson: null, dreamJson: null },
  crons: [] as Array<Record<string, unknown>>,
  webhooks: [] as Array<Record<string, unknown>>,
  runs: [] as Array<Record<string, unknown>>,
  lastInsertValues: null as Record<string, unknown> | null,
  lastUpdateValues: null as Record<string, unknown> | null,
  tableRef: {
    userPreferences: null as unknown,
    automationJobs: null as unknown,
    inboundWebhooks: null as unknown,
    agentRuns: null as unknown,
  },
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...original,
    requireUser: vi.fn(async () => mockState.user),
  };
});

vi.mock("../src/scheduler/boss.js", () => ({
  syncCronSchedule: vi.fn(async () => true),
  syncDreamSchedule: vi.fn(async () => undefined),
  syncHeartbeatSchedule: vi.fn(async () => undefined),
  unscheduleCron: vi.fn(async () => true),
  enqueueWebhookRun: vi.fn(async () => "job-1"),
}));

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  mockState.tableRef.userPreferences = schema.userPreferences;
  mockState.tableRef.automationJobs = schema.automationJobs;
  mockState.tableRef.inboundWebhooks = schema.inboundWebhooks;
  mockState.tableRef.agentRuns = schema.agentRuns;

  function rowsForTable(table: unknown): Array<Record<string, unknown>> {
    if (table === schema.userPreferences) return [mockState.prefs];
    if (table === schema.automationJobs) return mockState.crons;
    if (table === schema.inboundWebhooks) return mockState.webhooks;
    if (table === schema.agentRuns) return mockState.runs.map((run) => ({ run }));
    return [];
  }

  function makeSelectChain(table: unknown) {
    const chain = {
      innerJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      for: async () => rowsForTable(table).slice(0, 1),
      limit: (n: number) => {
        const sliced = () => rowsForTable(table).slice(0, n);
        return {
          for: async () => sliced(),
          then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
            Promise.resolve(sliced()).then(onFulfilled, onRejected),
        };
      },
      then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
        Promise.resolve(rowsForTable(table)).then(onFulfilled, onRejected),
    };
    return chain;
  }

  const dbMock = {
    select: () => ({
      from: (table: unknown) => makeSelectChain(table),
    }),
    insert: (table: unknown) => ({
      values: (vals: Record<string, unknown>) => {
        mockState.lastInsertValues = vals;
        const row = {
          id: "created-1",
          enabled: true,
          createdAt: new Date("2026-12-28T00:00:00.000Z"),
          updatedAt: new Date("2026-12-28T00:00:00.000Z"),
          lastRunAt: null,
          modelJson: null,
          ...vals,
        };
        return {
          returning: async () => {
            if (table === schema.automationJobs) mockState.crons.push(row);
            return [row];
          },
          onConflictDoUpdate: async () => undefined,
        };
      },
    }),
    update: (table: unknown) => ({
      set: (vals: Record<string, unknown>) => {
        if (table === schema.inboundWebhooks || table === schema.automationJobs) {
          mockState.lastUpdateValues = vals;
        }
        return {
          where: () => ({
            returning: async () => {
              const target =
                table === schema.inboundWebhooks
                  ? mockState.webhooks
                  : table === schema.automationJobs
                    ? mockState.crons
                    : [];
              const first = target[0];
              if (!first) return [];
              const updated = { ...first, ...vals };
              target[0] = updated;
              return [updated];
            },
          }),
        };
      },
    }),
    delete: (table: unknown) => ({
      where: () => ({
        returning: async () => {
          if (table !== schema.automationJobs) return [];
          const removed = mockState.crons.shift();
          return removed ? [removed] : [];
        },
        then: (onFulfilled: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
          Promise.resolve(undefined).then(onFulfilled, onRejected),
      }),
    }),
    transaction: async <T>(fn: (tx: typeof dbMock) => Promise<T>) => fn(dbMock),
  };

  return { db: dbMock };
});

import {
  CRON_SELF_TOOL_UPDATABLE_FIELDS,
  CRON_UPDATABLE_FIELDS,
  WEBHOOK_UPDATABLE_FIELDS,
  buildCronUpdatePatch,
  buildWebhookUpdatePatch,
  computeNextCronRun,
  decorateCronJobsForModel,
  extractCancelOnTaskId,
  findJobsToCancelOnTaskEvent,
  formatDateTimeInTimezone,
  isValidTimezone,
  normalizeCancelOnTaskId,
  normalizeTimezone,
  parseCronExpression,
  shouldCancelOnTaskEvent,
} from "../src/scheduler/automation-helpers.js";
import { callSelfConfigTool, searchSelfConfigTools } from "../src/agent/self-tools.js";
import { automationRoutes } from "../src/routes/automations.js";
import { ApiHttpError } from "../src/routes/helpers.js";
import { PermissionEngine } from "../src/security/permission-engine.js";

describe("packages/shared ask_question contract", () => {
  it("exports pure JS-safe contract constants and tool description", () => {
    expect(ASK_QUESTION_TOOL_NAME).toBe("ask_question");
    expect(ASK_QUESTION_TOOL_DESCRIPTION.toLowerCase()).toContain("custom");
    expect(ASK_QUESTION_TOOL_DESCRIPTION).toContain("(Recommended)");
    expect(ASK_QUESTION_TOOL_DESCRIPTION.toLowerCase()).toContain("unattended");
    expect(ASK_QUESTION_TOOL_DESCRIPTION.toLowerCase()).toContain("group");

    const source = readFileSync(
      resolve(process.cwd(), "../../packages/shared/src/ask-question.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["']node:/);
    expect(source).not.toMatch(/process\.env|Buffer\.from/);
  });

  it("normalizes valid questions and rejects bounds, duplicates, and redundant Other options", () => {
    const valid = normalizeAskQuestions([
      {
        header: "  Database  ",
        question: "  Which database should we use?  ",
        options: [
          { label: "  PostgreSQL (Recommended) ", description: "  Relational  " },
          { label: "SQLite", description: "   " },
        ],
      },
      {
        header: "Checks",
        question: "Which checks should run?",
        options: [{ label: "Typecheck" }, { label: "Unit tests" }],
        multiple: true,
      },
    ]);
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.questions[0]).toEqual({
        header: "Database",
        question: "Which database should we use?",
        options: [
          { label: "PostgreSQL (Recommended)", description: "Relational" },
          { label: "SQLite" },
        ],
        multiple: false,
      });
      expect(valid.questions[1]?.multiple).toBe(true);
      expect(AskQuestionInputSchema.safeParse({ questions: valid.questions }).success).toBe(true);
    }

    expect(normalizeAskQuestions("not-an-array").ok).toBe(false);
    expect(normalizeAskQuestions([]).ok).toBe(false);
    expect(
      normalizeAskQuestions(
        Array.from({ length: ASK_QUESTION_MAX_QUESTIONS + 1 }, (_, i) => ({
          header: `Q${i}`,
          question: `Question ${i}?`,
          options: [{ label: "A" }],
        })),
      ).ok,
    ).toBe(false);

    expect(
      normalizeAskQuestions([
        { header: "", question: "Q?", options: [{ label: "A" }] },
      ]).ok,
    ).toBe(false);
    expect(
      normalizeAskQuestions([
        { header: "H", question: "   ", options: [{ label: "A" }] },
      ]).ok,
    ).toBe(false);
    expect(
      normalizeAskQuestions([
        {
          header: "H",
          question: "Q?",
          options: Array.from({ length: ASK_QUESTION_MAX_OPTIONS + 1 }, (_, i) => ({
            label: `Option ${i}`,
          })),
        },
      ]).ok,
    ).toBe(false);
    expect(
      normalizeAskQuestions([
        {
          header: "H",
          question: "Q?",
          options: [{ label: "Yes" }, { label: "yes" }],
        },
      ]).ok,
    ).toBe(false);

    for (const label of [
      "Other",
      "other...",
      "Other (specify)",
      "Other: write below",
      "Custom",
      "Custom answer",
      "其他",
      "其他（请说明）",
    ]) {
      expect(isReservedOtherOptionLabel(label)).toBe(true);
      const res = normalizeAskQuestions([
        { header: "H", question: "Q?", options: [{ label: "Alpha" }, { label }] },
      ]);
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.error.toLowerCase()).toContain("automatic");
    }

    expect(
      normalizeAskQuestions([
        { header: "H", question: "Q?", options: [{ label: "A" }], multiple: "yes" },
      ]).ok,
    ).toBe(false);
  });

  it("validates and formats single, multi-select, and custom answers", () => {
    const normalized = normalizeAskQuestions([
      {
        header: "DB",
        question: "Which DB?",
        options: [{ label: "PostgreSQL" }, { label: "SQLite" }],
      },
      {
        header: "Checks",
        question: 'Run "which" checks?',
        options: [{ label: "Lint" }, { label: "Tests" }],
        multiple: true,
      },
    ]);
    if (!normalized.ok) throw new Error(normalized.error);
    const { questions } = normalized;

    const okRes = validateAskQuestionAnswers(questions, [
      ["  DuckDB (custom)  "],
      ["Lint", "Tests", "Lint"],
    ]);
    expect(okRes).toEqual({
      ok: true,
      answers: [["DuckDB (custom)"], ["Lint", "Tests"]],
    });

    expect(validateAskQuestionAnswers(questions, [["PostgreSQL"]]).ok).toBe(false);
    expect(validateAskQuestionAnswers(questions, [[], ["Lint"]]).ok).toBe(false);
    expect(validateAskQuestionAnswers(questions, [["PostgreSQL", "SQLite"], ["Lint"]]).ok).toBe(
      false,
    );
    expect(validateAskQuestionAnswers(questions, [["   "], ["Lint"]]).ok).toBe(false);
    expect(
      validateAskQuestionAnswers(questions, [["a".repeat(501)], ["Lint"]]).ok,
    ).toBe(false);
    expect(
      validateAskQuestionAnswers(questions, [
        ["PostgreSQL"],
        ["Lint", "Tests", "Extra", "Overflow"],
      ]).ok,
    ).toBe(false);

    expect(formatAskQuestionAnswers(questions, [["PostgreSQL"], ["Lint", "Tests"]])).toBe(
      '"Which DB?"="PostgreSQL", "Run \\"which\\" checks?"="Lint, Tests"',
    );
    expect(formatAskQuestionAnswers(questions, [["Line 1\nLine 2"], []])).toBe(
      '"Which DB?"="Line 1 Line 2", "Run \\"which\\" checks?"="(no answer)"',
    );
  });
});

describe("automation-helpers cron parsing, timezone formatting & decoration", () => {
  it("parses valid 5-field crons and rejects malformed ones", () => {
    expect(parseCronExpression("0 9 * * *").ok).toBe(true);
    expect(parseCronExpression("*/15 8-18 * * MON-FRI").ok).toBe(true);
    expect(parseCronExpression("0 0 1 JAN,JUL 7").ok).toBe(true);

    const sunday = parseCronExpression("0 0 * * 7");
    expect(sunday.ok).toBe(true);
    if (sunday.ok) {
      expect(sunday.schedule.dayOfWeek.values.has(0)).toBe(true);
      expect(sunday.schedule.dayOfWeek.values.has(7)).toBe(false);
    }

    expect(parseCronExpression("0 9 * *").ok).toBe(false);
    expect(parseCronExpression("0 9 * * * *").ok).toBe(false);
    expect(parseCronExpression("60 9 * * *").ok).toBe(false);
    expect(parseCronExpression("*/0 9 * * *").ok).toBe(false);
    expect(parseCronExpression("0 18-8 * * *").ok).toBe(false);
    expect(parseCronExpression("0 9 * * FUNDAY").ok).toBe(false);

    expect(isValidTimezone("UTC")).toBe(true);
    expect(isValidTimezone("Asia/Shanghai")).toBe(true);
    expect(isValidTimezone("Mars/Olympus")).toBe(false);
    expect(normalizeTimezone(undefined)).toEqual({ ok: true, timezone: "UTC" });
    expect(normalizeTimezone("Mars/Olympus").ok).toBe(false);
  });

  it("computes timezone-aware next runs including DST transitions and leap day", () => {
    const shanghaiNext = computeNextCronRun(
      "0 9 * * *",
      "Asia/Shanghai",
      new Date("2026-12-28T00:00:00.000Z"),
    );
    expect(shanghaiNext?.toISOString()).toBe("2026-12-28T01:00:00.000Z");
    expect(formatDateTimeInTimezone(shanghaiNext!, "Asia/Shanghai")).toContain(
      "2026-12-28 09:00:00",
    );
    expect(formatDateTimeInTimezone(shanghaiNext!, "Asia/Shanghai")).toContain("(Asia/Shanghai)");

    // Exact match minute must advance strictly to the next day.
    const strictAfter = computeNextCronRun(
      "0 9 * * *",
      "Asia/Shanghai",
      new Date("2026-12-28T01:00:00.000Z"),
    );
    expect(strictAfter?.toISOString()).toBe("2026-12-29T01:00:00.000Z");

    // DST spring forward in America/New_York (2026-03-08: 09:00 EDT = 13:00Z).
    const springForward = computeNextCronRun(
      "0 9 * * *",
      "America/New_York",
      new Date("2026-03-08T05:00:00.000Z"),
    );
    expect(springForward?.toISOString()).toBe("2026-03-08T13:00:00.000Z");

    // DST fall back in America/New_York (2026-11-01: 09:00 EST = 14:00Z).
    const fallBack = computeNextCronRun(
      "0 9 * * *",
      "America/New_York",
      new Date("2026-11-01T04:00:00.000Z"),
    );
    expect(fallBack?.toISOString()).toBe("2026-11-01T14:00:00.000Z");

    // Midnight renders as 00:00:00 (not 24:00:00).
    expect(formatDateTimeInTimezone(new Date("2026-12-29T00:00:00.000Z"), "UTC")).toMatch(
      /^2026-12-29 00:00:00 GMT(\+0)? \(UTC\)$/,
    );

    // Leap day search across years.
    const leap = computeNextCronRun("0 0 29 2 *", "UTC", new Date("2026-12-28T00:00:00.000Z"));
    expect(leap?.toISOString()).toBe("2028-02-29T00:00:00.000Z");

    // POSIX DOM/DOW union: 15th OR Monday (2026-12-28 is a Monday).
    const union = computeNextCronRun("0 9 15 * MON", "UTC", new Date("2026-12-28T00:00:00.000Z"));
    expect(union?.toISOString()).toBe("2026-12-28T09:00:00.000Z");

    // Decoration returns UTC now, ISO UTC nextRunAt, tz-formatted nextDueAt, and cancelOnTaskId.
    const decorated = decorateCronJobsForModel(
      [
        {
          id: "c1",
          cronExpression: "0 9 * * *",
          timezone: "Asia/Shanghai",
          enabled: true,
          nextRunAt: null,
          configJson: { cancelOnTaskId: "task-42" },
        },
        {
          id: "c2",
          cronExpression: "0 9 * * *",
          timezone: "UTC",
          enabled: false,
          nextRunAt: new Date("2026-12-29T09:00:00.000Z"),
          configJson: {},
        },
      ],
      new Date("2026-12-28T00:00:00.000Z"),
    );
    expect(decorated.now).toBe("2026-12-28T00:00:00.000Z");
    expect(decorated.crons[0]?.nextRunAt).toBe("2026-12-28T01:00:00.000Z");
    expect(decorated.crons[0]?.nextDueAt).toContain("2026-12-28 09:00:00");
    expect(decorated.crons[0]?.cancelOnTaskId).toBe("task-42");
    expect(decorated.crons[1]?.nextRunAt).toBeNull();
    expect(decorated.crons[1]?.nextDueAt).toBeNull();
  });
});

describe("automation update guardrails & cancel_on_task_id helpers", () => {
  const existingCron = {
    name: "Morning brief",
    cronExpression: "0 9 * * *",
    timezone: "UTC",
    prompt: "Summarize updates",
    modelJson: null,
    permissionMode: "plan" as const,
    enabled: true,
    configJson: { cancelOnTaskId: "task-1" },
  };

  it("rejects empty, unknown-key, and no-op cron & webhook updates naming valid fields", () => {
    const emptyCron = buildCronUpdatePatch(existingCron, {});
    expect(emptyCron.ok).toBe(false);
    if (!emptyCron.ok) {
      for (const f of CRON_UPDATABLE_FIELDS) expect(emptyCron.message).toContain(f);
    }

    const wrongKeyCron = buildCronUpdatePatch(existingCron, { cron: "0 10 * * *" });
    expect(wrongKeyCron.ok).toBe(false);
    if (!wrongKeyCron.ok) {
      expect(wrongKeyCron.message).toContain("cron");
      expect(wrongKeyCron.message).toContain("cronExpression");
    }

    const noopCron = buildCronUpdatePatch(existingCron, {
      name: "Morning brief",
      enabled: true,
      cancelOnTaskId: "task-1",
    });
    expect(noopCron.ok).toBe(false);
    if (!noopCron.ok) {
      expect(noopCron.message).toContain("No effective changes");
      expect(noopCron.message).toContain("prompt");
    }

    const forbiddenMode = buildCronUpdatePatch(
      existingCron,
      { permissionMode: "unrestricted" },
      { allowUnrestricted: false },
    );
    expect(forbiddenMode).toMatchObject({ ok: false, code: "forbidden" });

    const validCron = buildCronUpdatePatch(
      existingCron,
      {
        cronExpression: "0 10 * * *",
        timezone: "Asia/Shanghai",
        cancelOnTaskId: "never",
      },
      { now: new Date("2026-12-28T00:00:00.000Z") },
    );
    expect(validCron.ok).toBe(true);
    if (validCron.ok) {
      expect(validCron.changedFields).toEqual(["cronExpression", "timezone", "cancelOnTaskId"]);
      expect(validCron.updates.configJson).toEqual({});
      expect((validCron.updates.nextRunAt as Date).toISOString()).toBe(
        "2026-12-28T02:00:00.000Z",
      );
    }

    const existingHook = {
      name: "Deploy hook",
      prompt: "Run checks",
      modelJson: { credentialId: "c1", modelId: "m1", reasoning: "provider-default" as const },
      permissionMode: "plan" as const,
      enabled: true,
    };
    const emptyHook = buildWebhookUpdatePatch(existingHook, {});
    expect(emptyHook.ok).toBe(false);
    if (!emptyHook.ok) {
      for (const f of WEBHOOK_UPDATABLE_FIELDS) expect(emptyHook.message).toContain(f);
    }

    const wrongKeyHook = buildWebhookUpdatePatch(existingHook, { title: "New" });
    expect(wrongKeyHook.ok).toBe(false);
    if (!wrongKeyHook.ok) expect(wrongKeyHook.message).toContain("name");

    const noopHook = buildWebhookUpdatePatch(existingHook, {
      model: { credentialId: "c1", modelId: "m1", reasoning: "provider-default" },
    });
    expect(noopHook.ok).toBe(false);
    if (!noopHook.ok) expect(noopHook.message).toContain("No effective changes");

    const validHook = buildWebhookUpdatePatch(existingHook, { enabled: false });
    expect(validHook.ok).toBe(true);
    if (validHook.ok) expect(validHook.changedFields).toEqual(["enabled"]);
  });

  it("matches TimerCondition-style cancel_on_task_id signals accurately", () => {
    expect(normalizeCancelOnTaskId("")).toBeNull();
    expect(normalizeCancelOnTaskId("  never  ")).toBeNull();
    expect(normalizeCancelOnTaskId(" task-9 ")).toBe("task-9");
    expect(extractCancelOnTaskId({ cancel_on_task_id: "task-legacy" })).toBe("task-legacy");
    expect(extractCancelOnTaskId({ cancelOnTaskId: "task-new" })).toBe("task-new");

    expect(shouldCancelOnTaskEvent("task-1", { taskId: "task-1", eventType: "completed" })).toBe(
      true,
    );
    expect(shouldCancelOnTaskEvent("task-1", { senderId: "task-1", eventType: "message" })).toBe(
      true,
    );
    expect(shouldCancelOnTaskEvent("task-1", { taskId: "task-2", eventType: "completed" })).toBe(
      false,
    );
    expect(shouldCancelOnTaskEvent("task-1", { taskId: "task-1", eventType: "progress" })).toBe(
      false,
    );
    expect(shouldCancelOnTaskEvent("any", { taskId: "task-9", eventType: "failed" })).toBe(true);
    expect(shouldCancelOnTaskEvent("any", { eventType: "completed" })).toBe(false);
    expect(shouldCancelOnTaskEvent("never", { taskId: "task-1", eventType: "completed" })).toBe(
      false,
    );

    const matched = findJobsToCancelOnTaskEvent(
      [
        { id: "j1", enabled: true, configJson: { cancelOnTaskId: "task-7" } },
        { id: "j2", enabled: false, configJson: { cancelOnTaskId: "task-7" } },
        { id: "j3", enabled: true, configJson: { cancelOnTaskId: "any" } },
        { id: "j4", enabled: true, configJson: {} },
      ],
      { taskId: "task-7", eventType: "completed" },
    );
    expect(matched.map((j) => j.id)).toEqual(["j1", "j3"]);
  });
});

describe("self-tools & HTTP routes integration guardrails", () => {
  beforeEach(() => {
    mockState.crons = [
      {
        id: "cron-1",
        userId: "user-1",
        kind: "cron",
        name: "Daily summary",
        cronExpression: "0 9 * * *",
        timezone: "Asia/Shanghai",
        prompt: "Summarize day",
        modelJson: null,
        permissionMode: "plan",
        enabled: true,
        nextRunAt: null,
        lastRunAt: null,
        configJson: { cancelOnTaskId: "task-5" },
      },
    ];
    mockState.webhooks = [
      {
        id: "wh-1",
        userId: "user-1",
        name: "CI Hook",
        tokenPrefix: "ovo_wh_12345678",
        prompt: "Handle CI",
        modelJson: null,
        permissionMode: "plan",
        enabled: true,
        lastTriggeredAt: null,
        createdAt: new Date("2026-12-28T00:00:00.000Z"),
        updatedAt: new Date("2026-12-28T00:00:00.000Z"),
      },
    ];
    mockState.runs = [];
    mockState.lastInsertValues = null;
    mockState.lastUpdateValues = null;
  });

  it("enforces list enrichment, validation, and update guardrails on self-tools", async () => {
    expect(searchSelfConfigTools("cron").map((t) => t.name)).toContain("ovo_cron_update");
    const engine = new PermissionEngine();
    expect(engine.evaluate({ mode: "build", toolName: "ovo_cron_update" }).verdict).toBe("ask");
    expect(engine.evaluate({ mode: "plan", toolName: "ovo_cron_update" }).verdict).toBe("deny");

    const listed = (await callSelfConfigTool("user-1", "ovo_automation_list", {})) as {
      ok: boolean;
      now: string;
      crons: Array<{ nextRunAt: string | null; nextDueAt: string | null; cancelOnTaskId: string | null }>;
    };
    expect(listed.ok).toBe(true);
    expect(Number.isNaN(Date.parse(listed.now))).toBe(false);
    expect(listed.crons[0]?.nextRunAt).toMatch(/Z$/);
    expect(listed.crons[0]?.nextDueAt).toContain("(Asia/Shanghai)");
    expect(listed.crons[0]?.cancelOnTaskId).toBe("task-5");

    const badCreate = await callSelfConfigTool("user-1", "ovo_cron_create", {
      cronExpression: "99 9 * * *",
      prompt: "Bad cron",
    });
    expect(badCreate).toMatchObject({ ok: false, error: { code: "validation_error" } });

    const emptyUpdate = await callSelfConfigTool("user-1", "ovo_cron_update", { jobId: "cron-1" });
    expect(emptyUpdate).toMatchObject({ ok: false, error: { code: "validation_error" } });

    const wrongKeyUpdate = (await callSelfConfigTool("user-1", "ovo_cron_update", {
      jobId: "cron-1",
      schedule: "0 10 * * *",
    })) as { ok: false; error: { message: string } };
    expect(wrongKeyUpdate.ok).toBe(false);
    for (const f of CRON_SELF_TOOL_UPDATABLE_FIELDS) {
      expect(wrongKeyUpdate.error.message).toContain(f);
    }

    const hiddenModelRejected = await callSelfConfigTool("user-1", "ovo_cron_update", {
      jobId: "cron-1",
      model: { credentialId: "c1", modelId: "m1" },
    });
    expect(hiddenModelRejected).toMatchObject({ ok: false, error: { code: "validation_error" } });

    const updated = (await callSelfConfigTool("user-1", "ovo_cron_update", {
      jobId: "cron-1",
      enabled: false,
    })) as { ok: true; changedFields: string[]; cron: { nextRunAt: string | null } };
    expect(updated.ok).toBe(true);
    expect(updated.changedFields).toEqual(["enabled"]);
    expect(updated.cron.nextRunAt).toBeNull();
  });

  it("enforces list enrichment and non-empty update guardrails on HTTP automation routes", async () => {
    const app = automationRoutes;
    app.onError((err, c) => {
      if (err instanceof ApiHttpError) {
        return c.json({ error: { code: err.code, message: err.message } }, err.status as never);
      }
      return c.json({ error: { code: "internal", message: err.message } }, 500);
    });

    const listRes = await app.request("/api/automations");
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      now: string;
      crons: Array<{ nextRunAt: string | null; nextDueAt: string | null }>;
    };
    expect(Number.isNaN(Date.parse(listBody.now))).toBe(false);
    expect(listBody.crons[0]?.nextRunAt).toMatch(/Z$/);
    expect(listBody.crons[0]?.nextDueAt).toContain("(Asia/Shanghai)");

    const badCronPatch = await app.request("/api/automations/crons/cron-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ schedule: "0 10 * * *" }),
    });
    expect(badCronPatch.status).toBe(400);
    const badCronPatchJson = (await badCronPatch.json()) as { error: { message: string } };
    expect(badCronPatchJson.error.message).toContain("cronExpression");

    const emptyWebhookPatch = await app.request("/api/automations/webhooks/wh-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({}),
    });
    expect(emptyWebhookPatch.status).toBe(400);
    const emptyHookJson = (await emptyWebhookPatch.json()) as { error: { message: string } };
    expect(emptyHookJson.error.message).toContain("enabled");

    const wrongKeyWebhookPatch = await app.request("/api/automations/webhooks/wh-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Wrong key" }),
    });
    expect(wrongKeyWebhookPatch.status).toBe(400);
    const wrongHookJson = (await wrongKeyWebhookPatch.json()) as { error: { message: string } };
    expect(wrongHookJson.error.message).toContain("title");
    expect(wrongHookJson.error.message).toContain("name");
    expect(mockState.lastUpdateValues).toBeNull();
  });
});
