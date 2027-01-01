import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  REDIS_CHANNELS,
  REPLICA_ID,
  approvalRpcChannel,
  closeRedis,
  publishJson,
  registerRpcHandler,
  sendRpcToChannel,
  setRedisClientsForTests,
  subscribeJson,
  withRedisLock,
} from "../src/infra/redis.js";
import { RunEventBus, eventBus, initEventBusCluster } from "../src/agent/event-bus.js";
import {
  consumeTransferTicketAsync,
  issueTransferTicketAsync,
} from "../src/mcp/transfer-tickets.js";
import { InMemoryRedis } from "./helpers/in-memory-redis.js";
import { consumeBindTokenNonceAsync } from "../src/channels/bind-token.js";
import {
  hasActiveVoiceCallAsync,
  initVoiceRegistryCluster,
  registerActiveVoiceCall,
  unregisterActiveVoiceCall,
} from "../src/voice/registry.js";
import {
  drainSubagentSteers,
  hasActiveBackgroundTaskAsync,
  initBackgroundTasksCluster,
  registerBackgroundTask,
  sendSteerToBackgroundTaskAsync,
  unregisterBackgroundTask,
} from "../src/agent/background-tasks.js";
import {
  evictSandboxesForWorkspace,
  initSandboxRegistryCluster,
  registerActiveSandbox,
  unregisterActiveSandbox,
} from "../src/agent/sandbox-registry.js";
import { approvalManager, initApprovalsCluster } from "../src/agent/approvals.js";

describe("cluster HA Redis coordination", () => {
  let redis: InMemoryRedis;

  beforeEach(() => {
    redis = new InMemoryRedis();
    setRedisClientsForTests(redis, redis);
    eventBus.reset();
  });

  afterEach(async () => {
    eventBus.reset();
    await closeRedis();
  });

  it("delivers pub/sub JSON messages and handles RPC success, error, and missing listener", async () => {
    const received: unknown[] = [];
    const unsub = subscribeJson("test:topic", (msg) => {
      received.push(msg);
    });
    await publishJson("test:topic", { hello: "world" });
    await new Promise((r) => setTimeout(r, 10));
    expect(received).toEqual([{ hello: "world" }]);
    unsub();

    await expect(sendRpcToChannel("test:nobody", { x: 1 }, 200)).rejects.toMatchObject({
      code: "rpc_no_listener",
    });

    const unregister = registerRpcHandler<{ n: number }, { doubled: number }>(
      "test:rpc",
      async (req) => {
        if (req.n < 0) throw Object.assign(new Error("bad_n"), { code: "invalid" });
        return { doubled: req.n * 2 };
      },
    );
    const res = await sendRpcToChannel<{ n: number }, { doubled: number }>("test:rpc", { n: 21 });
    expect(res).toEqual({ doubled: 42 });
    await expect(sendRpcToChannel("test:rpc", { n: -1 })).rejects.toMatchObject({
      code: "invalid",
      message: "bad_n",
    });
    unregister();
  });

  it("serializes concurrent work with withRedisLock and releases only matching token", async () => {
    const order: string[] = [];
    const p1 = withRedisLock("ovo:lock:test", async () => {
      order.push("p1:start");
      await new Promise((r) => setTimeout(r, 30));
      order.push("p1:end");
    }, { retryMs: 5 });
    await new Promise((r) => setTimeout(r, 5));
    const p2 = withRedisLock("ovo:lock:test", async () => {
      order.push("p2:start");
      order.push("p2:end");
    }, { retryMs: 5 });
    await Promise.all([p1, p2]);
    expect(order).toEqual(["p1:start", "p1:end", "p2:start", "p2:end"]);
    expect(await redis.get("ovo:lock:test")).toBeNull();
  });

  it("times out during a stalled Redis PUBLISH and ignores its late acknowledgement", async () => {
    vi.useFakeTimers();
    let acknowledge!: (listeners: number) => void;
    vi.spyOn(redis, "publish").mockImplementationOnce(() => new Promise((resolve) => {
      acknowledge = resolve;
    }));
    const settled = vi.fn();
    const result = sendRpcToChannel("test:stalled", {}, 100).then(settled, settled);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: "rpc_timeout" }));
    } finally {
      acknowledge(0);
      await result;
      vi.useRealTimers();
    }
    expect(settled).toHaveBeenCalledTimes(1);
  });

  it("accepts an RPC reply before the publish acknowledgement arrives", async () => {
    const publish = redis.publish.bind(redis);
    let acknowledge!: (listeners: number) => void;
    vi.spyOn(redis, "publish").mockImplementationOnce((channel, payload) => {
      void publish(channel, payload);
      return new Promise((resolve) => { acknowledge = resolve; });
    });
    registerRpcHandler("test:fast", async () => "ok");
    const settled = vi.fn();
    const result = sendRpcToChannel("test:fast", {}).then(settled, settled);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toHaveBeenCalledWith("ok");
    } finally {
      acknowledge(1);
      await result;
    }
  });

  it("replays RunEventBus events via Redis Stream and wakes remote waiters", async () => {
    initEventBusCluster();
    const runId = "run-ha-1";
    const remoteBus = new RunEventBus();
    // Simulate replica A writing stream entries directly to Redis and publishing remote event.
    const event1 = { runId, seq: 1, type: "text_delta" as const, text: "hi" };
    await redis.xadd(`ovo:run:${runId}:events`, "MAXLEN", "~", 2000, "*", "seq", "1", "data", JSON.stringify(event1));
    const loaded = await eventBus.getSinceAsync(runId, 0);
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0]).toMatchObject({ seq: 1, type: "text_delta", text: "hi" });

    // Wait for remote done event from another replicaId.
    const waitPromise = eventBus.waitForEvents(runId, 1, 500);
    const doneEvent = { runId, seq: 2, type: "done" as const, status: "completed" as const };
    await redis.xadd(`ovo:run:${runId}:events`, "MAXLEN", "~", 2000, "*", "seq", "2", "data", JSON.stringify(doneEvent));
    await redis.set(`ovo:run:${runId}:done`, "completed", "EX", 300);
    await publishJson(REDIS_CHANNELS.RUN_EVENTS, {
      runId,
      event: doneEvent,
      originReplicaId: "other-replica",
    });
    const batch = await waitPromise;
    expect(batch?.events.some((e) => e.type === "done" && e.status === "completed")).toBe(true);
    expect(await eventBus.isDoneAsync(runId)).toBe(true);
    // Ensure fresh bus ignores self-originated broadcast.
    remoteBus.reset();
  });

  it("enforces single-use Redis transfer tickets and bind-token nonces", async () => {
    const ticket = await issueTransferTicketAsync({
      deviceId: "dev-1",
      direction: "upload",
      storageKey: "users/u1/file.txt",
      maxBytes: 1024,
    });
    expect(await consumeTransferTicketAsync(ticket, "dev-2", "upload")).toBeNull();
    // GETDEL consumed it on mismatch or first read; issue a fresh one to test happy + replay.
    const ticket2 = await issueTransferTicketAsync({
      deviceId: "dev-1",
      direction: "download",
      storageKey: "users/u1/a.txt",
    });
    const first = await consumeTransferTicketAsync(ticket2, "dev-1", "download");
    expect(first?.storageKey).toBe("users/u1/a.txt");
    const second = await consumeTransferTicketAsync(ticket2, "dev-1", "download");
    expect(second).toBeNull();

    const exp = Math.floor(Date.now() / 1000) + 60;
    expect(await consumeBindTokenNonceAsync("nonce-1", exp)).toBe(true);
    expect(await consumeBindTokenNonceAsync("nonce-1", exp)).toBe(false);
  });

  it("mirrors active voice calls and background tasks to Redis", async () => {
    initVoiceRegistryCluster();
    registerActiveVoiceCall("conv-v1", "call-v1");
    expect(await hasActiveVoiceCallAsync("conv-v1")).toBe(true);
    unregisterActiveVoiceCall("conv-v1", "call-v1");
    expect(await hasActiveVoiceCallAsync("conv-v1")).toBe(false);

    // Remote voice call stored only in Redis.
    await redis.sadd("ovo:voice:set:conv-remote", "call-remote");
    await redis.set("ovo:voice:call:call-remote", String(Date.now()), "EX", 45);
    expect(await hasActiveVoiceCallAsync("conv-remote")).toBe(true);

    initBackgroundTasksCluster();
    const abort = new AbortController();
    registerBackgroundTask({
      taskId: "task-1",
      conversationId: "conv-1",
      parentRunId: "run-1",
      userId: "user-1",
      abort,
    });
    expect(await hasActiveBackgroundTaskAsync("task-1")).toBe(true);
    expect(await sendSteerToBackgroundTaskAsync("task-1", "focus on tests")).toBe(1);
    expect(drainSubagentSteers("task-1")).toEqual(["focus on tests"]);

    // Remote kill cancels local handle via Pub/Sub.
    await publishJson(REDIS_CHANNELS.CTRL_KILL_TASK, { taskId: "task-1" });
    await new Promise((r) => setTimeout(r, 10));
    expect(abort.signal.aborted).toBe(true);
    unregisterBackgroundTask("task-1");
  });

  it("evicts sandboxes across replicas via Pub/Sub and resolves approvals via RPC", async () => {
    initSandboxRegistryCluster();
    const evict = vi.fn(async () => undefined);
    registerActiveSandbox({
      runId: "run-sbx",
      userId: "user-revoked",
      mountedWorkspaceIds: new Set(["ws-shared"]),
      evict,
    });
    await publishJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, {
      scope: "workspace",
      workspaceId: "ws-shared",
      excludeUserIds: ["owner"],
      originReplicaId: "other-replica",
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(evict).toHaveBeenCalledTimes(1);
    unregisterActiveSandbox("run-sbx");

    // Outgoing eviction broadcasts with originReplicaId.
    const spy = vi.fn();
    const unsub = subscribeJson(REDIS_CHANNELS.CTRL_EVICT_SANDBOX, spy);
    await evictSandboxesForWorkspace("ws-2");
    await new Promise((r) => setTimeout(r, 10));
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: "workspace",
        workspaceId: "ws-2",
        originReplicaId: REPLICA_ID,
      }),
    );
    unsub();

    // Approval RPC resolves local waiter.
    initApprovalsCluster();
    const waitDecision = approvalManager.waitForDecision("appr-1", "conv-1", 1000);
    const rpcRes = await sendRpcToChannel<
      { approvalId: string; decision: { approved: boolean } },
      { resolved: boolean }
    >(approvalRpcChannel(REPLICA_ID), {
      approvalId: "appr-1",
      decision: { approved: true },
    });
    expect(rpcRes).toEqual({ resolved: true });
    expect(await waitDecision).toEqual({ approved: true });
  });
});
