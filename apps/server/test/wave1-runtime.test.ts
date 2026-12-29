import { beforeEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => {
  const selectQueue: unknown[] = [];
  const updateQueue: unknown[] = [];
  const insertQueue: unknown[] = [];
  const updatedSets: unknown[] = [];
  const insertedValues: unknown[] = [];
  const resolveSubagentModelMock = vi.fn();
  const validateReasoningForModelMock = vi.fn(
    (_modelId: string, candidate?: string | null) =>
      candidate && candidate !== "provider-default" ? candidate : undefined,
  );
  const canAccessModelCredentialMock = vi.fn(async () => true);

  const makeChain = (queue: unknown[], record?: (v: unknown) => void) => {
    const chain: Record<string, unknown> = {};
    const nextValue = () => (queue.length > 0 ? queue.shift() : []);
    chain.from = vi.fn(() => chain);
    chain.where = vi.fn(() => chain);
    chain.orderBy = vi.fn(() => chain);
    chain.limit = vi.fn(() => Promise.resolve(nextValue()));
    chain.returning = vi.fn(() => Promise.resolve(nextValue()));
    chain.set = vi.fn((vals: unknown) => {
      record?.(vals);
      return chain;
    });
    chain.values = vi.fn((vals: unknown) => {
      record?.(vals);
      return chain;
    });
    chain.then = (
      resolve: (v: unknown) => unknown,
      reject?: (e: unknown) => unknown,
    ) => Promise.resolve(nextValue()).then(resolve, reject);
    return chain;
  };

  const dbMock = {
    select: vi.fn(() => makeChain(selectQueue)),
    update: vi.fn(() => makeChain(updateQueue, (v) => updatedSets.push(v))),
    insert: vi.fn(() => makeChain(insertQueue, (v) => insertedValues.push(v))),
    delete: vi.fn(() => makeChain([])),
    transaction: vi.fn(async (fn: (tx: typeof dbMock) => Promise<unknown>) => fn(dbMock)),
    execute: vi.fn(async () => ({ rows: [] })),
  };

  return {
    selectQueue,
    updateQueue,
    insertQueue,
    updatedSets,
    insertedValues,
    dbMock,
    resolveSubagentModelMock,
    validateReasoningForModelMock,
    canAccessModelCredentialMock,
  };
});

vi.mock("../src/db/index.js", () => ({
  db: hoisted.dbMock,
  pool: {},
}));

vi.mock("../src/agent/run-resources.js", () => ({
  resolveSubagentModel: hoisted.resolveSubagentModelMock,
  validateReasoningForModel: hoisted.validateReasoningForModelMock,
}));

vi.mock("../src/security/access.js", () => ({
  canAccessModelCredential: hoisted.canAccessModelCredentialMock,
}));

import {
  MAX_NOTIFY_AFTER_SECONDS,
  MIN_NOTIFY_AFTER_SECONDS,
  backgroundExecLogRelPath,
  backgroundExecWorkspaceLogPath,
  checkDueBackgroundTaskNotifications,
  clampNotifyAfterSeconds,
  clearRunWakeups,
  drainRunWakeups,
  enqueueRunWakeup,
  extractUtf8Tail,
  formatBackgroundTaskNotice,
  killBackgroundTask,
  registerBackgroundTask,
  removeTaskWakeupsEverywhere,
  unregisterBackgroundTask,
} from "../src/agent/background-tasks.js";
import {
  registerActiveRun,
  unregisterActiveRun,
} from "../src/agent/active-runs.js";
import {
  createManageTasksHandler,
  createRunSubagentHandler,
  formatSubagentTurnSummary,
} from "../src/agent/subagent-runner.js";
import { createLiveOutputTail } from "../src/agent/sandbox.js";
import { isWarmSandboxEligibleRun } from "../src/agent/runtime.js";

function makeBaseSubagentCtx() {
  return {
    conversationId: "conv-w1",
    userId: "user-w1",
    runId: "run-w1",
    permissionMode: "build" as const,
    unattended: false,
    triggerSource: "web" as const,
    workspaceId: "ws-w1",
    workspacePrefix: "users/user-w1/ws",
    storage: {} as never,
    sandboxProvider: {
      enabled: false,
      kind: "disabled" as const,
      create: async () => {
        throw new Error("disabled");
      },
    },
    isGroupChannel: false,
  };
}

describe("wave1 runtime upgrades", () => {
  beforeEach(() => {
    hoisted.selectQueue.length = 0;
    hoisted.updateQueue.length = 0;
    hoisted.insertQueue.length = 0;
    hoisted.updatedSets.length = 0;
    hoisted.insertedValues.length = 0;
    vi.clearAllMocks();
    clearRunWakeups("run-w1");
    unregisterBackgroundTask("task-hb-1");
    unregisterBackgroundTask("task-kill-1");
    unregisterActiveRun("run-w1");
  });

  it("clamps notifyAfterSeconds into [10, 3600] and treats invalid/non-positive as null", () => {
    expect(clampNotifyAfterSeconds(undefined)).toBeNull();
    expect(clampNotifyAfterSeconds(null)).toBeNull();
    expect(clampNotifyAfterSeconds(0)).toBeNull();
    expect(clampNotifyAfterSeconds(-30)).toBeNull();
    expect(clampNotifyAfterSeconds(Number.NaN)).toBeNull();
    expect(clampNotifyAfterSeconds(Number.POSITIVE_INFINITY)).toBeNull();
    expect(clampNotifyAfterSeconds(3)).toBe(MIN_NOTIFY_AFTER_SECONDS);
    expect(clampNotifyAfterSeconds(10)).toBe(10);
    expect(clampNotifyAfterSeconds(42.6)).toBe(43);
    expect(clampNotifyAfterSeconds(99999)).toBe(MAX_NOTIFY_AFTER_SECONDS);
  });

  it("builds deterministic bg log paths and UTF-8-safe tail snippets", () => {
    expect(backgroundExecLogRelPath("abc-123")).toBe(".offload/bg-abc-123.log");
    expect(backgroundExecWorkspaceLogPath("abc-123")).toBe(
      "/workspaces/default/.offload/bg-abc-123.log",
    );

    const text = "header line\n" + "中文日志🙂".repeat(120) + "\nfinal error line";
    const tail = extractUtf8Tail(text, 64);
    expect(tail).not.toContain("\uFFFD");
    expect(Buffer.byteLength(tail, "utf8")).toBeLessThanOrEqual(64);
    expect(tail).toContain("final error line");
    expect(extractUtf8Tail("short", 100)).toBe("short");
  });

  it("formats <background_task_progress> and log metadata cleanly and supersedes progress on completion", () => {
    const progressNotice = {
      taskId: "bg-exec-1",
      kind: "exec",
      role: "exec (server)",
      status: "running" as const,
      noticeKind: "progress" as const,
      elapsedSeconds: 45,
      logPath: "/workspaces/default/.offload/bg-bg-exec-1.log",
      logTail: 'line 1\nquote "test"',
      steps: 0,
      toolCallCount: 0,
      summary: "",
    };
    const xml = formatBackgroundTaskNotice(progressNotice);
    expect(xml).toContain("<background_task_progress");
    expect(xml).toContain('task_id="bg-exec-1"');
    expect(xml).toContain('kind="exec"');
    expect(xml).toContain('elapsed_seconds="45"');
    expect(xml).toContain('log_path="/workspaces/default/.offload/bg-bg-exec-1.log"');
    expect(xml).toContain(`log_tail="line 1\\nquote 'test'"`);
    expect(xml).toContain("</background_task_progress>");

    const failedXml = formatBackgroundTaskNotice({
      taskId: "bg-exec-2",
      kind: "exec",
      role: "exec (server)",
      status: "failed",
      logPath: "/workspaces/default/.offload/bg-bg-exec-2.log",
      logTail: "Traceback: boom",
      steps: 1,
      toolCallCount: 1,
      summary: "exit_code: 1",
      errorCode: "exit_1",
      errorMessage: "Command exited with code 1",
    });
    expect(failedXml).toContain('log_path="/workspaces/default/.offload/bg-bg-exec-2.log"');
    expect(failedXml).toContain("Traceback: boom");

    enqueueRunWakeup("run-w1", progressNotice);
    // Duplicate progress ignored.
    enqueueRunWakeup("run-w1", { ...progressNotice, elapsedSeconds: 90 });
    expect(drainRunWakeups("run-w1")).toHaveLength(1);

    // Completion supersedes pending progress notice for the same taskId.
    enqueueRunWakeup("run-w1", progressNotice);
    enqueueRunWakeup("run-w1", {
      taskId: "bg-exec-1",
      kind: "exec",
      role: "exec (server)",
      status: "completed",
      steps: 1,
      toolCallCount: 1,
      summary: "ok",
    });
    const drained = drainRunWakeups("run-w1");
    expect(drained).toHaveLength(1);
    expect(drained[0]?.status).toBe("completed");

    enqueueRunWakeup("run-w1", progressNotice);
    expect(removeTaskWakeupsEverywhere("bg-exec-1")).toBe(1);
    expect(drainRunWakeups("run-w1")).toHaveLength(0);
  });

  it("fires notify_at heartbeat once via CAS without killing the running command", async () => {
    const abort = new AbortController();
    registerBackgroundTask({
      taskId: "task-hb-1",
      conversationId: "conv-w1",
      parentRunId: "run-w1",
      userId: "user-w1",
      abort,
      getLogTail: () => "step 3/10 building...",
    });

    const startedAt = new Date(Date.now() - 32_000);
    const now = new Date();
    const fakeDb = {
      update: vi.fn(() => {
        const chain: Record<string, unknown> = {};
        chain.set = vi.fn((vals: Record<string, unknown>) => {
          expect(vals).toMatchObject({ notifyAt: null });
          expect(vals.status).toBeUndefined();
          return chain;
        });
        chain.where = vi.fn(() => chain);
        chain.returning = vi.fn(async () => [
          {
            id: "task-hb-1",
            conversationId: "conv-w1",
            parentRunId: "run-w1",
            userId: "user-w1",
            kind: "exec",
            role: "Shell Exec",
            modelId: null,
            targetDevice: "server",
            status: "running",
            logPath: "/workspaces/default/.offload/bg-task-hb-1.log",
            resultSummary: null,
            steps: 0,
            toolCallCount: 0,
            startedAt,
          },
        ]);
        return chain;
      }),
    };

    const firedActive = await checkDueBackgroundTaskNotifications({
      now,
      database: fakeDb as never,
      hasActiveRun: (id) => id === "run-w1",
    });
    expect(firedActive).toBe(1);
    expect(abort.signal.aborted).toBe(false);
    const notices = drainRunWakeups("run-w1");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      taskId: "task-hb-1",
      kind: "exec",
      status: "running",
      noticeKind: "progress",
      elapsedSeconds: 32,
      logTail: "step 3/10 building...",
    });

    // When parent run is no longer active, falls back to onProgressWakeup callback.
    const onProgressWakeup = vi.fn(async () => undefined);
    const firedDetached = await checkDueBackgroundTaskNotifications({
      now,
      database: fakeDb as never,
      hasActiveRun: () => false,
      onProgressWakeup,
    });
    expect(firedDetached).toBe(1);
    expect(onProgressWakeup).toHaveBeenCalledTimes(1);
    expect(onProgressWakeup).toHaveBeenCalledWith(
      "conv-w1",
      expect.objectContaining({ taskId: "task-hb-1", noticeKind: "progress" }),
    );
    expect(abort.signal.aborted).toBe(false);
  });

  it("handles killBackgroundTask quiet default, quiet=false notice, and CAS already_finished race", async () => {
    // 1. not_found
    hoisted.selectQueue.push([]);
    await expect(
      killBackgroundTask("missing", "user-w1", "conv-w1"),
    ).resolves.toMatchObject({ ok: false, outcome: "not_found" });

    // 2. already_finished before update
    hoisted.selectQueue.push([
      { id: "task-done", userId: "user-w1", conversationId: "conv-w1", status: "completed" },
    ]);
    await expect(
      killBackgroundTask("task-done", "user-w1", "conv-w1"),
    ).resolves.toMatchObject({
      ok: true,
      outcome: "already_finished",
      status: "completed",
      alreadyFinished: true,
      quiet: true,
    });
    expect(hoisted.dbMock.update).not.toHaveBeenCalled();

    // 3. CAS race lost (row finished between SELECT and UPDATE)
    hoisted.selectQueue.push(
      [{ id: "task-race", userId: "user-w1", conversationId: "conv-w1", status: "running" }],
      [{ id: "task-race", userId: "user-w1", conversationId: "conv-w1", status: "completed" }],
    );
    hoisted.updateQueue.push([]);
    await expect(
      killBackgroundTask("task-race", "user-w1", "conv-w1"),
    ).resolves.toMatchObject({
      ok: true,
      outcome: "already_finished",
      status: "completed",
      alreadyFinished: true,
    });

    // 4. Default quiet=true cancels task, clears notifyAt/wakePending, aborts handle, removes queued wakeup
    const abort = new AbortController();
    registerBackgroundTask({
      taskId: "task-kill-1",
      conversationId: "conv-w1",
      parentRunId: "run-w1",
      userId: "user-w1",
      abort,
    });
    enqueueRunWakeup("run-w1", {
      taskId: "task-kill-1",
      kind: "exec",
      role: "Shell Exec",
      status: "running",
      noticeKind: "progress",
      steps: 0,
      toolCallCount: 0,
      summary: "",
    });
    hoisted.selectQueue.push([
      { id: "task-kill-1", userId: "user-w1", conversationId: "conv-w1", status: "running" },
    ]);
    hoisted.updateQueue.push([
      {
        id: "task-kill-1",
        kind: "exec",
        role: "Shell Exec",
        modelId: null,
        parentRunId: "run-w1",
        conversationId: "conv-w1",
        steps: 0,
        toolCallCount: 0,
        resultSummary: null,
        logPath: null,
      },
    ]);
    const quietRes = await killBackgroundTask("task-kill-1", "user-w1", "conv-w1");
    expect(quietRes).toEqual({
      ok: true,
      outcome: "cancelled",
      status: "cancelled",
      alreadyFinished: false,
      quiet: true,
    });
    expect(abort.signal.aborted).toBe(true);
    expect(drainRunWakeups("run-w1")).toHaveLength(0);
    expect(hoisted.updatedSets.at(-1)).toMatchObject({
      status: "cancelled",
      wakePending: false,
      notifyAt: null,
    });

    // 5. Explicit quiet=false sets wakePending=true and enqueues cancelled notice on active parent run
    const timer = setInterval(() => undefined, 60_000);
    timer.unref?.();
    registerActiveRun("run-w1", { abort: new AbortController(), leaseTimer: timer });
    registerBackgroundTask({
      taskId: "task-kill-1",
      conversationId: "conv-w1",
      parentRunId: "run-w1",
      userId: "user-w1",
      abort: new AbortController(),
    });
    hoisted.selectQueue.push([
      { id: "task-kill-1", userId: "user-w1", conversationId: "conv-w1", status: "running" },
    ]);
    hoisted.updateQueue.push([
      {
        id: "task-kill-1",
        kind: "exec",
        role: "Shell Exec",
        modelId: null,
        parentRunId: "run-w1",
        conversationId: "conv-w1",
        steps: 0,
        toolCallCount: 0,
        resultSummary: null,
        logPath: "/workspaces/default/.offload/bg-task-kill-1.log",
      },
    ]);
    const noisyRes = await killBackgroundTask("task-kill-1", "user-w1", "conv-w1", {
      quiet: false,
    });
    expect(noisyRes).toMatchObject({ ok: true, outcome: "cancelled", quiet: false });
    expect(hoisted.updatedSets.at(-1)).toMatchObject({
      status: "cancelled",
      wakePending: true,
      notifyAt: null,
    });
    const wakeups = drainRunWakeups("run-w1");
    expect(wakeups).toHaveLength(1);
    expect(wakeups[0]).toMatchObject({
      taskId: "task-kill-1",
      status: "cancelled",
      logPath: "/workspaces/default/.offload/bg-task-kill-1.log",
    });
  });

  it("appends explicit resume note when subagent hits maxSteps and skips it on normal stop", () => {
    const hitStop = formatSubagentTurnSummary(
      { text: "Partial findings", stoppedBy: "stop-condition", finishReason: "tool-calls", steps: Array(15).fill({}) },
      15,
      "sub-42",
    );
    expect(hitStop.hitStepLimit).toBe(true);
    expect(hitStop.summary).toContain("Partial findings");
    expect(hitStop.summary).toContain("max_steps limit (15)");
    expect(hitStop.summary).toContain("manage_task(action='send', task_id='sub-42'");

    const hitEmpty = formatSubagentTurnSummary(
      { text: "", finishReason: "tool-calls", steps: Array(10).fill({}) },
      10,
      "sub-empty",
    );
    expect(hitEmpty.hitStepLimit).toBe(true);
    expect(hitEmpty.summary).toContain("max_steps limit (10)");

    const cleanFinalStep = formatSubagentTurnSummary(
      { text: "All done!", stoppedBy: "model", finishReason: "stop", steps: Array(15).fill({}) },
      15,
      "sub-ok",
    );
    expect(cleanFinalStep.hitStepLimit).toBe(false);
    expect(cleanFinalStep.summary).toBe("All done!");

    const longText = "x".repeat(9000);
    const capped = formatSubagentTurnSummary(
      { text: longText, stoppedBy: "stop-condition", steps: Array(5).fill({}) },
      5,
      "sub-long",
    );
    expect(capped.summary.length).toBeLessThanOrEqual(8000);
    expect(capped.summary).toContain("manage_task(action='send', task_id='sub-long'");
  });

  it("treats empty-string and whitespace optional args as undefined in runSubagent and manageTasks", async () => {
    hoisted.resolveSubagentModelMock.mockRejectedValueOnce(
      Object.assign(new Error("stop_after_resolve"), { code: "test_stop" }),
    );
    const runSubagent = createRunSubagentHandler(makeBaseSubagentCtx());
    const subRes = await runSubagent({
      task: "Inspect logs",
      role: "   ",
      model: "",
      reasoning: "  ",
      toolCallId: "tc-empty",
    });
    expect(hoisted.resolveSubagentModelMock).toHaveBeenCalledWith(
      expect.objectContaining({
        requestedModel: undefined,
        requestedReasoning: undefined,
      }),
    );
    expect(subRes).toMatchObject({ ok: false, role: "Subagent" });

    // manage_task(send) with model: "" and reasoning: "   " preserves saved reasoning.
    const savedCred = {
      id: "cred-1",
      capability: "chat",
      provider: "openai",
      baseUrl: null,
      encryptedApiKey: "enc",
      userId: "user-w1",
      orgId: null,
      modelIdsJson: ["gpt-4.1-mini"],
    };
    hoisted.selectQueue.push(
      [
        {
          id: "sub-task-1",
          userId: "user-w1",
          conversationId: "conv-w1",
          kind: "subagent",
          status: "completed",
          subagentConversationId: "sub-conv-1",
          permissionMode: "build",
          credentialId: "cred-1",
          modelId: "gpt-4.1-mini",
          reasoning: "high",
          role: "Researcher",
          steps: 2,
          toolCallCount: 1,
        },
      ],
      [savedCred],
      [
        {
          id: "sub-task-1",
          userId: "user-w1",
          conversationId: "conv-w1",
          kind: "subagent",
          status: "completed",
          subagentConversationId: "sub-conv-1",
          permissionMode: "build",
          credentialId: "cred-1",
          modelId: "gpt-4.1-mini",
          reasoning: "high",
        },
      ],
      [{ value: 0 }],
      [{ value: 0 }],
    );
    // Fail resume slot cleanly after validating reasoning preservation.
    hoisted.updateQueue.push([]);
    const manageTasks = createManageTasksHandler(makeBaseSubagentCtx());
    await manageTasks({
      action: "send",
      taskId: "sub-task-1",
      message: "Continue",
      model: "",
      reasoning: "   ",
    });
    expect(hoisted.resolveSubagentModelMock).toHaveBeenCalledTimes(1);
    expect(hoisted.validateReasoningForModelMock).toHaveBeenCalledWith(
      "gpt-4.1-mini",
      "high",
    );

    // manage_task(kill) skips remote exec_kill when CAS reports already_finished.
    const callDeviceBuiltin = vi.fn(async () => ({}));
    hoisted.selectQueue.push(
      [
        {
          id: "exec-remote-1",
          userId: "user-w1",
          conversationId: "conv-w1",
          kind: "exec",
          targetDevice: "dev-1",
          remoteJobId: "job-99",
          status: "completed",
        },
      ],
      [
        {
          id: "exec-remote-1",
          userId: "user-w1",
          conversationId: "conv-w1",
          kind: "exec",
          targetDevice: "dev-1",
          remoteJobId: "job-99",
          status: "completed",
        },
      ],
    );
    const manageWithDevice = createManageTasksHandler({
      ...makeBaseSubagentCtx(),
      callDeviceBuiltin,
    });
    const killOut = await manageWithDevice({
      action: "kill",
      taskId: "exec-remote-1",
    });
    expect(killOut).toMatchObject({
      ok: true,
      outcome: "already_finished",
      status: "completed",
      quiet: true,
    });
    expect(callDeviceBuiltin).not.toHaveBeenCalled();
  });

  it("caps streamed live exec output tail and enables warm sandboxes for interactive heartbeat wakeups only", () => {
    const buf = createLiveOutputTail(12);
    buf.appendStdout("0123456789");
    buf.appendStdout("abcdef");
    buf.appendStderr("err-line");
    expect(buf.stdout).toBe("456789abcdef");
    expect(buf.stderr).toBe("err-line");
    expect(buf.joined()).toBe("456789abcdef\nerr-line");

    expect(isWarmSandboxEligibleRun("web", "main")).toBe(true);
    expect(isWarmSandboxEligibleRun("im", "channel_mirror")).toBe(true);
    expect(isWarmSandboxEligibleRun("approval_resume", "main")).toBe(true);
    expect(isWarmSandboxEligibleRun("heartbeat", "main")).toBe(true);
    expect(isWarmSandboxEligibleRun("heartbeat", "side_quest")).toBe(true);
    expect(isWarmSandboxEligibleRun("heartbeat", "automation")).toBe(false);
    expect(isWarmSandboxEligibleRun("cron", "automation")).toBe(false);
  });
});
