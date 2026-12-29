import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InMemoryRedis } from "./helpers/in-memory-redis.js";

const mockState = vi.hoisted(() => ({
  dueRows: [] as Array<Record<string, unknown>>,
  managedSandboxInputs: [] as Array<Record<string, unknown>>,
  subagentRows: new Map<string, Record<string, unknown>>(),
}));

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  return {
    db: {
      select: () => ({
        from: (table: unknown) => ({
          where: () => ({
            limit: async () => {
              if (table === schema.backgroundTasks) {
                return [...mockState.subagentRows.values()];
              }
              return [];
            },
          }),
        }),
      }),
      update: () => ({
        set: () => ({
          where: () => ({
            returning: async () => mockState.dueRows,
          }),
        }),
      }),
      insert: () => ({
        values: () => ({
          returning: async () => [{ id: "conv-sub" }],
        }),
      }),
    },
  };
});

vi.mock("../src/agent/execution-helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/execution-helpers.js")>();
  return {
    ...actual,
    createManagedSandbox: vi.fn((input: Record<string, unknown>) => {
      mockState.managedSandboxInputs.push(input);
      return {
        getSandbox: async () => {
          throw new Error("stop-after-sandbox-create");
        },
        onCloudFileWrite: async () => undefined,
        afterSandboxExec: async () => undefined,
        cleanup: async () => undefined,
      };
    }),
  };
});

import { setRedisClientsForTests } from "../src/infra/redis.js";
import {
  checkDueBackgroundTaskNotifications,
  getActiveBackgroundTaskLogTailAsync,
  registerBackgroundTask,
  taskTailKey,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
} from "../src/agent/background-tasks.js";
import {
  createManageTasksHandler,
  isSubagentWarmSandboxEligible,
} from "../src/agent/subagent-runner.js";

describe("cross-replica bg exec live tail & subagent shared warm sandbox", () => {
  let redis: InMemoryRedis;

  beforeEach(() => {
    redis = new InMemoryRedis();
    setRedisClientsForTests(redis, redis);
    mockState.dueRows = [];
    mockState.managedSandboxInputs = [];
    mockState.subagentRows.clear();
  });

  afterEach(() => {
    unregisterBackgroundTask("t-local");
    unregisterBackgroundTask("t-empty");
    setRedisClientsForTests(null, null);
  });

  it("mirrors non-empty tail immediately to Redis, reads remotely, and deletes on unregister", async () => {
    const setSpy = vi.spyOn(redis, "set");
    const delSpy = vi.spyOn(redis, "del");

    registerBackgroundTask({
      taskId: "t-local",
      conversationId: "conv-1",
      parentRunId: "run-1",
      userId: "u1",
      abort: new AbortController(),
      getLogTail: () => "step 1\nstep 2\n",
    });
    await new Promise((r) => setTimeout(r, 10));

    expect(setSpy).toHaveBeenCalledWith(
      taskTailKey("t-local"),
      "step 1\nstep 2\n",
      "EX",
      45,
    );
    expect(await getActiveBackgroundTaskLogTailAsync("t-local")).toBe("step 1\nstep 2\n");

    // Simulate another HA replica that only has the Redis key (not in local activeTasks).
    await redis.set(taskTailKey("t-remote"), "remote build line 42\n", "EX", 45);
    expect(await getActiveBackgroundTaskLogTailAsync("t-remote")).toBe("remote build line 42\n");

    // Unregister deletes both alive and tail keys.
    unregisterBackgroundTask("t-local");
    await new Promise((r) => setTimeout(r, 10));
    expect(delSpy).toHaveBeenCalledWith("ovo:task:t-local:alive", taskTailKey("t-local"));
    expect(await redis.get(taskTailKey("t-local"))).toBeNull();
  });

  it("includes Redis-mirrored live tail in checkDueBackgroundTaskNotifications and manage_task status", async () => {
    await redis.set(taskTailKey("t-bg-ha"), "compiling module 7/10...\n", "EX", 45);
    const row = {
      id: "t-bg-ha",
      conversationId: "conv-1",
      parentRunId: "run-parent",
      userId: "u1",
      kind: "exec",
      role: "exec (server)",
      label: "build",
      modelId: null,
      provider: null,
      reasoning: null,
      targetDevice: "server",
      remoteJobId: null,
      subagentConversationId: null,
      status: "running",
      steps: 0,
      toolCallCount: 0,
      logPath: "/workspaces/default/.offload/bg-t-bg-ha.log",
      notifyAt: new Date("2026-12-29T00:00:00Z"),
      resultSummary: null,
      errorMessage: null,
      startedAt: new Date("2026-12-29T00:00:00Z"),
      finishedAt: null,
    };
    mockState.dueRows = [row];
    const emitted: BackgroundTaskNotice[] = [];
    const count = await checkDueBackgroundTaskNotifications({
      now: new Date("2026-12-29T00:00:30Z"),
      hasActiveRun: () => false,
      onProgressWakeup: async (_convId, notice) => {
        emitted.push(notice);
      },
    });
    expect(count).toBe(1);
    expect(emitted[0]?.logTail).toBe("compiling module 7/10...\n");

    mockState.subagentRows.set(row.id, row);
    const manageTasks = createManageTasksHandler({
      conversationId: "conv-1",
      userId: "u1",
      runId: "run-1",
      permissionMode: "build",
      unattended: false,
      triggerSource: "web",
      workspaceId: "ws-1",
      workspacePrefix: "users/u1/workspace",
      storage: {} as never,
      sandboxProvider: { enabled: false, kind: "disabled", create: async () => { throw new Error("off"); } },
      isGroupChannel: false,
    });
    const statusRes = (await manageTasks({ action: "status", taskId: "t-bg-ha" })) as {
      ok: boolean;
      task: { logTail: string | null };
    };
    expect(statusRes.ok).toBe(true);
    expect(statusRes.task.logTail).toBe("compiling module 7/10...\n");
  });

  it("enables shared warm sandbox for interactive/heartbeat background subagents and disables it for cron/dream", () => {
    expect(isSubagentWarmSandboxEligible("conv-1", "web")).toBe(true);
    expect(isSubagentWarmSandboxEligible("conv-1", "im")).toBe(true);
    expect(isSubagentWarmSandboxEligible("conv-1", "heartbeat")).toBe(true);
    expect(isSubagentWarmSandboxEligible("conv-1", "approval_resume")).toBe(true);
    expect(isSubagentWarmSandboxEligible("conv-1", "cron")).toBe(false);
    expect(isSubagentWarmSandboxEligible("conv-1", "dream" as never)).toBe(false);
    expect(isSubagentWarmSandboxEligible("", "web")).toBe(false);
  });
});
