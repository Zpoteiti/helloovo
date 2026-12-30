import { beforeEach, describe, expect, it, vi } from "vitest";
import { REPLICA_ID } from "../src/infra/redis.js";
import { claimQueuedRun, finishOwnedRun, renewRunLease } from "../src/agent/run-lease.js";
import { commandOutcome } from "../src/agent/task-completion.js";
import { cancelRun, dispatchUserMessage } from "../src/agent/runtime.js";

const state = vi.hoisted(() => ({
  runs: [] as Record<string, unknown>[],
  done: vi.fn(),
  restore: vi.fn(),
  questions: vi.fn(),
  approvals: vi.fn(),
  children: vi.fn(),
  active: vi.fn(),
  insert: vi.fn(),
}));

vi.mock("../src/db/index.js", async () => {
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  const { agentRuns, conversations } = await import("../src/db/schema.js");
  const db = createPgMockDb({
    rowsForTable: (table) => {
      if (table === agentRuns) return state.runs;
      if (table === conversations) return [{ id: "conv", kind: "main" }];
      throw new Error("Unexpected table in run lease test");
    },
  });
  Object.assign(db, { insert: () => ({ values: state.insert }) });
  return { db };
});
vi.mock("../src/db/conversation-repo.js", async (original) => ({
  ...await original<typeof import("../src/db/conversation-repo.js")>(),
  findActiveRun: state.active,
}));
vi.mock("../src/agent/approvals.js", () => ({ cancelPendingApprovalsForConversation: state.approvals }));
vi.mock("../src/agent/ask-question.js", () => ({ cancelPendingQuestionsForConversation: state.questions }));
vi.mock("../src/agent/background-tasks.js", async (original) => ({
  ...await original<typeof import("../src/agent/background-tasks.js")>(),
  cancelBackgroundTasksForParentRun: state.children,
}));
vi.mock("../src/agent/event-bus.js", () => ({ eventBus: { appendDone: state.done, restoreRun: state.restore } }));

describe("run lease ownership", () => {
  const queued = { id: "run", conversationId: "conv", status: "queued", leaseOwner: null, cancelRequested: false };

  beforeEach(() => {
    vi.resetAllMocks();
    state.runs.splice(0, state.runs.length, { ...queued });
  });

  it("allows exactly one start, heartbeat and terminal claim", async () => {
    const claims = await Promise.all([claimQueuedRun("run"), claimQueuedRun("run")]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(state.runs[0]).toMatchObject({ status: "running", leaseOwner: REPLICA_ID, startedAt: expect.any(Date) });
    expect(await renewRunLease("run")).toMatchObject({ cancelRequested: false });
    expect(await finishOwnedRun("run", "completed")).toBe("completed");
    expect(await finishOwnedRun("run", "failed")).toBeUndefined();
    expect(await renewRunLease("run")).toBeUndefined();
    expect(state.runs[0]).toMatchObject({ status: "completed", leaseOwner: null, leaseExpiresAt: null });
  });

  it.each([
    { status: "queued", cancelRequested: true },
    { status: "cancelled" },
    { status: "interrupted" },
    { status: "completed" },
    { status: "running", leaseOwner: "other" },
    { status: "waiting_approval", leaseOwner: "approval_resume:other" },
  ])("prevents stale starts and finishes after $status", async (patch) => {
    state.runs[0] = { ...queued, ...patch };
    expect(await claimQueuedRun("run")).toBeUndefined();
    expect(await renewRunLease("run")).toBeUndefined();
    expect(await finishOwnedRun("run", "completed")).toBeUndefined();
    expect(state.runs[0]).toEqual({ ...queued, ...patch });
  });

  it("honors cancellation arriving during terminal cleanup", async () => {
    await claimQueuedRun("run");
    state.runs[0]!.cancelRequested = true;
    expect(await renewRunLease("run")).toMatchObject({ cancelRequested: true });
    expect(await finishOwnedRun("run", "failed", { code: "stale", message: "late" })).toBe("cancelled");
    expect(state.runs[0]).toMatchObject({ status: "cancelled", leaseOwner: null, leaseExpiresAt: null });
    expect(state.runs[0]?.errorCode).not.toBe("stale");
  });

  it("does not cancel a replacement or emit a second terminal event after a reaper won", async () => {
    state.questions.mockImplementationOnce(() => {
      Object.assign(state.runs[0]!, { status: "interrupted", leaseOwner: null });
    });
    expect(await cancelRun("run")).toBe(true);
    expect(state.runs[0]?.status).toBe("interrupted");
    expect(state.restore).not.toHaveBeenCalled();
    expect(state.done).not.toHaveBeenCalled();
    expect(await cancelRun("missing")).toBe(false);
  });

  it("cancels only this run's pending approvals and emits a single done", async () => {
    Object.assign(state.runs[0]!, { status: "waiting_approval" });
    expect(await cancelRun("run")).toBe(true);
    expect(await cancelRun("run")).toBe(true);
    expect(state.approvals).toHaveBeenCalledWith("conv", "run_cancelled", expect.anything(), "run");
    expect(state.approvals).toHaveBeenCalledTimes(1);
    expect(state.restore).toHaveBeenCalledExactlyOnceWith("run");
    expect(state.restore).toHaveBeenCalledBefore(state.done);
    expect(state.done).toHaveBeenCalledExactlyOnceWith("run", "cancelled");
    expect(await claimQueuedRun("run")).toBeUndefined();
  });

  it("still stops a completed run's background tasks without touching a later run's approvals", async () => {
    state.runs[0]!.status = "completed";
    expect(await cancelRun("run")).toBe(true);
    expect(state.children).toHaveBeenCalledExactlyOnceWith("run", "parent_run_cancelled");
    expect(state.runs[0]).toMatchObject({ status: "completed", cancelRequested: false });
    expect(state.approvals).not.toHaveBeenCalled();
    expect(state.questions).not.toHaveBeenCalled();
    expect(state.done).not.toHaveBeenCalled();
  });

  it("queues a follow-up if approval dispatch beats supersession", async () => {
    Object.assign(state.runs[0]!, { status: "running", leaseOwner: "approval_resume:owner" });
    state.active.mockResolvedValueOnce({ ...queued, status: "waiting_approval" }).mockResolvedValueOnce(state.runs[0]);
    state.insert.mockReturnValueOnce({ returning: async () => [{ id: "pending" }] });
    const result = await dispatchUserMessage({ conversationId: "conv", userId: "user", content: "next" });
    expect(result).toEqual({ runId: "run", messageId: "pending", queued: true });
    expect(state.approvals).not.toHaveBeenCalled();
    expect(state.done).not.toHaveBeenCalled();
    expect(state.runs[0]?.status).toBe("running");
  });
});

describe("background command completion", () => {
  it.each([
    [{ status: "exited", exitCode: 0 }, "completed", null],
    [{ status: "exited", exitCode: 7 }, "failed", "exit_7"],
    [{ status: "exited", exitCode: null, timedOut: true, signal: "SIGKILL" }, "failed", "timeout"],
    [{ status: "exited", exitCode: null, signal: "SIGTERM" }, "failed", "signal"],
    [{ status: "killed", exitCode: null, signal: "SIGKILL" }, "cancelled", "cancelled"],
    [{ status: "exited", exitCode: null }, "failed", "missing_exit_code"],
    [{ timedOut: true, exitCode: 0 }, "failed", "timeout"],
  ] as const)("classifies %j", (exit, status, errorCode) => {
    expect(commandOutcome(exit)).toMatchObject({ status, errorCode });
  });
});
