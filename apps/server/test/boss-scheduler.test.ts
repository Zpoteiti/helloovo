import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const bossState = vi.hoisted(() => ({
  workers: new Map<string, (jobs: Array<{ data?: unknown }>) => Promise<void>>(),
  schedule: vi.fn(async (..._args: unknown[]) => undefined),
  unschedule: vi.fn(async (..._args: unknown[]) => undefined),
  send: vi.fn(async (..._args: unknown[]): Promise<string | null> => "boss-job-1"),
  createQueue: vi.fn(async (..._args: unknown[]) => undefined),
  start: vi.fn(async () => undefined),
  stop: vi.fn(async () => undefined),
  on: vi.fn(),
  prefs: [] as Array<Record<string, unknown>>,
  crons: [] as Array<Record<string, unknown>>,
  runCronTask: vi.fn(async (_jobId: string) => undefined),
  runWebhookTask: vi.fn(async (_id: string, _payload: unknown) => undefined),
  runHeartbeatTask: vi.fn(async (_userId: string) => undefined),
  runDreamTask: vi.fn(async (_userId: string) => undefined),
  runReaperTask: vi.fn(async () => 0),
  processApprovalResume: vi.fn(async (_id: string) => "executed"),
  recoverWaitingApprovals: vi.fn(async (_enqueue: (id: string) => Promise<unknown>) => undefined),
  queueApprovalResume: vi.fn(async () => "queued"),
}));

vi.mock("pg-boss", () => ({
  PgBoss: class MockPgBoss {
    on = bossState.on;
    start = bossState.start;
    stop = bossState.stop;
    createQueue = bossState.createQueue;
    schedule = bossState.schedule;
    unschedule = bossState.unschedule;
    send = bossState.send;
    async work(name: string, handler: (jobs: Array<{ data?: unknown }>) => Promise<void>) {
      bossState.workers.set(name, handler);
    }
  },
}));

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  return {
    pool: { query: vi.fn(async () => ({ rows: [{ "?column?": 1 }] })) },
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: async () =>
            table === schema.userPreferences
              ? bossState.prefs
              : table === schema.automationJobs
                ? bossState.crons
                : [],
        }),
      }),
    },
  };
});

vi.mock("../src/scheduler/tasks.js", () => ({
  runCronTask: bossState.runCronTask,
  runWebhookTask: bossState.runWebhookTask,
  runHeartbeatTask: bossState.runHeartbeatTask,
  runDreamTask: bossState.runDreamTask,
  runReaperTask: bossState.runReaperTask,
}));

vi.mock("../src/agent/approval-resume.js", () => ({
  processApprovalResume: bossState.processApprovalResume,
  recoverWaitingApprovals: bossState.recoverWaitingApprovals,
  queueApprovalResume: bossState.queueApprovalResume,
}));

import {
  QUEUE_APPROVAL_RESUME,
  QUEUE_CRON,
  QUEUE_DREAM,
  QUEUE_HEARTBEAT,
  QUEUE_REAPER,
  QUEUE_WEBHOOK,
  enqueueWebhookRun,
  startScheduler,
  stopScheduler,
  syncCronSchedule,
  unscheduleCron,
} from "../src/scheduler/boss.js";

describe("boss scheduler lifecycle, dynamic dispatch, and failure propagation", () => {
  beforeEach(() => {
    bossState.workers.clear();
    bossState.prefs = [];
    bossState.crons = [];
    vi.clearAllMocks();
    bossState.schedule.mockImplementation(async () => undefined);
    bossState.unschedule.mockImplementation(async () => undefined);
    bossState.send.mockImplementation(async () => "boss-job-1");
  });

  afterEach(async () => {
    await stopScheduler();
  });

  it("resyncs enabled and disabled schedules without aborting on failure and dispatches dynamically", async () => {
    bossState.prefs = [
      {
        userId: "u-off",
        timezone: "UTC",
        heartbeatJson: { interval: "off", prompt: "", model: null, permissionMode: "plan" },
        dreamJson: { enabled: false, timeOfDay: "03:00", model: null },
      },
    ];
    bossState.crons = [
      { id: "c-bad", enabled: true, cronExpression: "0 9 * * *", timezone: "UTC" },
      { id: "c-good", enabled: true, cronExpression: "0 10 * * *", timezone: "UTC" },
      { id: "c-disabled", enabled: false, cronExpression: "0 11 * * *", timezone: "UTC" },
    ];
    bossState.schedule.mockImplementation(async (_q, _expr, data) => {
      if ((data as { jobId?: string } | undefined)?.jobId === "c-bad") {
        throw new Error("bad schedule");
      }
    });

    const started = await startScheduler();
    expect(started).toEqual({ started: true });

    expect(bossState.unschedule).toHaveBeenCalledWith(QUEUE_HEARTBEAT, "heartbeat-u-off");
    expect(bossState.unschedule).toHaveBeenCalledWith(QUEUE_DREAM, "dream-u-off");
    expect(bossState.unschedule).toHaveBeenCalledWith(QUEUE_CRON, "cron-c-disabled");
    expect(bossState.schedule).toHaveBeenCalledWith(
      QUEUE_CRON,
      "0 10 * * *",
      { jobId: "c-good" },
      { key: "cron-c-good", tz: "UTC" },
    );

    // Workers dynamically import task and approval-resume modules at dispatch time.
    await bossState.workers.get(QUEUE_CRON)?.([{ data: { jobId: "c-good" } }]);
    await bossState.workers.get(QUEUE_WEBHOOK)?.([{ data: { webhookId: "w-1", payload: { ok: true } } }]);
    await bossState.workers.get(QUEUE_HEARTBEAT)?.([{ data: { userId: "u-1" } }]);
    await bossState.workers.get(QUEUE_DREAM)?.([{ data: { userId: "u-1" } }]);
    await bossState.workers.get(QUEUE_REAPER)?.([{ data: {} }]);
    await bossState.workers.get(QUEUE_APPROVAL_RESUME)?.([{ data: { approvalId: "a-1" } }]);

    expect(bossState.runCronTask).toHaveBeenCalledWith("c-good");
    expect(bossState.runWebhookTask).toHaveBeenCalledWith("w-1", { ok: true });
    expect(bossState.runHeartbeatTask).toHaveBeenCalledWith("u-1");
    expect(bossState.runDreamTask).toHaveBeenCalledWith("u-1");
    expect(bossState.runReaperTask).toHaveBeenCalledTimes(1);
    expect(bossState.recoverWaitingApprovals).toHaveBeenCalledTimes(1);
    expect(bossState.processApprovalResume).toHaveBeenCalledWith("a-1");

    // Failed schedule / unschedule return false explicitly.
    bossState.schedule.mockRejectedValueOnce(new Error("schedule boom"));
    expect(await syncCronSchedule({ jobId: "j-x", cronExpression: "0 9 * * *" })).toBe(false);
    bossState.unschedule.mockRejectedValueOnce(new Error("unschedule boom"));
    expect(await unscheduleCron("j-x")).toBe(false);

    // Durable webhook enqueue forwards job ID and never runs locally on null/failure.
    expect(await enqueueWebhookRun("w-1", { a: 1 })).toBe("boss-job-1");
    bossState.send.mockResolvedValueOnce(null);
    expect(await enqueueWebhookRun("w-1", { a: 2 })).toBeNull();
    expect(bossState.runWebhookTask).toHaveBeenCalledTimes(1);
  });
});
