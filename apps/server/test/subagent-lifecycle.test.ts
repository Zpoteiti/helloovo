import { beforeEach, describe, expect, it, vi } from "vitest";
import { createManageTasksHandler, createRunSubagentHandler } from "../src/agent/subagent-runner.js";
import {
  drainRunWakeups,
  drainSubagentSteers,
  enqueueSubagentSteer,
  hasActiveBackgroundTask,
  initBackgroundTasksCluster,
  killBackgroundTask,
  reapStaleBackgroundTasks,
  registerBackgroundTask,
  reserveSubagentResumeSlot,
  unregisterBackgroundTask,
} from "../src/agent/background-tasks.js";
import { getRedisClient, publishJson, REDIS_CHANNELS } from "../src/infra/redis.js";
import { registerActiveRun, unregisterActiveRun } from "../src/agent/active-runs.js";
import { claimTaskCompletions, freshTaskNotices, settleTask, taskCompletionNotice } from "../src/agent/task-completion.js";

type Row = Record<string, unknown>;

const state = vi.hoisted(() => ({
  tasks: [] as Row[],
  sessions: [] as Row[],
  clone: vi.fn(),
  append: vi.fn(),
  history: vi.fn(),
  generate: vi.fn(),
  capabilities: vi.fn(),
  cleanup: vi.fn(),
  wake: vi.fn(),
  voice: vi.fn(),
  resolve: vi.fn(),
  tools: vi.fn(),
}));

vi.mock("../src/db/index.js", async () => {
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  const { conversations, backgroundTasks, providerCredentials } = await import("../src/db/schema.js");
  function rowsForTable(table: unknown) {
    if (table === conversations) return state.sessions;
    if (table === backgroundTasks) return state.tasks;
    if (table === providerCredentials) return [];
    throw new Error("Unexpected table in subagent lifecycle test");
  }
  // Keep the actual ownership and running-state predicates, including inside transactions.
  const db = createPgMockDb({ rowsForTable });
  Object.assign(db, {
    execute: vi.fn(),
    insert: (table: unknown) => ({
      values: (row: Row) => {
        const created = { id: "new-session", ...row };
        rowsForTable(table).push(created);
        return { returning: async () => [created] };
      },
    }),
  });
  return { db };
});

vi.mock("../src/db/conversation-repo.js", async (original) => ({
  ...await original<typeof import("../src/db/conversation-repo.js")>(),
  cloneConversationMessages: state.clone,
  listMessages: state.history,
  appendMessagesAtomic: state.append,
}));
vi.mock("../src/agent/run-resources.js", () => ({ resolveSubagentModel: state.resolve }));
vi.mock("../src/models/registry.js", () => ({ createLanguageModel: vi.fn() }));
vi.mock("../src/agent/execution-helpers.js", () => ({
  resolveChatModelCapabilities: state.capabilities,
  createManagedSandbox: () => ({ cleanup: state.cleanup }),
  resolvePdfSupport: vi.fn(),
  resolveVisionSupport: vi.fn(),
  unwrapMcpPayload: vi.fn(),
}));
vi.mock("../src/agent/tools.js", () => ({
  SUBAGENT_TOOL_NAMES: ["memory_search", "read_file"],
  createFrozenTools: state.tools,
}));
vi.mock("../src/voice/registry.js", () => ({ hasActiveVoiceCallAsync: state.voice }));
vi.mock("ai", () => ({
  stepCountIs: vi.fn(),
  ToolLoopAgent: class {
    generate = state.generate;
  },
}));

const ctx = {
  conversationId: "parent", userId: "user", runId: "run",
  permissionMode: "plan" as const, triggerSource: "web" as const,
  workspaceId: "workspace", workspacePrefix: "prefix",
  isGroupChannel: true, unattended: false,
  storage: {} as never, sandboxProvider: {} as never,
  onBackgroundWakeup: state.wake,
};
const manage = createManageTasksHandler(ctx);
const saved = {
  id: "branch", conversationId: ctx.conversationId, userId: ctx.userId,
  subagentConversationId: "history", kind: "subagent", status: "completed",
  role: "Reader", label: "Inspect logs", permissionMode: "unrestricted",
  steps: 4, toolCallCount: 2, resultSummary: "saved", wakePending: false,
  startedAt: new Date(1),
};
const followup = { taskId: saved.id, message: "  next  ", background: false };
const request = { task: "Read logs", toolCallId: "call", background: true };

describe("subagent lifecycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    state.tasks.splice(0, state.tasks.length, { ...saved });
    state.sessions.length = 0;
    state.resolve.mockResolvedValue({
      credential: { id: "model-key", provider: "openai" }, modelId: "chat-model",
    });
    state.generate.mockResolvedValue({ text: "done" });
    state.history.mockResolvedValue([
      { role: "user", partsJson: [{ type: "text", text: "original" }], supersededBySeq: null },
    ]);
    state.capabilities.mockResolvedValue({ supportsVision: true, supportsPdf: false });
    state.tools.mockReturnValue({});
    state.voice.mockResolvedValue(false);
    state.wake.mockResolvedValue(undefined);
  });

  it.each(["send", "fork", "status"] as const)("blocks foreign %s before accessing history", async (action) => {
    for (const key of ["userId", "conversationId"]) {
      state.tasks[0] = { ...saved, [key]: "other" };
      expect(await manage({ ...followup, action })).toMatchObject({ ok: false, error: { code: "not_found" } });
    }
    expect(state.resolve).not.toHaveBeenCalled();
    expect(state.clone).not.toHaveBeenCalled();
    expect(state.append).not.toHaveBeenCalled();
  });

  it("clones an idle branch without spending a turn or mutating the source", async () => {
    const result = await manage({ action: "fork", taskId: saved.id, message: " " });
    expect(state.clone).toHaveBeenCalledWith("history", "new-session", expect.anything());
    expect(state.tasks[0]).toEqual(saved);
    expect(state.tasks[1]).toMatchObject({
      subagentConversationId: "new-session", status: "completed", resultSummary: "saved",
      permissionMode: "plan", steps: 4, toolCallCount: 2, wakePending: false,
    });
    expect(result).toMatchObject({
      ok: true, mode: "forked", source_task_id: saved.id, task_id: state.tasks[1]!.id, status: "completed",
    });
    expect(state.append).not.toHaveBeenCalled();
    expect(state.generate).not.toHaveBeenCalled();
  });

  it.each(["send", "fork"] as const)("clamps permissions, retains counters and continues the right branch on %s", async (action) => {
    const result = await manage({ ...followup, action });
    const isFork = action === "fork";
    const task = state.tasks.at(-1)!;
    expect(result).toMatchObject({
      ok: true, taskId: task.id, mode: isFork ? "forked" : "resumed",
      summary: "done", steps: 4, toolCallCount: 2,
    });
    expect(task).toMatchObject({ permissionMode: "plan", status: "completed", wakePending: false });
    if (isFork) expect(state.tasks[0]).toEqual(saved);
    else expect(state.clone).not.toHaveBeenCalled();
    expect(state.append).toHaveBeenCalledWith(isFork ? "new-session" : "history", [
      { role: "user", userId: ctx.userId, partsJson: [{ type: "text", text: "next" }] },
    ], expect.objectContaining({ transaction: expect.any(Function) }));
    expect(state.generate).toHaveBeenCalledWith(expect.objectContaining({ messages: [
      { role: "user", content: "original" }, { role: "user", content: "next" },
    ] }));
    expect(state.tools).toHaveBeenCalledWith(expect.objectContaining({ permissionMode: "plan", isGroupChannel: true }));
    expect(state.wake).not.toHaveBeenCalled();
    expect(state.cleanup).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("leaves completion for the active voice call when present (%s)", async (voice) => {
    state.voice.mockResolvedValue(voice);
    const run = createRunSubagentHandler({ ...ctx, forceBackground: true });
    const result = await run({ ...request, background: false });
    expect(result).toMatchObject({ ok: true, status: "running" });
    await vi.waitFor(() => expect(state.voice).toHaveBeenCalledWith("parent"));
    expect(state.tasks[1]).toMatchObject({ status: "completed", resultSummary: "done", wakePending: true });
    expect(state.wake).toHaveBeenCalledTimes(voice ? 0 : 1);
    expect(hasActiveBackgroundTask(result.taskId!)).toBe(false);
  });

  it("delivers an exec result to the active run once and atomically claims only eligible rows", async () => {
    state.tasks.push(
      { ...saved, id: "shell", parentRunId: "run", kind: "exec", status: "running", steps: 0, toolCallCount: 0 },
      { ...saved, id: "unfinished", status: "running", wakePending: true },
      { ...saved, id: "other", conversationId: "other", wakePending: true },
    );
    registerActiveRun("run", { abort: new AbortController(), leaseTimer: setInterval(() => {}, 1000) });
    const result = {
      status: "completed" as const, errorCode: null, errorMessage: null,
      logPath: "exec.log", resultSummary: "stdout",
    };
    const delivery = { kind: "exec", role: "exec (server)", logTail: "stdout" };
    try {
      await settleTask(ctx, "shell", result, delivery);
      await settleTask(ctx, "shell", { ...result, resultSummary: "duplicate" }, delivery);
      expect(drainRunWakeups("run")).toEqual([{
        ...delivery, taskId: "shell", status: "completed", summary: "stdout",
        logPath: "exec.log", steps: 1, toolCallCount: 1, errorCode: null, errorMessage: null,
      }]);
      expect(state.wake).not.toHaveBeenCalled();
      const [first, second] = await Promise.all([claimTaskCompletions("parent"), claimTaskCompletions("parent")]);
      expect([...first, ...second].map(taskCompletionNotice)).toEqual([
        expect.objectContaining({ taskId: "shell", logPath: "exec.log", summary: "stdout", logTail: "stdout" }),
      ]);
      expect(state.tasks.slice(-2).map((row) => row.wakePending)).toEqual([true, true]);
    } finally {
      drainRunWakeups("run");
      unregisterActiveRun("run");
    }
  });

  it("cleans up the owned sandbox when a parent cancels before generation", async () => {
    const parentAbortSignal = AbortSignal.abort(new Error("cancelled"));
    const result = await createRunSubagentHandler({ ...ctx, parentAbortSignal })(request);
    expect(result).toMatchObject({ ok: false, error: { code: "parent_run_cancelled" } });
    expect(state.tasks[1]).toMatchObject({ status: "cancelled", wakePending: false });
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.cleanup).toHaveBeenCalledTimes(1);
    expect(hasActiveBackgroundTask(result.taskId!)).toBe(false);
  });

  it("refreshes the age of a resumed task and respects a kill while resolving capabilities", async () => {
    const gate = Promise.withResolvers<object>();
    state.capabilities.mockReturnValueOnce(gate.promise);
    const before = Date.now();
    const pending = manage({ ...followup, action: "send", background: true });
    await vi.waitFor(() => expect(state.capabilities).toHaveBeenCalled());
    const startedAt = state.tasks[0]!.startedAt as Date;
    const reaped = await reapStaleBackgroundTasks();
    const killed = await killBackgroundTask(saved.id, ctx.userId, ctx.conversationId);
    gate.resolve({});
    await pending;
    expect(startedAt.getTime()).toBeGreaterThanOrEqual(before);
    expect(reaped).toBe(0);
    expect(killed.outcome).toBe("cancelled");
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.tasks[0]).toMatchObject({ status: "cancelled", wakePending: false });
    expect(hasActiveBackgroundTask(saved.id)).toBe(false);
  });

  it("does not append an old follow-up after a replacement turn has started", async () => {
    const delayed = Promise.withResolvers<unknown[]>();
    state.history.mockReturnValueOnce(delayed.promise);
    const first = manage({ ...followup, action: "send", message: "superseded" });
    await vi.waitFor(() => expect(state.history).toHaveBeenCalled());
    await killBackgroundTask(saved.id, ctx.userId);
    expect(await manage({ ...followup, action: "send", message: "replacement" })).toMatchObject({ ok: true });
    delayed.resolve([]);
    expect(await first).toMatchObject({ ok: false, error: { code: "cancelled" } });
    expect(state.generate).toHaveBeenCalledTimes(1);
    expect(state.append).toHaveBeenCalledTimes(1);
    expect(state.append.mock.calls[0]?.[1]).toEqual([
      { role: "user", userId: ctx.userId, partsJson: [{ type: "text", text: "replacement" }] },
    ]);
    expect(state.tasks[0]).toMatchObject({ status: "completed", resultSummary: "done" });
  });

  it("does not reap a fresh turn that replaced the scanned one during Redis lookup", async () => {
    const row = state.tasks[0]!;
    row.status = "running";
    const mget = vi.spyOn(getRedisClient(), "mget").mockImplementationOnce(async () => {
      row.startedAt = new Date();
      return [null];
    });
    try {
      expect(await reapStaleBackgroundTasks()).toBe(0);
      expect(mget).toHaveBeenCalledOnce();
      expect(row.status).toBe("running");
    } finally {
      mget.mockRestore();
    }
  });

  it.each(["run", null])("ignores stale cross-replica kills, steers and completions for the same parent (%s)", async (parentRunId) => {
    initBackgroundTasksCluster();
    const taskId = saved.id;
    const slot = { ...ctx, taskId, parentRunId };
    const old = await reserveSubagentResumeSlot(slot);
    if (!old.ok) throw new Error(old.message);
    const previous = old.task.startedAt;
    await killBackgroundTask(taskId, ctx.userId);
    const turn = await reserveSubagentResumeSlot(slot);
    if (!turn.ok) throw new Error(turn.message);
    const current = turn.task.startedAt;
    const abort = new AbortController();
    registerBackgroundTask({ ...slot, abort, turnToken: String(current.getTime()) });
    const stale = { taskId, parentRunId, turnToken: String(previous.getTime()) };
    try {
      await publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, stale);
      await publishJson(REDIS_CHANNELS.CTRL_STEER_TASK, { ...stale, message: "late" });
      await settleTask({ ...ctx, runId: parentRunId, turnStartedAt: previous }, taskId, {
        status: "completed", errorCode: null, errorMessage: null, resultSummary: "late",
      });
      expect(current.getTime()).toBeGreaterThan(previous.getTime());
      expect(abort.signal.aborted).toBe(false);
      expect(drainSubagentSteers(taskId)).toEqual([]);
      expect(state.tasks[0]).toMatchObject({ status: "running", resultSummary: "saved" });
      await publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, { ...stale, turnToken: String(current.getTime()) });
      expect(abort.signal.aborted).toBe(true);
    } finally {
      unregisterBackgroundTask(taskId);
    }
  });

  it("delivers both turns of the same branch exactly once via memory and database", async () => {
    const seen = new Set<string>();
    registerActiveRun(ctx.runId, { abort: new AbortController(), leaseTimer: setInterval(() => {}, 1000) });
    try {
      for (const text of ["first", "second"]) {
        state.generate.mockResolvedValueOnce({ text });
        expect(await manage({ ...followup, action: "send", background: true }))
          .toMatchObject({ ok: true, status: "running" });
        await vi.waitFor(() => expect(state.tasks[0]?.wakePending).toBe(true));
        const dbNotices = (await claimTaskCompletions(ctx.conversationId)).map(taskCompletionNotice);
        const memoryNotices = drainRunWakeups(ctx.runId);
        expect(memoryNotices).toHaveLength(1);
        expect(dbNotices).toHaveLength(1);
        expect(freshTaskNotices([...memoryNotices, ...dbNotices], seen))
          .toEqual([expect.objectContaining({ summary: text })]);
      }
    } finally {
      drainRunWakeups(ctx.runId);
      unregisterActiveRun(ctx.runId);
    }
  });

  it("does not remove a replacement turn's local handle, queued steers or running state", async () => {
    const gate = Promise.withResolvers<{ text: string }>();
    state.generate.mockReturnValueOnce(gate.promise);
    const result = await createRunSubagentHandler(ctx)(request);
    const taskId = result.taskId!;
    const replacement = new AbortController();
    registerBackgroundTask({
      taskId, userId: ctx.userId, conversationId: ctx.conversationId, parentRunId: ctx.runId,
      abort: replacement,
    });
    try {
      enqueueSubagentSteer(taskId, "for replacement");
      gate.resolve({ text: "late result" });
      await vi.waitFor(() => expect(state.cleanup).toHaveBeenCalledTimes(1));
      expect(hasActiveBackgroundTask(taskId)).toBe(true);
      expect(drainSubagentSteers(taskId)).toEqual(["for replacement"]);
      expect(state.tasks[1]?.status).toBe("running");
      expect(state.wake).not.toHaveBeenCalled();
    } finally {
      unregisterBackgroundTask(taskId);
    }
  });

  it("does not delete a resumed turn's heartbeat on a different replica", async () => {
    const gate = Promise.withResolvers<{ text: string }>();
    state.generate.mockReturnValueOnce(gate.promise);
    const result = await createRunSubagentHandler(ctx)(request);
    const key = `ovo:task:${result.taskId}:alive`;
    const redis = getRedisClient();
    expect(await redis.get(key)).toBeTruthy();
    await redis.set(key, "replacement-owner", "EX", 45);
    Object.assign(state.tasks[1]!, { parentRunId: "different-parent" });
    gate.resolve({ text: "late result" });
    await vi.waitFor(() => expect(state.cleanup).toHaveBeenCalledTimes(1));
    expect(await redis.get(key)).toBe("replacement-owner");
  });

  it.each([
    { parentRunId: "run", status: "cancelled" },
    { parentRunId: "different-parent", status: "running" },
  ])("does not notify or overwrite a task already cancelled or resumed ($status)", async (replacement) => {
    const gate = Promise.withResolvers<{ text: string }>();
    state.generate.mockReturnValueOnce(gate.promise);
    const result = await createRunSubagentHandler(ctx)(request);
    expect(hasActiveBackgroundTask(result.taskId!)).toBe(true);
    Object.assign(state.tasks[1]!, replacement, { wakePending: false });
    gate.resolve({ text: "late answer" });
    await vi.waitFor(() => expect(state.cleanup).toHaveBeenCalledTimes(1));
    expect(state.tasks[1]).toMatchObject({ ...replacement, wakePending: false });
    expect(state.wake).not.toHaveBeenCalled();
    expect(hasActiveBackgroundTask(result.taskId!)).toBe(false);
  });
});
