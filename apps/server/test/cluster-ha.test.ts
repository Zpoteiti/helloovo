import { EventEmitter } from "node:events";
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
  type RedisLikeClient,
  type RedisSubLikeClient,
} from "../src/infra/redis.js";
import { RunEventBus, eventBus, initEventBusCluster } from "../src/agent/event-bus.js";
import {
  clearTransferTicketsForTests,
  consumeTransferTicketAsync,
  issueTransferTicketAsync,
} from "../src/mcp/transfer-tickets.js";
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

class InMemoryRedis implements RedisLikeClient, RedisSubLikeClient {
  private readonly strings = new Map<string, string>();
  private readonly sets = new Map<string, Set<string>>();
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly streams = new Map<string, Array<[string, string[]]>>();
  private readonly subscriptions = new Set<string>();
  private readonly emitter = new EventEmitter();
  private streamSeq = 0;

  async get(key: string): Promise<string | null> {
    return this.strings.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: (string | number)[]): Promise<unknown> {
    const nx = args.includes("NX");
    if (nx && this.strings.has(key)) return null;
    this.strings.set(key, value);
    return "OK";
  }

  async del(...keys: string[]): Promise<number> {
    let deleted = 0;
    for (const key of keys) {
      if (this.strings.delete(key)) deleted += 1;
      if (this.sets.delete(key)) deleted += 1;
      if (this.hashes.delete(key)) deleted += 1;
      if (this.streams.delete(key)) deleted += 1;
    }
    return deleted;
  }

  async exists(...keys: string[]): Promise<number> {
    return keys.filter(
      (k) => this.strings.has(k) || this.sets.has(k) || this.hashes.has(k) || this.streams.has(k),
    ).length;
  }

  async getdel(key: string): Promise<string | null> {
    const val = this.strings.get(key) ?? null;
    this.strings.delete(key);
    return val;
  }

  async mget(...keys: string[]): Promise<(string | null)[]> {
    return keys.map((k) => this.strings.get(k) ?? null);
  }

  async sadd(key: string, ...members: string[]): Promise<number> {
    let set = this.sets.get(key);
    if (!set) {
      set = new Set();
      this.sets.set(key, set);
    }
    let added = 0;
    for (const m of members) {
      if (!set.has(m)) {
        set.add(m);
        added += 1;
      }
    }
    return added;
  }

  async srem(key: string, ...members: string[]): Promise<number> {
    const set = this.sets.get(key);
    if (!set) return 0;
    let removed = 0;
    for (const m of members) {
      if (set.delete(m)) removed += 1;
    }
    return removed;
  }

  async smembers(key: string): Promise<string[]> {
    return [...(this.sets.get(key) ?? [])];
  }

  async hset(key: string, ...args: string[]): Promise<number> {
    let map = this.hashes.get(key);
    if (!map) {
      map = new Map();
      this.hashes.set(key, map);
    }
    let added = 0;
    for (let i = 0; i < args.length; i += 2) {
      const f = args[i]!;
      const v = args[i + 1]!;
      if (!map.has(f)) added += 1;
      map.set(f, v);
    }
    return added;
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.hashes.get(key)?.get(field) ?? null;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const out: Record<string, string> = {};
    for (const [k, v] of this.hashes.get(key)?.entries() ?? []) out[k] = v;
    return out;
  }

  async hdel(key: string, ...fields: string[]): Promise<number> {
    const map = this.hashes.get(key);
    if (!map) return 0;
    let removed = 0;
    for (const f of fields) {
      if (map.delete(f)) removed += 1;
    }
    return removed;
  }

  async xadd(key: string, ...args: (string | number)[]): Promise<string | null> {
    let idx = 0;
    if (args[idx] === "MAXLEN") {
      idx += args[idx + 1] === "~" ? 3 : 2;
    }
    // Skip "*"
    idx += 1;
    const fields = args.slice(idx).map(String);
    this.streamSeq += 1;
    const id = `${Date.now()}-${this.streamSeq}`;
    const list = this.streams.get(key) ?? [];
    list.push([id, fields]);
    this.streams.set(key, list);
    return id;
  }

  async xrange(key: string, _start: string, _end: string): Promise<Array<[string, string[]]>> {
    return [...(this.streams.get(key) ?? [])];
  }

  async expire(_key: string, _seconds: number): Promise<number> {
    return 1;
  }

  async subscribe(...channels: string[]): Promise<unknown> {
    for (const ch of channels) this.subscriptions.add(ch);
    return this.subscriptions.size;
  }

  async unsubscribe(...channels: string[]): Promise<unknown> {
    for (const ch of channels) this.subscriptions.delete(ch);
    return this.subscriptions.size;
  }

  async publish(channel: string, message: string): Promise<number> {
    if (!this.subscriptions.has(channel)) return 0;
    queueMicrotask(() => {
      this.emitter.emit("message", channel, message);
    });
    return 1;
  }

  async ping(): Promise<string> {
    return "PONG";
  }

  async eval(script: string, _numkeys: number, ...args: (string | number)[]): Promise<unknown> {
    if (script.includes("redis.call(\"get\", KEYS[1]) == ARGV[1]")) {
      const key = String(args[0]);
      const token = String(args[1]);
      if (this.strings.get(key) === token) {
        this.strings.delete(key);
        return 1;
      }
      return 0;
    }
    return 0;
  }

  async scan(_cursor: string | number, ...args: (string | number)[]): Promise<[string, string[]]> {
    const matchIdx = args.indexOf("MATCH");
    const pattern = matchIdx >= 0 ? String(args[matchIdx + 1]) : "*";
    const regex = new RegExp(`^${pattern.replace(/\*/g, ".*")}$`);
    const keys = [...this.strings.keys()].filter((k) => regex.test(k));
    return ["0", keys];
  }

  on(
    event: "message" | "ready" | "reconnecting" | "end" | "error",
    listener: (...args: never[]) => void,
  ): unknown {
    this.emitter.on(event, listener);
    return this;
  }

  async quit(): Promise<unknown> {
    this.emitter.removeAllListeners();
    this.subscriptions.clear();
    return "OK";
  }
}

describe("cluster HA dual-mode Redis coordination", () => {
  let redis: InMemoryRedis;

  beforeEach(() => {
    redis = new InMemoryRedis();
    setRedisClientsForTests(redis, redis);
    clearTransferTicketsForTests();
    eventBus.reset();
  });

  afterEach(async () => {
    eventBus.reset();
    clearTransferTicketsForTests();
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
      kind: "subagent",
      role: "helper",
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
