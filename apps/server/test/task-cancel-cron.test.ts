import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  crons: [] as Row[],
  tasks: [] as Row[],
  failNextCommitForJob: null as string | null,
  onLockJob: null as null | ((crons: Row[]) => void),
  syncCronSchedule: vi.fn(async (_input: { jobId: string; cronExpression: string; timezone?: string }) => true),
  unscheduleCron: vi.fn(async (_jobId: string) => true),
  startAutomationRun: vi.fn(async (_input: Record<string, unknown>) => "run-1"),
}));

vi.mock("../src/scheduler/boss.js", () => ({
  syncCronSchedule: state.syncCronSchedule,
  unscheduleCron: state.unscheduleCron,
  syncDreamSchedule: vi.fn(async () => undefined),
  syncHeartbeatSchedule: vi.fn(async () => undefined),
  enqueueWebhookRun: vi.fn(async () => null),
}));
vi.mock("../src/agent/runtime.js", () => ({
  startAutomationRun: state.startAutomationRun,
  reapStaleRuns: vi.fn(async () => 0),
}));
vi.mock("../src/voice/registry.js", () => ({ hasActiveVoiceCallAsync: vi.fn(async () => false) }));

vi.mock("../src/db/index.js", async () => {
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  const { automationJobs, backgroundTasks } = await import("../src/db/schema.js");
  let snap: { crons: Row[]; tasks: Row[] } | null = null;
  const rowsForTable = (t: unknown) => {
    const src = snap ?? state;
    return t === automationJobs ? src.crons : t === backgroundTasks ? src.tasks : [];
  };
  const inner = createPgMockDb({ rowsForTable });
  const wrapSelect = (orig: typeof inner.select) => (proj?: Record<string, unknown>) => {
    const chain = orig(proj) as Record<string, unknown>;
    const origFor = chain.for as () => unknown;
    chain.for = () => {
      if (state.onLockJob) {
        const hook = state.onLockJob;
        state.onLockJob = null;
        hook(snap ? snap.crons : state.crons);
      }
      return origFor();
    };
    return chain;
  };
  return {
    db: {
      ...inner,
      select: wrapSelect(inner.select),
      transaction: async <T>(fn: (tx: typeof inner) => Promise<T>): Promise<T> => {
        snap = { crons: state.crons.map((r) => ({ ...r })), tasks: state.tasks.map((r) => ({ ...r })) };
        try {
          const res = await fn({ ...inner, select: wrapSelect(inner.select) } as typeof inner);
          const failId = state.failNextCommitForJob;
          if (failId && snap.crons.some((c) => c.id === failId && c.enabled === false)) {
            state.failNextCommitForJob = null;
            throw new Error("simulated commit failure");
          }
          state.crons = snap.crons;
          state.tasks = snap.tasks;
          return res;
        } finally {
          snap = null;
        }
      },
    },
  };
});

import { cancelBackgroundTasksForParentRun, killBackgroundTask, reapStaleBackgroundTasks } from "../src/agent/background-tasks.js";
import { settleTask } from "../src/agent/task-completion.js";
import { cancelCronJobsOnTaskEvent } from "../src/scheduler/cron-service.js";
import { runCronTask } from "../src/scheduler/tasks.js";

const makeCron = (id: string, userId: string, cancelOnTaskId: string | null, enabled = true, extra: Row = {}): Row => ({
  id, userId, kind: "cron", name: id, cronExpression: "0 9 * * *", timezone: "UTC", prompt: "Follow up",
  modelJson: null, permissionMode: "plan", enabled, nextRunAt: enabled ? new Date("2027-02-01T09:00:00Z") : null,
  lastRunAt: null, configJson: cancelOnTaskId ? { cancelOnTaskId } : {}, ...extra,
});
const makeTask = (id: string, userId = "u1", parentRunId: string | null = "run-1"): Row => ({
  id, userId, conversationId: "conv-1", parentRunId, kind: "subagent", role: "Helper", label: id,
  status: "running", steps: 1, toolCallCount: 1, wakePending: false, startedAt: new Date("2027-01-01T00:00:00Z"),
});

describe("Audit 26: task completion cancels matching cron jobs durably", () => {
  beforeEach(() => {
    state.crons = [];
    state.tasks = [];
    state.failNextCommitForJob = null;
    state.onLockJob = null;
    vi.clearAllMocks();
    state.syncCronSchedule.mockResolvedValue(true);
    state.unscheduleCron.mockResolvedValue(true);
  });

  it("cancels same-user exact, legacy, and 'any' crons on settleTask (including sync/no-delivery) and ignores stale settlements", async () => {
    state.tasks.push(makeTask("t-1", "u1", "run-1"));
    state.crons.push(
      makeCron("c-exact", "u1", "t-1"),
      makeCron("c-legacy", "u1", null, true, { configJson: { cancel_on_task_id: "t-1" } }),
      makeCron("c-any", "u1", "any"),
      makeCron("c-other-task", "u1", "t-2"),
      makeCron("c-other-user-exact", "u2", "t-1"),
      makeCron("c-other-user-any", "u2", "any"),
      makeCron("c-already-off", "u1", "t-1", false),
    );
    await settleTask({ conversationId: "conv-1", runId: "run-1" }, "t-1", {
      status: "completed", errorCode: null, errorMessage: null, resultSummary: "done",
    });
    for (const id of ["c-exact", "c-legacy", "c-any"]) {
      expect(state.crons.find((c) => c.id === id)).toMatchObject({ enabled: false, nextRunAt: null });
    }
    for (const id of ["c-other-task", "c-other-user-exact", "c-other-user-any"]) {
      expect(state.crons.find((c) => c.id === id)?.enabled).toBe(true);
    }
    expect(state.unscheduleCron.mock.calls.map((c) => c[0]).sort()).toEqual(["c-any", "c-exact", "c-legacy"]);

    // Duplicate/stale settlement must not re-fire or cancel a newly added job.
    state.crons.push(makeCron("c-late", "u1", "t-1"));
    state.unscheduleCron.mockClear();
    await settleTask({ conversationId: "conv-1", runId: "run-1" }, "t-1", {
      status: "completed", errorCode: null, errorMessage: null, resultSummary: "dup",
    });
    expect(state.crons.find((c) => c.id === "c-late")?.enabled).toBe(true);
    expect(state.unscheduleCron).not.toHaveBeenCalled();
  });

  it("ignores progress/empty events and cancels on kill, parent cancel, and stale task reap", async () => {
    state.tasks.push(makeTask("t-kill"), makeTask("t-parent", "u1", "run-p"), makeTask("t-reap"));
    state.crons.push(makeCron("c-kill", "u1", "t-kill"), makeCron("c-parent", "u1", "t-parent"), makeCron("c-reap", "u1", "t-reap"));

    expect(await cancelCronJobsOnTaskEvent("u1", { taskId: "t-kill", eventType: "progress" })).toEqual({ cancelledIds: [], unscheduleFailedIds: [] });
    expect(await cancelCronJobsOnTaskEvent("u1", { taskId: "   ", eventType: "completed" })).toEqual({ cancelledIds: [], unscheduleFailedIds: [] });

    expect((await killBackgroundTask("t-kill", "u1", "conv-1")).outcome).toBe("cancelled");
    expect((await killBackgroundTask("t-kill", "u1", "conv-1")).outcome).toBe("already_finished");
    expect(await cancelBackgroundTasksForParentRun("run-p")).toBe(1);
    expect(state.crons.find((c) => c.id === "c-reap")?.enabled).toBe(true);
    expect(await reapStaleBackgroundTasks({ startup: true })).toBe(1);
    for (const id of ["c-kill", "c-parent", "c-reap"]) {
      expect(state.crons.find((c) => c.id === id)).toMatchObject({ enabled: false, nextRunAt: null });
    }
    expect(state.unscheduleCron.mock.calls.map((c) => c[0])).toEqual(["c-kill", "c-parent", "c-reap"]);
  });

  it("keeps durable disable on unschedule failure, rolls back atomically on commit failure, re-checks under lock, and prevents ghost runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      state.crons.push(makeCron("c-changed", "u1", "t-9"), makeCron("c-false", "u1", "t-9"), makeCron("c-throw", "u1", "t-9"));
      state.unscheduleCron.mockImplementation(async (jobId) => {
        if (jobId === "c-false") return false;
        if (jobId === "c-throw") throw new Error("boss offline");
        return true;
      });
      state.onLockJob = (crons) => {
        const changed = crons.find((c) => c.id === "c-changed");
        if (changed) changed.configJson = { cancelOnTaskId: "t-other" };
        const outer = state.crons.find((c) => c.id === "c-changed");
        if (outer) outer.configJson = { cancelOnTaskId: "t-other" };
      };
      const res = await cancelCronJobsOnTaskEvent("u1", { taskId: "t-9", eventType: "failed" });
      expect(res.cancelledIds.sort()).toEqual(["c-false", "c-throw"]);
      expect(res.unscheduleFailedIds.sort()).toEqual(["c-false", "c-throw"]);
      expect(state.crons.find((c) => c.id === "c-changed")?.enabled).toBe(true);
      expect(state.crons.find((c) => c.id === "c-false")).toMatchObject({ enabled: false, nextRunAt: null });
      expect(state.crons.find((c) => c.id === "c-throw")).toMatchObject({ enabled: false, nextRunAt: null });
      expect(warn).toHaveBeenCalledTimes(2);

      // Commit failure on c-commit rolls back the pg-boss operation while still cancelling c-ok.
      state.crons = [makeCron("c-commit", "u1", "t-10"), makeCron("c-ok", "u1", "t-10")];
      state.unscheduleCron.mockResolvedValue(true);
      state.failNextCommitForJob = "c-commit";
      await expect(cancelCronJobsOnTaskEvent("u1", { taskId: "t-10", eventType: "completed" })).rejects.toThrow("simulated commit failure");
      expect(state.crons.find((c) => c.id === "c-commit")?.enabled).toBe(true);
      expect(state.crons.find((c) => c.id === "c-ok")).toMatchObject({ enabled: false, nextRunAt: null });
      expect(state.unscheduleCron).toHaveBeenCalledWith("c-commit", expect.objectContaining({ select: expect.any(Function) }));
      expect(state.crons.find(c => c.id === "c-commit")).toMatchObject({ cronExpression: "0 9 * * *", timezone: "UTC" });
      expect(state.syncCronSchedule).not.toHaveBeenCalled();
      expect(errLog).toHaveBeenCalledTimes(1);

      // Ghost execution trigger on disabled cron does not run and self-heals via unscheduleCron.
      state.unscheduleCron.mockClear();
      await runCronTask("c-ok");
      expect(state.startAutomationRun).not.toHaveBeenCalled();
      expect(state.unscheduleCron).toHaveBeenCalledWith("c-ok");

      // Re-enabled cron racing ghost cleanup must not be unscheduled.
      state.unscheduleCron.mockClear();
      state.crons.push(makeCron("c-reenabled", "u1", null, false));
      state.onLockJob = (crons) => {
        const row = crons.find((c) => c.id === "c-reenabled");
        if (row) row.enabled = true;
      };
      await runCronTask("c-reenabled");
      expect(state.startAutomationRun).not.toHaveBeenCalled();
      expect(state.unscheduleCron).not.toHaveBeenCalled();

      // No static cycle back from scheduler modules to agent modules.
      expect(readFileSync(resolve(process.cwd(), "src/scheduler/cron-service.ts"), "utf8")).not.toMatch(/from\s+["']\.\.\/agent\//);
    } finally {
      warn.mockRestore();
      errLog.mockRestore();
    }
  });
});
