import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStreamEventSchema } from "@helloovo/shared";
import { InMemoryRedis } from "./helpers/in-memory-redis.js";

const mockState = vi.hoisted(() => ({
  user: { id: "user-owner", email: "owner@example.com", name: "Owner" },
  conversations: new Map<string, { id: string; ownerUserId: string; permissionMode: string }>(),
  activeRun: null as { id: string; status: string } | null,
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...original,
    requireUser: vi.fn(async () => mockState.user),
  };
});

vi.mock("../src/db/conversation-repo.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/db/conversation-repo.js")>();
  return {
    ...original,
    findConversationById: vi.fn(async (id: string) => mockState.conversations.get(id) ?? null),
    findActiveRun: vi.fn(async () => mockState.activeRun),
  };
});

import {
  REDIS_CHANNELS,
  REPLICA_ID,
  askQuestionRpcChannel,
  getRedisClient,
  sendRpcToReplica,
  publishJson,
  setRedisClientsForTests,
} from "../src/infra/redis.js";
import { eventBus } from "../src/agent/event-bus.js";
import {
  registerActiveRun,
  unregisterActiveRun,
} from "../src/agent/active-runs.js";
import {
  clearRunWakeups,
  drainRunWakeups,
  type BackgroundTaskNotice,
} from "../src/agent/background-tasks.js";
import {
  askQuestionManager,
  cancelPendingQuestionsForConversation,
  conversationPendingQuestionKey,
  claimAndResolvePendingQuestion,
  initAskQuestionsCluster,
  lookupPendingQuestion,
  pendingQuestionKey,
} from "../src/agent/ask-question.js";
import {
  initProgressWakeupCluster,
  triggerBackgroundProgressWakeup,
} from "../src/agent/runtime.js";
import {
  FROZEN_TOOL_NAMES,
  SUBAGENT_TOOL_NAMES,
  createFrozenTools,
  executeFrozenTool,
  type ToolContext,
} from "../src/agent/tools.js";
import { askQuestionRoutes } from "../src/routes/ask-questions.js";
import { ApiHttpError } from "../src/routes/helpers.js";
import { PermissionEngine, classifyTool } from "../src/security/permission-engine.js";

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-owner",
    permissionMode: "build",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "ws",
    storage: { write: vi.fn(async () => undefined) } as never,
    sandboxProvider: {
      enabled: false,
      kind: "disabled",
      create: async () => {
        throw new Error("disabled");
      },
    },
    getSandbox: async () => {
      throw new Error("disabled");
    },
    emit: (payload) => eventBus.append("run-1", payload),
    requestApproval: vi.fn(async () => {
      throw new Error("ask_question must not trigger approval modal");
    }),
    ...overrides,
  };
}

const sampleQuestions = [
  {
    header: "Database",
    question: "Which database should we use?",
    options: [
      { label: "PostgreSQL (Recommended)", description: "Production relational DB" },
      { label: "SQLite" },
    ],
    multiple: false,
  },
  {
    header: "Checks",
    question: "Which checks should run?",
    options: [{ label: "Typecheck" }, { label: "Unit tests" }],
    multiple: true,
  },
];

describe("ask_question tool & shared events", () => {
  beforeEach(() => {
    eventBus.reset();
  });

  it("registers ask_question only on top-level frozen tools as read-classified", () => {
    expect(FROZEN_TOOL_NAMES).toContain("ask_question");
    expect(SUBAGENT_TOOL_NAMES).not.toContain("ask_question");
    expect(classifyTool("ask_question")).toBe("read");

    const engine = new PermissionEngine();
    for (const mode of ["plan", "build", "unrestricted"] as const) {
      expect(engine.evaluate({ mode, toolName: "ask_question" }).verdict).toBe("allow");
    }

    expect(
      RunStreamEventSchema.safeParse({
        seq: 1,
        runId: "run-1",
        type: "ask_question_requested",
        questionId: "q-1",
        conversationId: "conv-1",
        toolCallId: "tc-1",
        questions: sampleQuestions,
        requiredUserId: "user-owner",
        expiresAt: new Date().toISOString(),
      }).success,
    ).toBe(true);

    expect(
      RunStreamEventSchema.safeParse({
        seq: 2,
        runId: "run-1",
        type: "ask_question_resolved",
        questionId: "q-1",
        conversationId: "conv-1",
        status: "answered",
        answers: [["PostgreSQL (Recommended)"], ["Typecheck"]],
        resolvedByUserId: "user-owner",
      }).success,
    ).toBe(true);
  });

  it("refuses unattended/group/missing-handler runs and validates prompts", async () => {
    const requestQuestion = vi.fn(async () => ({
      questionId: "q-1",
      status: "answered" as const,
      answers: [["PostgreSQL (Recommended)"], ["Typecheck", "Unit tests"]],
    }));

    expect(
      await executeFrozenTool(
        baseCtx({ unattended: true, requestQuestion }),
        "ask_question",
        { questions: sampleQuestions },
        "tc-1",
      ),
    ).toMatchObject({ ok: false, error: { code: "question_unavailable_unattended" } });

    expect(
      await executeFrozenTool(
        baseCtx({ isGroupChannel: true, requestQuestion }),
        "ask_question",
        { questions: sampleQuestions },
        "tc-2",
      ),
    ).toMatchObject({ ok: false, error: { code: "question_unavailable_unattended" } });

    expect(
      await executeFrozenTool(
        baseCtx({ requestQuestion: undefined }),
        "ask_question",
        { questions: sampleQuestions },
        "tc-3",
      ),
    ).toMatchObject({ ok: false, error: { code: "question_unavailable_unattended" } });

    expect(
      await executeFrozenTool(
        baseCtx({ requestQuestion }),
        "ask_question",
        {
          questions: [
            {
              header: "Bad",
              question: "Pick one",
              options: [{ label: "A" }, { label: "Other" }],
            },
          ],
        },
        "tc-4",
      ),
    ).toMatchObject({ ok: false, error: { code: "validation_error" } });
    expect(requestQuestion).not.toHaveBeenCalled();
  });

  it("formats answered summary via toModelOutput and surfaces dismissed/expired/cancelled cleanly", async () => {
    const ctx = baseCtx({
      requestQuestion: vi.fn(async () => ({
        questionId: "q-ok",
        status: "answered" as const,
        answers: [["PostgreSQL (Recommended)"], ["Typecheck", "Unit tests"]],
      })),
    });
    const res = await executeFrozenTool(ctx, "ask_question", { questions: sampleQuestions }, "tc-ok");
    expect(res).toMatchObject({
      ok: true,
      status: "answered",
      questionId: "q-ok",
      summary:
        'User answered: "Which database should we use?"="PostgreSQL (Recommended)", "Which checks should run?"="Typecheck, Unit tests"',
    });
    const frozen = createFrozenTools(ctx);
    expect.assert(frozen.ask_question);
    const modelOut = frozen.ask_question.toModelOutput?.({
      toolCallId: "tc-ok",
      input: { questions: sampleQuestions },
      output: res as never,
    });
    expect(modelOut).toEqual({
      type: "text",
      value: (res as { summary: string }).summary,
    });

    const dismissed = await executeFrozenTool(
      baseCtx({
        requestQuestion: vi.fn(async () => ({
          questionId: "q-dis",
          status: "dismissed" as const,
          reason: "Use defaults",
        })),
      }),
      "ask_question",
      { questions: sampleQuestions },
      "tc-dis",
    );
    expect(dismissed).toMatchObject({
      ok: false,
      status: "dismissed",
      reason: "Use defaults",
      error: { code: "question_dismissed" },
    });

    const expired = await executeFrozenTool(
      baseCtx({
        requestQuestion: vi.fn(async () => ({
          questionId: "q-exp",
          status: "expired" as const,
        })),
      }),
      "ask_question",
      { questions: sampleQuestions },
      "tc-exp",
    );
    expect(expired).toMatchObject({
      ok: false,
      status: "expired",
      error: { code: "question_timeout" },
    });

    const cancelled = await executeFrozenTool(
      baseCtx({
        requestQuestion: vi.fn(async () => ({
          questionId: "q-can",
          status: "cancelled" as const,
          reason: "run_cancelled",
        })),
      }),
      "ask_question",
      { questions: sampleQuestions },
      "tc-can",
    );
    expect(cancelled).toMatchObject({
      ok: false,
      status: "cancelled",
      error: { code: "question_cancelled" },
    });
  });
});

describe("ask_question cluster store, HTTP routes & cross-replica progress pubsub", () => {
  const app = askQuestionRoutes;
  app.onError((err, c) => {
    if (err instanceof ApiHttpError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as never);
    }
    return c.json({ error: { code: "internal", message: err.message } }, 500);
  });

  beforeEach(() => {
    const redis = new InMemoryRedis();
    setRedisClientsForTests(redis, redis);
    eventBus.reset();
    initAskQuestionsCluster();
    initProgressWakeupCluster();
    mockState.user = { id: "user-owner", email: "owner@example.com", name: "Owner" };
    mockState.conversations.clear();
    mockState.conversations.set("conv-1", {
      id: "conv-1",
      ownerUserId: "user-owner",
      permissionMode: "build",
    });
    mockState.conversations.set("conv-2", {
      id: "conv-2",
      ownerUserId: "user-owner",
      permissionMode: "build",
    });
    mockState.activeRun = null;
  });

  afterEach(() => {
    setRedisClientsForTests(null, null);
    unregisterActiveRun("run-remote");
    unregisterActiveRun("run-local");
    clearRunWakeups("run-remote");
    clearRunWakeups("run-local");
  });

  it("handles auth, validation retry, atomic answer, and 409 conflict", async () => {
    const record = {
      questionId: "q-http-1",
      runId: "run-http",
      conversationId: "conv-1",
      toolCallId: "tc-http-1",
      userId: "user-owner",
      questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ownerReplicaId: REPLICA_ID,
    };
    const waiter = askQuestionManager.registerAndWait(record, 60_000);
    await new Promise((r) => setTimeout(r, 10));

    // Non-owner gets 403 and leaves question intact.
    mockState.user = { id: "user-other", email: "other@example.com", name: "Other" };
    const forbidden = await app.request("/api/conversations/conv-1/questions/q-http-1/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [["SQLite"], ["Lint"]] }),
    });
    expect(forbidden.status).toBe(403);
    expect((await lookupPendingQuestion("q-http-1")).record?.questionId).toBe("q-http-1");

    // Wrong conversation gets 404.
    mockState.user = { id: "user-owner", email: "owner@example.com", name: "Owner" };
    const wrongConv = await app.request("/api/conversations/conv-2/questions/q-http-1/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [["SQLite"], ["Typecheck"]] }),
    });
    expect(wrongConv.status).toBe(404);

    // Invalid answer (multiple values for single-choice Q1) returns 400 without consuming key.
    const invalid = await app.request("/api/conversations/conv-1/questions/q-http-1/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [["SQLite", "PostgreSQL"], ["Typecheck"]] }),
    });
    expect(invalid.status).toBe(400);
    expect((await lookupPendingQuestion("q-http-1")).record?.questionId).toBe("q-http-1");

    // Valid answer (including custom free text) succeeds, emits event once, and resolves waiter.
    const okRes = await app.request("/api/conversations/conv-1/questions/q-http-1/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [["DuckDB"], ["Typecheck", "Unit tests"]] }),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      status: "answered",
      questionId: "q-http-1",
      answers: [["DuckDB"], ["Typecheck", "Unit tests"]],
      formatted:
        '"Which database should we use?"="DuckDB", "Which checks should run?"="Typecheck, Unit tests"',
    });

    const resolved = await waiter;
    expect(resolved).toMatchObject({
      status: "answered",
      answers: [["DuckDB"], ["Typecheck", "Unit tests"]],
      emittedByHandler: true,
    });
    const events = eventBus.getSince("run-http", 0).events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "ask_question_resolved",
      questionId: "q-http-1",
      status: "answered",
    });

    // Duplicate answer returns 409 conflict (via tombstone).
    const conflict = await app.request("/api/conversations/conv-1/questions/q-http-1/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [["SQLite"], ["Typecheck"]] }),
    });
    expect(conflict.status).toBe(409);

    // Nonexistent question returns 404.
    const missing = await app.request("/api/conversations/conv-1/questions/q-missing/answer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [["SQLite"], ["Typecheck"]] }),
    });
    expect(missing.status).toBe(404);
  });

  it.each(["answer", "dismiss"])("keeps %s retryable while the owner is unreachable", async (action) => {
    const redis = getRedisClient();
    const record = {
      questionId: "q-offline", runId: "run-offline", conversationId: "conv-1",
      toolCallId: "tc-offline", userId: "user-owner", questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), ownerReplicaId: "offline",
    };
    const raw = JSON.stringify(record);
    await redis.set(pendingQuestionKey(record.questionId), raw, "EX", 60);
    const mapping = conversationPendingQuestionKey(record.conversationId);
    await redis.set(mapping, record.questionId, "EX", 60);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await app.request(`/api/conversations/conv-1/questions/q-offline/${action}`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(action === "answer" ? { answers: [["SQLite"], ["Typecheck"]] } : {}),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: { code: "question_unavailable" } });
      expect(await lookupPendingQuestion(record.questionId)).toEqual({ record, rawJson: raw, resolvedStatus: null });
      expect(await redis.get(mapping)).toBe(record.questionId);
    }
    expect(eventBus.getSince(record.runId).events).toEqual([]);
  });

  it("lets the RPC owner consume the key once, even if a reply is retried", async () => {
    const record = {
      questionId: "q-owner", runId: "run-owner", conversationId: "conv-1",
      toolCallId: "tc-owner", userId: "user-owner", questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), ownerReplicaId: REPLICA_ID,
    };
    const waiter = askQuestionManager.registerAndWait(record);
    const deliver = () => sendRpcToReplica(REPLICA_ID, askQuestionRpcChannel(REPLICA_ID), {
      questionId: record.questionId, resolution: { status: "answered", answers: [["SQLite"], ["Typecheck"]] },
    });
    expect(await deliver()).toEqual({ claimed: true, resolved: true });
    expect(await waiter).toMatchObject({ status: "answered", answers: [["SQLite"], ["Typecheck"]] });
    expect(await deliver()).toEqual({ claimed: false, resolved: false });
    expect((await lookupPendingQuestion(record.questionId)).resolvedStatus).toBe("answered");
    expect(eventBus.getSince(record.runId).events).toHaveLength(1);
  });

  it("handles dismiss, abort cleanup, and local cancel without duplicate resolution", async () => {
    const disRecord = {
      questionId: "q-dis-1",
      runId: "run-dis",
      conversationId: "conv-1",
      toolCallId: "tc-dis-1",
      userId: "user-owner",
      questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ownerReplicaId: REPLICA_ID,
    };
    const disWaiter = askQuestionManager.registerAndWait(disRecord, 60_000);
    await new Promise((r) => setTimeout(r, 10));

    const disRes = await app.request("/api/conversations/conv-1/questions/q-dis-1/dismiss", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ reason: "Pick the recommended option" }),
    });
    expect(disRes.status).toBe(200);
    expect(await disRes.json()).toEqual({
      ok: true,
      status: "dismissed",
      questionId: "q-dis-1",
      reason: "Pick the recommended option",
    });
    expect(await disWaiter).toMatchObject({
      status: "dismissed",
      reason: "Pick the recommended option",
    });

    const disConflict = await app.request("/api/conversations/conv-1/questions/q-dis-1/dismiss", {
      method: "POST",
    });
    expect(disConflict.status).toBe(409);

    // Cancel for conversation resolves local waiter cleanly without emitting duplicate handler events.
    const cancelRecord = {
      questionId: "q-cancel-1",
      runId: "run-cancel",
      conversationId: "conv-1",
      toolCallId: "tc-cancel-1",
      userId: "user-owner",
      questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ownerReplicaId: REPLICA_ID,
    };
    const cancelWaiter = askQuestionManager.registerAndWait(cancelRecord, 60_000);
    await new Promise((r) => setTimeout(r, 10));
    const cancelledCount = await cancelPendingQuestionsForConversation("conv-1", "run_cancelled");
    expect(cancelledCount).toBe(1);
    expect(await cancelWaiter).toMatchObject({
      status: "cancelled",
      reason: "run_cancelled",
    });
    expect(eventBus.getSince("run-cancel", 0).events).toHaveLength(0);
    // Redis key should be cleaned up.
    expect((await lookupPendingQuestion("q-cancel-1")).record).toBeNull();
    expect(pendingQuestionKey("q-cancel-1")).toBe("ovo:askq:q-cancel-1");

    // AbortSignal settles immediately.
    const abortCtrl = new AbortController();
    const abortWaiter = askQuestionManager.registerAndWait(
      {
        questionId: "q-abort-1",
        runId: "run-abort",
        conversationId: "conv-1",
        toolCallId: "tc-abort-1",
        userId: "user-owner",
        questions: sampleQuestions,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        ownerReplicaId: REPLICA_ID,
      },
      60_000,
      abortCtrl.signal,
    );
    abortCtrl.abort();
    expect(await abortWaiter).toMatchObject({ status: "cancelled", reason: "aborted" });
    expect(askQuestionRpcChannel("r1")).toBe("ovo:askq:cmd:r1");
  });

  it("does not let a concurrent dismiss steal an answer already claimed in Redis", async () => {
    const record = {
      questionId: "q-concurrent", runId: "r-concurrent", conversationId: "conv-1",
      toolCallId: "tc-race", userId: "user-owner", questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), ownerReplicaId: REPLICA_ID,
    };
    const waiter = askQuestionManager.registerAndWait(record);
    await new Promise((resolve) => setImmediate(resolve));
    const { rawJson } = await lookupPendingQuestion(record.questionId);
    const [answer, dismiss] = await Promise.all([
      claimAndResolvePendingQuestion(record, rawJson, { status: "answered", answers: [["SQLite"], ["Typecheck"]] }),
      claimAndResolvePendingQuestion(record, rawJson, { status: "dismissed" }),
    ]);
    expect(answer).toEqual({ claimed: true, resolved: true });
    expect(dismiss).toEqual({ claimed: false, resolved: false });
    expect(await waiter).toMatchObject({ status: "answered", answers: [["SQLite"], ["Typecheck"]] });
    expect((await lookupPendingQuestion(record.questionId)).resolvedStatus).toBe("answered");
    expect(eventBus.getSince(record.runId).events).toHaveLength(1);
  });

  it("registers the owner before a question is visible to another replica", async () => {
    const redis = new InMemoryRedis();
    setRedisClientsForTests(redis, redis);
    const record = {
      questionId: "q-fast", runId: "r-fast", conversationId: "conv-1",
      toolCallId: "tc-fast", userId: "user-owner", questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(), ownerReplicaId: REPLICA_ID,
    };
    const controller = new AbortController();
    const set = redis.set.bind(redis);
    let readyAtFirstWrite = false;
    vi.spyOn(redis, "set").mockImplementationOnce((key, value, ...args) => {
      readyAtFirstWrite = askQuestionManager.hasWaiter(record.questionId);
      return set(key, value, ...args);
    });
    const waiter = askQuestionManager.registerAndWait(record, 60_000, controller.signal);
    controller.abort();
    expect(await waiter).toMatchObject({ status: "cancelled" });
    expect(readyAtFirstWrite).toBe(true);
    expect((await lookupPendingQuestion(record.questionId)).record).toBeNull();
  });

  it("fails closed when Redis eval fails to claim and fallback get throws", async () => {
    const redis = new InMemoryRedis();
    setRedisClientsForTests(redis, redis);
    const record = {
      questionId: "q-fail-closed",
      runId: "run-fc",
      conversationId: "conv-1",
      toolCallId: "tc-fc",
      userId: "user-owner",
      questions: sampleQuestions,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      ownerReplicaId: REPLICA_ID,
    };
    const waiter = askQuestionManager.registerAndWait(record, 60_000);
    await new Promise((r) => setTimeout(r, 10));

    const evalSpy = vi.spyOn(redis, "eval").mockResolvedValueOnce(0);
    const getSpy = vi.spyOn(redis, "get").mockRejectedValueOnce(new Error("redis timeout"));
    const res = await claimAndResolvePendingQuestion(record, JSON.stringify(record), {
      status: "answered",
      answers: [["SQLite"], ["Typecheck"]],
      resolvedByUserId: "user-owner",
    });
    expect(res).toEqual({ claimed: false, resolved: false });
    expect(askQuestionManager.hasWaiter("q-fail-closed")).toBe(true);
    expect(eventBus.getSince("run-fc", 0).events).toHaveLength(0);
    expect(getSpy).not.toHaveBeenCalled();
    evalSpy.mockRestore();
    getSpy.mockRestore();
    askQuestionManager.resolveLocal("q-fail-closed", { status: "cancelled", reason: "cleanup" });
    await waiter;
  });

  it("publishes and delivers cross-replica background progress wakeups via CTRL_WAKE_PROGRESS", async () => {
    const notice: BackgroundTaskNotice = {
      taskId: "bg-1",
      kind: "exec",
      role: "shell",
      status: "running",
      noticeKind: "progress",
      elapsedSeconds: 30,
      logPath: "/workspace/.offload/bg-bg-1.log",
      logTail: "still compiling...",
      steps: 0,
      toolCallCount: 0,
      summary: "still compiling...",
    };

    // Case 1: Active run lives on a DIFFERENT replica (not registered locally).
    mockState.activeRun = { id: "run-remote", status: "running" };
    const received: Array<{ runId?: string; notice?: BackgroundTaskNotice }> = [];
    const redis = new InMemoryRedis();
    const subSpy = vi.spyOn(redis, "publish");
    setRedisClientsForTests(redis, redis);
    initProgressWakeupCluster();
    await new Promise((r) => setTimeout(r, 10));

    // Also subscribe directly to observe published payload.
    redis.on("message", (channel, raw) => {
      if (channel === REDIS_CHANNELS.CTRL_WAKE_PROGRESS) {
        received.push(JSON.parse(raw));
      }
    });

    await triggerBackgroundProgressWakeup("conv-1", notice);
    await new Promise((r) => setTimeout(r, 10));

    expect(subSpy).toHaveBeenCalledWith(
      REDIS_CHANNELS.CTRL_WAKE_PROGRESS,
      expect.stringContaining("run-remote"),
    );
    expect(received).toHaveLength(1);
    expect(received[0]?.runId).toBe("run-remote");
    expect(received[0]?.notice?.taskId).toBe("bg-1");
    expect(drainRunWakeups("run-remote")).toHaveLength(0);

    // Case 2: Receiving replica owns `run-local` and gets wakeup via Redis pub/sub.
    const dummyTimer = setInterval(() => undefined, 60_000);
    dummyTimer.unref?.();
    registerActiveRun("run-local", {
      abort: new AbortController(),
      leaseTimer: dummyTimer,
    });
    await publishJson(REDIS_CHANNELS.CTRL_WAKE_PROGRESS, {
      runId: "run-local",
      notice,
    });
    await new Promise((r) => setTimeout(r, 10));
    const drained = drainRunWakeups("run-local");
    expect(drained).toHaveLength(1);
    expect(drained[0]?.taskId).toBe("bg-1");
    expect(drained[0]?.noticeKind).toBe("progress");
  });
});
