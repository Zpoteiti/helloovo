import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessibleWorkspaceInfo } from "../src/security/access.js";
import type { WorkspaceStorage } from "../src/storage/index.js";

const mockWorkspaces = vi.hoisted(() => ({
  rows: [] as AccessibleWorkspaceInfo[],
}));

vi.mock("../src/security/access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/security/access.js")>();
  return {
    ...actual,
    listAccessibleWorkspacesForUser: vi.fn(async () => mockWorkspaces.rows),
  };
});

import {
  acquireWarmSandboxLock,
  acquireWarmSandboxTeardownGuard,
  releaseWarmSandboxTeardownGuard,
  getActiveWarmLeaseCount,
  sweepIdleWarmSandboxes,
  evictOneLruWarmSandboxOnNodes,
  getSandboxNodeLoads,
  releaseSandboxNodeReservation,
  tryReserveSandboxNodeSlot,
  evictSandboxesForUser,
  evictSandboxesForWorkspace,
  getWarmSandboxForConversation,
  parkWarmSandbox,
  registerWarmSandbox,
  releaseWarmSandboxLock,
  removeWarmSandbox,
  setWarmSandboxKiller,
  setSandboxSleep,
  markAwake,
  computerActivity,
  setBeforeIdleKillHook,
  type WarmSandboxRecord,
} from "../src/agent/sandbox-registry.js";
import { createManagedSandbox } from "../src/agent/execution-helpers.js";
import { getRedisClient } from "../src/infra/redis.js";
import { loadConfig } from "../src/config.js";
import { OpenSandboxPoolProvider, OpenSandboxProvider, createSandboxProvider } from "../src/agent/sandbox.js";
import { createFakeStorage } from "./helpers/memory-storage.js";
import { createFakeSandbox, createFakeSandboxProvider } from "./helpers/fake-sandbox.js";

const makeFakeSandboxInstance = (id: string) => ({
  instance: createFakeSandbox({ id, scanMode: "none" }).sandbox,
});

function makeRecord(overrides: Partial<WarmSandboxRecord> = {}): WarmSandboxRecord {
  const now = Date.now();
  return {
    sandboxId: "sbx-1",
    conversationId: "conv-1",
    userId: "user-1",
    mountedWorkspaceIds: ["ws-1"],
    createdAt: now,
    lastUsedAt: now,
    ...overrides,
  };
}

function makeFakeStorage(): WorkspaceStorage {
  return createFakeStorage({
    presign: true,
    presignGetUrl: (key) => `https://example.invalid/${key}`,
    presignPutUrl: (key) => `https://example.invalid/${key}`,
  }).storage;
}

function makeFakeProvider(opts: { warmTtlSeconds?: number; maxActive?: number } = {}) {
  return createFakeSandboxProvider(opts);
}

// Exercise production Redis reservations and per-node eviction. Only stub node I/O.
function allocateSlot(maxActive: number, killed: string[]) {
  const node = new OpenSandboxProvider({
    id: "test-cap", domain: "https://sandbox.example.com", image: "example",
    maxActive, warmTtlSeconds: 60, cpu: "1", memory: "1Gi",
  });
  vi.spyOn(node, "ensureReachable").mockResolvedValue(undefined);
  vi.spyOn(node, "create").mockResolvedValue({ ...makeFakeSandboxInstance("allocated").instance, nodeId: node.nodeId });
  return new OpenSandboxPoolProvider([node]).create({
    workspaceId: "ws-default", skipLocalLimit: true,
    evictIdleOnNodes: nodeIds => evictOneLruWarmSandboxOnNodes({
      nodeIds, warmTtlSeconds: 60, killById: async id => { killed.push(id); },
    }),
  });
}

describe("warm sandbox registry and lifecycle", () => {
  beforeEach(() => {
    setWarmSandboxKiller(null);
    mockWorkspaces.rows = [
      {
        id: "ws-default",
        name: "Default",
        storagePrefix: "users/user-1/workspace",
        ownerUserId: "user-1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ];
  });

  afterEach(() => {
    setSandboxSleep(undefined);
    setBeforeIdleKillHook(null);
    setWarmSandboxKiller(null);
  });

  it("registers, retrieves, supports shared ref-counted leases, and blocks teardown while leased", async () => {
    const rec = makeRecord();
    await registerWarmSandbox(rec, "run-1", 900);

    const loaded = await getWarmSandboxForConversation("conv-1");
    expect(loaded).toEqual(rec);

    // Shared leases allow concurrent holders in the same conversation sandbox.
    expect(await acquireWarmSandboxLock("sbx-1", "run-2")).toBe(true);
    expect(await acquireWarmSandboxLock("sbx-1", "run-3")).toBe(true);

    // Releasing wrong token leaves run-1/run-2/run-3 untouched.
    await releaseWarmSandboxLock("sbx-1", "run-wrong");
    await releaseWarmSandboxLock("sbx-1", "run-1");
    await releaseWarmSandboxLock("sbx-1", "run-2");
    await releaseWarmSandboxLock("sbx-1", "run-3");
    await removeWarmSandbox("sbx-1", "conv-1");
  });

  it("parkWarmSandbox refreshes lastUsedAt and does not resurrect a removed record", async () => {
    const oldTs = Date.now() - 10_000;
    const rec = makeRecord({ lastUsedAt: oldTs });
    await registerWarmSandbox(rec, "run-1", 900);

    await parkWarmSandbox(rec, "run-1", 900);
    const parked = await getWarmSandboxForConversation("conv-1");
    expect(parked).not.toBeNull();
    expect(parked!.lastUsedAt).toBeGreaterThan(oldTs);
    expect(await acquireWarmSandboxLock("sbx-1", "run-2")).toBe(true);

    // Removing the record prevents parkWarmSandbox from resurrecting it, while still releasing lease.
    await removeWarmSandbox("sbx-1", "conv-1");
    expect(await acquireWarmSandboxLock("sbx-1", "run-3")).toBe(true);
    await parkWarmSandbox(rec, "run-3", 900);
    expect(await getWarmSandboxForConversation("conv-1")).toBeNull();
    expect(await acquireWarmSandboxLock("sbx-1", "run-4")).toBe(true);
  });

  it("protects a newly registered record against a simultaneous idle teardown", async () => {
    const rec = makeRecord({ sandboxId: "sbx-fresh" });
    const registration = registerWarmSandbox(rec, "owner", 60);
    const acquired = await acquireWarmSandboxTeardownGuard(rec.sandboxId, "other-replica");
    expect(await registration).toBe(true);
    expect(acquired).toBe(false);
    expect(await getActiveWarmLeaseCount(rec.sandboxId)).toBe(1);
    await removeWarmSandbox(rec.sandboxId, rec.conversationId);
  });

  it.each(["teardown", "redis-error"] as const)("never parks a new sandbox when registration fails (%s)", async (failure) => {
    const redis = getRedisClient();
    const { provider, created } = createFakeSandboxProvider({ idPrefix: failure });
    const sandboxId = `${failure}-1`;
    const managed = createManagedSandbox({
      userId: "user-1", conversationId: failure, warm: true, registerRunId: "new-run",
      workspaceId: "ws-default", workspacePrefix: "users/user-1/workspace",
      storage: makeFakeStorage(), sandboxProvider: provider,
    });
    if (failure === "teardown") {
      expect(await acquireWarmSandboxTeardownGuard(sandboxId, "sweeper")).toBe(true);
    } else {
      vi.spyOn(redis, "eval").mockImplementationOnce(async () => {
        // The first write may have succeeded before the client saw an error.
        await redis.hset(`ovo:sandbox:leases:${sandboxId}`, "new-run", String(Date.now() + 60_000));
        throw new Error("cannot finish registration");
      });
    }
    try {
      expect((await managed.getSandbox()).id).toBe(sandboxId);
      expect(await getActiveWarmLeaseCount(sandboxId)).toBe(0);
      expect(await getWarmSandboxForConversation(failure)).toBeNull();
      expect(await redis.hget("ovo:sandbox:warm", sandboxId)).toBeNull();
    } finally {
      await managed.cleanup();
    }
    expect(created[0]!.renew).not.toHaveBeenCalled();
    expect(created[0]!.kill).toHaveBeenCalledTimes(1);
    expect(created[0]!.close).toHaveBeenCalledTimes(1);
  });

  it("does not steal a newer conversation binding when an old lease parks", async () => {
    const stale = makeRecord({ sandboxId: "stale" });
    const next = makeRecord({ sandboxId: "next" });
    await registerWarmSandbox(stale, "first", 60);
    await registerWarmSandbox(next, "second", 60);
    await parkWarmSandbox(stale, "first", 60);
    expect(await getWarmSandboxForConversation(next.conversationId)).toEqual(next);
    expect(await getActiveWarmLeaseCount(stale.sandboxId)).toBe(0);
    expect(await getActiveWarmLeaseCount(next.sandboxId)).toBe(1);
    await removeWarmSandbox(next.sandboxId, next.conversationId);
  });

  it("preserves the new binding if it changes during cleanup of a stale one", async () => {
    const redis = getRedisClient();
    const old = makeRecord({ sandboxId: "old" });
    const key = `ovo:sandbox:conv:${old.conversationId}`;
    await registerWarmSandbox(old, "owner", 90);
    const removal = removeWarmSandbox(old.sandboxId, old.conversationId);
    await Promise.resolve();
    await redis.set(key, "replacement");
    await removal;
    expect(await redis.get(key)).toBe("replacement");
  });

  it("does not destroy a sandbox parked after an idle scan took its snapshot", async () => {
    const redis = getRedisClient();
    const old = makeRecord({ sandboxId: "renewed", lastUsedAt: Date.now() - 120_000 });
    await registerWarmSandbox(old, "holder", 60);
    const readAll = redis.hgetall.bind(redis);
    vi.spyOn(redis, "hgetall").mockImplementationOnce(async (key) => {
      const snapshot = await readAll(key);
      await parkWarmSandbox(old, "holder", 60);
      return snapshot;
    });
    const killById = vi.fn(async () => undefined);
    expect(await sweepIdleWarmSandboxes({ warmTtlSeconds: 60, skipThrottle: true, killById })).toBe(0);
    expect(killById).not.toHaveBeenCalled();
    expect((await getWarmSandboxForConversation(old.conversationId))?.lastUsedAt).toBeGreaterThan(old.lastUsedAt);
  });

  it("freezes only idle personal computers, renews asleep and resumes under an owned lease", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const record = makeRecord({ nodeId: "node-a", conversationId: "pc:sleep", permissionMode: "build" });
      const kill = vi.fn(async () => undefined);
      const save = vi.fn(async () => undefined);
      const control = vi.fn(async () => undefined);
      const current = () => getWarmSandboxForConversation(record.conversationId);
      const sweep = () => sweepIdleWarmSandboxes({ warmTtlSeconds: 60, skipThrottle: true, killById: kill });
      setBeforeIdleKillHook(save);
      setSandboxSleep(control, 3600);
      expect(await registerWarmSandbox(record, "owner", 60)).toBe(true);
      now += 70_000;
      await sweep();
      expect(control).not.toHaveBeenCalled();
      expect(await computerActivity(record.userId)).toBe("running");
      await parkWarmSandbox(record, "owner", 60);
      await sweep();
      expect(control).not.toHaveBeenCalled();
      expect(await computerActivity(record.userId)).toBe("warm");
      now += 70_000;
      await sweep();
      expect(save).toHaveBeenCalledOnce();
      expect(control).toHaveBeenCalledExactlyOnceWith("pause", record.sandboxId, "node-a");
      const pausedAt = now;
      expect((await current())?.sleep).toEqual({ since: pausedAt, refreshedAt: pausedAt });
      expect(await computerActivity(record.userId)).toBe("sleeping");
      await sweep();
      expect(control).toHaveBeenCalledOnce();
      now += 301_000;
      await sweep();
      expect(control).toHaveBeenLastCalledWith("renew-paused", record.sandboxId, "node-a");
      expect(save).toHaveBeenCalledOnce();
      const sleeping = (await current())!;
      expect(sleeping.sleep).toEqual({ since: pausedAt, refreshedAt: now });
      await expect(markAwake(sleeping, "impostor")).rejects.toThrow("retired");
      expect(await acquireWarmSandboxLock(record.sandboxId, "next", sleeping)).toBe(true);
      const awake = await markAwake(sleeping, "next");
      expect((await current())?.sleep).toBeUndefined();
      expect(await computerActivity(record.userId)).toBe("running");
      await parkWarmSandbox(awake, "next", 60);
      now += 70_000;
      await sweep();
      now += 3601_000;
      expect(await sweep()).toBe(1);
      expect(kill).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledTimes(2);
      expect(await current()).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it("retains an unreachable sleeping computer without extending its original sleep limit", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const rec = makeRecord({ conversationId: "pc:outage", permissionMode: "build", lastUsedAt: now - 125_000 });
      const kill = vi.fn(async () => undefined);
      const control = vi.fn(async () => undefined);
      const sweep = () => sweepIdleWarmSandboxes({ warmTtlSeconds: 60, skipThrottle: true, killById: kill });
      setBeforeIdleKillHook(async () => undefined);
      setSandboxSleep(control, 600);
      expect(await registerWarmSandbox(rec, "holder", 60)).toBe(true);
      await releaseWarmSandboxLock(rec.sandboxId, "holder");
      await sweep();
      const since = now;
      now += 301_000;
      control.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "sandbox_offline" }));
      await sweep();
      expect(control).toHaveBeenLastCalledWith("renew-paused", rec.sandboxId, rec.nodeId);
      expect(kill).not.toHaveBeenCalled();
      expect((await getWarmSandboxForConversation(rec.conversationId))?.sleep).toEqual({ since, refreshedAt: now });
      now += 300_000;
      await sweep();
      expect(kill).toHaveBeenCalledExactlyOnceWith(rec.sandboxId, rec.nodeId);
      expect(await getWarmSandboxForConversation(rec.conversationId)).toBeNull();
    } finally { clock.mockRestore(); }
  });

  it("protects unsaved files on transient checkpoint failure and does not pause after loss of guard", async () => {
    const rec = makeRecord({ conversationId: "pc:unsafe", permissionMode: "build", lastUsedAt: Date.now() - 125_000 });
    expect(await registerWarmSandbox(rec, "holder", 60)).toBe(true);
    await releaseWarmSandboxLock(rec.sandboxId, "holder");
    const kill = vi.fn(async () => undefined), control = vi.fn(async () => undefined);
    const sweep = () => sweepIdleWarmSandboxes({ warmTtlSeconds: 60, skipThrottle: true, killById: kill });
    setBeforeIdleKillHook(async () => { throw new Error("storage unavailable"); });
    setSandboxSleep(control, 3600);
    await sweep();
    expect((await getWarmSandboxForConversation(rec.conversationId))?.sandboxId).toBe(rec.sandboxId);
    setBeforeIdleKillHook(async () => {
      await getRedisClient().del("ovo:sandbox:teardown:" + rec.sandboxId);
      expect(await acquireWarmSandboxLock(rec.sandboxId, "other", rec)).toBe(true);
    });
    await sweep();
    expect(kill).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    expect(await getActiveWarmLeaseCount(rec.sandboxId)).toBe(1);
    await removeWarmSandbox(rec.sandboxId, rec.conversationId);
  });

  it("does not kill a new lease holder if the teardown guard expires during archive packing", async () => {
    const redis = getRedisClient();
    const old = makeRecord({ sandboxId: "slow-pack", lastUsedAt: Date.now() - 120_000 });
    await registerWarmSandbox(old, "current", 60);
    await releaseWarmSandboxLock(old.sandboxId, "current");
    const killById = vi.fn(async () => undefined);
    setBeforeIdleKillHook(async () => {
      await redis.del(`ovo:sandbox:teardown:${old.sandboxId}`);
      await acquireWarmSandboxLock(old.sandboxId, "new-owner");
    });
    try {
      expect(await sweepIdleWarmSandboxes({ warmTtlSeconds: 60, skipThrottle: true, killById })).toBe(0);
      expect(killById).not.toHaveBeenCalled();
      expect(await getActiveWarmLeaseCount(old.sandboxId)).toBe(1);
    } finally {
      setBeforeIdleKillHook(null);
      await removeWarmSandbox(old.sandboxId, old.conversationId);
    }
  });

  it("never kills a remote holder's mismatched mounts under a shared lease", async () => {
    const record = makeRecord({ sandboxId: "remote-busy", conversationId: "mismatch" });
    await registerWarmSandbox(record, "remote-holder", 900);
    const { provider, created, connectedIds } = makeFakeProvider({ maxActive: 2 });
    const managed = createManagedSandbox({
      userId: record.userId,
      conversationId: record.conversationId,
      warm: true,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage: makeFakeStorage(),
      sandboxProvider: provider,
      registerRunId: "local-call",
    });
    try {
      await managed.getSandbox();
      expect(connectedIds).not.toContain(record.sandboxId);
      expect(await getWarmSandboxForConversation(record.conversationId)).toEqual(record);
      expect(await getActiveWarmLeaseCount(record.sandboxId)).toBe(1);
    } finally {
      await managed.cleanup();
      await removeWarmSandbox(record.sandboxId, record.conversationId);
    }
    expect(created[0]?.kill).toHaveBeenCalledTimes(1);
  });

  it("does not kill mismatched mounts when the guard expires before removal", async () => {
    const redis = getRedisClient();
    const record = makeRecord({ sandboxId: "old-mounts", conversationId: "changed-mounts" });
    await registerWarmSandbox(record, "old-run", 900);
    await releaseWarmSandboxLock(record.sandboxId, "old-run");
    const { provider, created, connectedIds } = makeFakeProvider();
    const managed = createManagedSandbox({
      userId: record.userId, conversationId: record.conversationId, warm: true, registerRunId: "local-run",
      workspaceId: "ws-default", workspacePrefix: "users/user-1/workspace",
      storage: makeFakeStorage(), sandboxProvider: provider,
    });
    const evalScript = redis.eval.bind(redis);
    vi.spyOn(redis, "eval").mockImplementationOnce(async (...args) => {
      const acquired = await evalScript(...args);
      await redis.del(`ovo:sandbox:teardown:${record.sandboxId}`);
      await acquireWarmSandboxLock(record.sandboxId, "remote-run");
      return acquired;
    });
    try {
      await managed.getSandbox();
      expect(connectedIds).not.toContain(record.sandboxId);
      expect(await getWarmSandboxForConversation(record.conversationId)).toEqual(record);
      expect(await getActiveWarmLeaseCount(record.sandboxId)).toBe(1);
    } finally {
      await managed.cleanup();
      await removeWarmSandbox(record.sandboxId, record.conversationId);
    }
    expect(created[0]!.kill).toHaveBeenCalledTimes(1);
  });

  it("node capacity enforcement prunes expired idle, skips busy, evicts oldest idle, and throws only when all busy", async () => {
    const now = Date.now();
    const expiredIdle = makeRecord({
      nodeId: "test-cap",
      sandboxId: "sbx-exp-idle",
      conversationId: "conv-exp-idle",
      lastUsedAt: now - 120_000,
    });
    const expiredBusy = makeRecord({
      nodeId: "test-cap",
      sandboxId: "sbx-exp-busy",
      conversationId: "conv-exp-busy",
      lastUsedAt: now - 120_000,
    });
    const oldestIdle = makeRecord({
      nodeId: "test-cap",
      sandboxId: "sbx-old-idle",
      conversationId: "conv-old-idle",
      lastUsedAt: now - 30_000,
    });
    const newestIdle = makeRecord({
      nodeId: "test-cap",
      sandboxId: "sbx-new-idle",
      conversationId: "conv-new-idle",
      lastUsedAt: now - 5_000,
    });

    await registerWarmSandbox(expiredIdle, "r1", 60);
    await releaseWarmSandboxLock(expiredIdle.sandboxId, "r1");
    await registerWarmSandbox(expiredBusy, "r2", 60); // stays busy
    await registerWarmSandbox(oldestIdle, "r3", 60);
    await releaseWarmSandboxLock(oldestIdle.sandboxId, "r3");
    await registerWarmSandbox(newestIdle, "r4", 60);
    await releaseWarmSandboxLock(newestIdle.sandboxId, "r4");

    const killed: string[] = [];
    expect((await allocateSlot(3, killed)).id).toBe("allocated");

    // Expired idle pruned; expired busy kept; 3 remain >= maxActive (3), so oldest idle evicted.
    expect(killed).toEqual(["sbx-exp-idle", "sbx-old-idle"]);
    expect(await getWarmSandboxForConversation("conv-exp-idle")).toBeNull();
    expect(await getWarmSandboxForConversation("conv-old-idle")).toBeNull();
    expect(await getWarmSandboxForConversation("conv-exp-busy")).not.toBeNull();
    expect(await getWarmSandboxForConversation("conv-new-idle")).not.toBeNull();

    // Lock the remaining idle sandbox so ALL maxActive (2) entries are busy -> must throw.
    expect(await acquireWarmSandboxLock("sbx-new-idle", "r5")).toBe(true);
    await expect(allocateSlot(2, killed)).rejects.toThrow("OpenSandbox max active sandboxes reached");
    expect(killed).toEqual(["sbx-exp-idle", "sbx-old-idle"]);
  });

  it("evictSandboxesForWorkspace and evictSandboxesForUser invoke warmSandboxKiller on matching records", async () => {
    const killer = vi.fn(async () => undefined);
    setWarmSandboxKiller(killer);

    const ownerRec = makeRecord({
      sandboxId: "sbx-owner",
      conversationId: "conv-owner",
      userId: "u-owner",
      mountedWorkspaceIds: ["ws-1"],
    });
    const memberRec = makeRecord({
      sandboxId: "sbx-member",
      conversationId: "conv-member",
      userId: "u-member",
      mountedWorkspaceIds: ["ws-1", "ws-2"],
    });
    const otherRec = makeRecord({
      sandboxId: "sbx-other",
      conversationId: "conv-other",
      userId: "u-other",
      mountedWorkspaceIds: ["ws-2"],
    });

    for (const rec of [ownerRec, memberRec, otherRec]) {
      await registerWarmSandbox(rec, `run-${rec.sandboxId}`, 900);
      await releaseWarmSandboxLock(rec.sandboxId, `run-${rec.sandboxId}`);
    }

    const wsCount = await evictSandboxesForWorkspace("ws-1", {
      excludeUserIds: new Set(["u-owner"]),
    });
    expect(wsCount).toBe(1);
    expect(killer).toHaveBeenCalledTimes(1);
    expect(killer).toHaveBeenCalledWith("sbx-member");
    expect(await getWarmSandboxForConversation("conv-member")).toBeNull();
    expect(await getWarmSandboxForConversation("conv-owner")).not.toBeNull();
    expect(await getWarmSandboxForConversation("conv-other")).not.toBeNull();

    const userCount = await evictSandboxesForUser("u-other");
    expect(userCount).toBe(1);
    expect(killer).toHaveBeenCalledTimes(2);
    expect(killer).toHaveBeenCalledWith("sbx-other");
    expect(await getWarmSandboxForConversation("conv-other")).toBeNull();
    expect(await getWarmSandboxForConversation("conv-owner")).not.toBeNull();
  });

  it("createManagedSandbox parks, reconnects, falls back when busy, forceKills, and stays ephemeral when TTL=0", async () => {
    const storage = makeFakeStorage();
    const { provider, created, connectedIds } = makeFakeProvider({ warmTtlSeconds: 900, maxActive: 2 });

    // 1. Create and park on cleanup (renew called, kill NOT called).
    const first = createManagedSandbox({
      userId: "user-1",
      conversationId: "conv-warm",
      warm: true,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage,
      sandboxProvider: provider,
      registerRunId: "run-1",
    });
    const s1 = await first.getSandbox();
    expect(s1.id).toBe("sbx-1");
    await first.cleanup();

    expect(created[0]!.renew).toHaveBeenCalledWith(1080);
    expect(created[0]!.kill).not.toHaveBeenCalled();
    expect(await getWarmSandboxForConversation("conv-warm")).toMatchObject({ sandboxId: "sbx-1" });

    // 2. Next run with matching userId & mountedWorkspaceIds reconnects and renews.
    const second = createManagedSandbox({
      userId: "user-1",
      conversationId: "conv-warm",
      warm: true,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage,
      sandboxProvider: provider,
      registerRunId: "run-2",
    });
    const s2 = await second.getSandbox();
    expect(s2.id).toBe("sbx-1");
    expect(connectedIds).toEqual(["sbx-1"]);
    expect(created).toHaveLength(1);
    expect(created[0]!.renew).toHaveBeenCalledTimes(2);

    // 3. Concurrent run in the same conversation shares the SAME in-process controller & container.
    const concurrent = createManagedSandbox({
      userId: "user-1",
      conversationId: "conv-warm",
      warm: true,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage,
      sandboxProvider: provider,
      registerRunId: "run-3",
    });
    const s3 = await concurrent.getSandbox();
    expect(s3.id).toBe("sbx-1");
    expect(created).toHaveLength(1);
    await concurrent.cleanup();
    expect(created[0]!.kill).not.toHaveBeenCalled();
    expect(await getWarmSandboxForConversation("conv-warm")).toMatchObject({ sandboxId: "sbx-1" });

    // 4. forceKill removes Redis mapping and kills sbx-1.
    await second.forceKill();
    expect(created[0]!.kill).toHaveBeenCalledTimes(1);
    expect(await getWarmSandboxForConversation("conv-warm")).toBeNull();
    await second.cleanup();
    expect(created[0]!.kill).toHaveBeenCalledTimes(1);

    // 5. Ephemeral runs under global cap count toward maxActive while locked,
    //    never bind a conversation key, and clean up on finish.
    const capProvider = makeFakeProvider({ warmTtlSeconds: 900, maxActive: 1 });
    const ephManaged = createManagedSandbox({
      userId: "user-1",
      conversationId: "conv-eph-cap",
      warm: false,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage,
      sandboxProvider: {
        ...capProvider.provider,
        create: async opts => ({ ...await capProvider.provider.create(opts), nodeId: "test-cap" }),
      },
      registerRunId: "run-eph-1",
    });
    const sEph = await ephManaged.getSandbox();
    expect(sEph.id).toBe("sbx-1");
    expect(await getWarmSandboxForConversation("conv-eph-cap")).toBeNull();
    const evicted: string[] = [];
    await expect(allocateSlot(1, evicted)).rejects.toThrow("OpenSandbox max active sandboxes reached");
    expect(evicted).toEqual([]);
    expect(await getActiveWarmLeaseCount(sEph.id)).toBe(1);
    await ephManaged.cleanup();
    expect(capProvider.created[0]!.kill).toHaveBeenCalledTimes(1);

    // 6. Mismatched warm record held leased by another replica is NOT killed; caller runs ephemerally.
    const busyMismatch = makeRecord({
      sandboxId: "sbx-busy-mismatch",
      conversationId: "conv-mismatch",
      userId: "user-other",
      mountedWorkspaceIds: ["ws-other"],
    });
    await registerWarmSandbox(busyMismatch, "other-run", 900);
    // Put an active teardown guard? No: shared leases allow acquireWarmSandboxLock unless guarded;
    // keep testing mismatch handling with an active teardown guard held by the other replica.
    const { acquireWarmSandboxTeardownGuard, releaseWarmSandboxTeardownGuard } = await import(
      "../src/agent/sandbox-registry.js"
    );
    await releaseWarmSandboxLock("sbx-busy-mismatch", "other-run");
    expect(await acquireWarmSandboxTeardownGuard("sbx-busy-mismatch", "other-guard")).toBe(true);
    const mismatchKill = vi.fn(async () => undefined);
    setWarmSandboxKiller(mismatchKill);
    const mmProvider = makeFakeProvider({ warmTtlSeconds: 900, maxActive: 3 });
    const mmManaged = createManagedSandbox({
      userId: "user-1",
      conversationId: "conv-mismatch",
      warm: true,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage,
      sandboxProvider: mmProvider.provider,
      registerRunId: "run-mm",
    });
    const sMm = await mmManaged.getSandbox();
    expect(sMm.id).toBe("sbx-1");
    expect(await getWarmSandboxForConversation("conv-mismatch")).toMatchObject({
      sandboxId: "sbx-busy-mismatch",
    });
    expect(mismatchKill).not.toHaveBeenCalled();
    await mmManaged.cleanup();
    expect(mmProvider.created[0]!.kill).toHaveBeenCalledTimes(1);
    await releaseWarmSandboxTeardownGuard("sbx-busy-mismatch", "other-guard");

    // 7. TTL=0 still counts against capacity, without a reusable conversation binding.
    const ephemeralEnv = makeFakeProvider({ warmTtlSeconds: 0, maxActive: 2 });
    const ephemeral = createManagedSandbox({
      userId: "user-1",
      conversationId: "conv-ephemeral",
      warm: true,
      workspaceId: "ws-default",
      workspacePrefix: "users/user-1/workspace",
      storage,
      sandboxProvider: ephemeralEnv.provider,
      registerRunId: "run-4",
    });
    const s4 = await ephemeral.getSandbox();
    expect(s4.id).toBe("sbx-1");
    await ephemeral.cleanup();
    expect(ephemeralEnv.created[0]!.kill).toHaveBeenCalledTimes(1);
    expect(ephemeralEnv.created[0]!.renew).not.toHaveBeenCalled();
    expect(await getWarmSandboxForConversation("conv-ephemeral")).toBeNull();
  });

  describe("node capacity with warm reuse disabled", () => {
    const nodeId = "cold-only";
    const load = async () => (await getSandboxNodeLoads([nodeId])).get(nodeId);

    function replica(runId: string) {
      const node = new OpenSandboxProvider({
        id: nodeId, domain: "https://sandbox.example.com", image: "example",
        maxActive: 1, warmTtlSeconds: 0, cpu: "1", memory: "1Gi",
      });
      const fake = createFakeSandbox({ id: runId, scanMode: "none" });
      vi.spyOn(node, "ensureReachable").mockResolvedValue(undefined);
      const create = vi.spyOn(node, "create").mockResolvedValue({ ...fake.sandbox, nodeId });
      const managed = createManagedSandbox({
        userId: "user-1", conversationId: "conv-cold", warm: true, registerRunId: runId,
        workspaceId: "ws-default", workspacePrefix: "users/user-1/workspace",
        storage: makeFakeStorage(), sandboxProvider: new OpenSandboxPoolProvider([node]),
      });
      return { managed, fake, create };
    }

    it("holds the shared slot through creation, execution and shutdown across two replicas", async () => {
      const a = replica("cold-a");
      const b = replica("cold-b");
      const creating = Promise.withResolvers<void>();
      const created = Promise.withResolvers<void>();
      const killing = Promise.withResolvers<void>();
      const killed = Promise.withResolvers<void>();
      a.create.mockImplementationOnce(async () => {
        creating.resolve();
        await created.promise;
        return { ...a.fake.sandbox, nodeId };
      });
      a.fake.kill.mockImplementationOnce(async () => {
        killing.resolve();
        await killed.promise;
      });
      const pending = a.managed.getSandbox();
      const blocked = async () => {
        expect(await load()).toBe(1);
        await expect(b.managed.getSandbox()).rejects.toThrow("OpenSandbox max active sandboxes reached");
        expect(b.create).not.toHaveBeenCalled();
      };
      try {
        await creating.promise;
        await blocked();
        created.resolve();
        expect((await pending).id).toBe("cold-a");
        expect(await getWarmSandboxForConversation("conv-cold")).toBeNull();
        expect(await getActiveWarmLeaseCount("cold-a")).toBe(1);
        await blocked();
        const closing = a.managed.cleanup();
        await killing.promise;
        await blocked();
        killed.resolve();
        await closing;
        expect(await load()).toBe(0);
        expect(await getActiveWarmLeaseCount("cold-a")).toBe(0);
        expect((await b.managed.getSandbox()).id).toBe("cold-b");
        expect(await load()).toBe(1);
        expect(a.fake.renew).not.toHaveBeenCalled();
      } finally {
        created.resolve();
        killed.resolve();
        await pending;
        await a.managed.cleanup();
        await b.managed.cleanup();
      }
      expect(a.fake.kill).toHaveBeenCalledTimes(1);
      expect(b.fake.kill).toHaveBeenCalledTimes(1);
      expect(await load()).toBe(0);
    });

    it("stops a reserved instance if its capacity lease cannot be registered", async () => {
      const { managed, fake } = replica("cold-conflict");
      expect(await acquireWarmSandboxTeardownGuard("cold-conflict", "sweeper")).toBe(true);
      try {
        await expect(managed.getSandbox()).rejects.toThrow(/capacity lease/);
        expect(fake.kill).toHaveBeenCalledTimes(1);
        expect(fake.close).toHaveBeenCalledTimes(1);
        expect(await load()).toBe(0);
      } finally {
        await releaseWarmSandboxTeardownGuard("cold-conflict", "sweeper");
        await managed.cleanup();
      }
    });

    it("rejects a late create after another replica took the expired slot", async () => {
      const a = replica("late");
      const b = replica("replacement");
      const clock = vi.spyOn(Date, "now");
      a.create.mockImplementationOnce(async () => {
        clock.mockReturnValue(Date.now() + 61_000);
        await b.managed.getSandbox();
        return { ...a.fake.sandbox, nodeId };
      });
      try {
        await expect(a.managed.getSandbox()).rejects.toThrow(/capacity lease/);
        expect(a.fake.kill).toHaveBeenCalledTimes(1);
        expect(b.fake.kill).not.toHaveBeenCalled();
        expect(await getActiveWarmLeaseCount("replacement")).toBe(1);
        expect(await load()).toBe(1);
      } finally {
        clock.mockRestore();
        await a.managed.cleanup();
        await b.managed.cleanup();
      }
    });

    it("leaves a failed stop for the sweeper instead of losing the instance", async () => {
      const { managed, fake } = replica("retry-stop");
      await managed.getSandbox();
      fake.kill.mockRejectedValueOnce(new Error("node unreachable"));
      await managed.cleanup();
      expect(fake.close).toHaveBeenCalledTimes(1);
      expect(await load()).toBe(1);
      expect(await getActiveWarmLeaseCount("retry-stop")).toBe(0);
      const killById = vi.fn(async () => undefined);
      expect(await evictOneLruWarmSandboxOnNodes({ nodeIds: [nodeId], warmTtlSeconds: 0, killById })).toBe(nodeId);
      expect(killById).toHaveBeenCalledWith("retry-stop", nodeId);
      expect(await load()).toBe(0);
    });

    it("recovers an orphaned ephemeral slot without sweeping live leases", async () => {
      const record = makeRecord({
        nodeId, sandboxId: "orphan", conversationId: "", ephemeral: true,
        lastUsedAt: Date.now() - 120_000,
      });
      const killById = vi.fn(async () => undefined);
      const sweep = () => sweepIdleWarmSandboxes({ warmTtlSeconds: 0, skipThrottle: true, killById });
      expect(await registerWarmSandbox(record, "run", 0)).toBe(true);
      expect(await sweep()).toBe(0);
      expect(await load()).toBe(1);
      await releaseWarmSandboxLock(record.sandboxId, "run");
      expect(await sweep()).toBe(1);
      expect(killById).toHaveBeenCalledWith("orphan", nodeId);
      expect(await load()).toBe(0);
    });
  });

  it("resolves a Fast Sandbox node independently from image nodes and refuses conflicting options", () => {
    const node = { id: "fast", domain: "https://sandbox.example.com", templateId: "tpl-example" };
    const load = (overrides: Record<string, unknown>) => loadConfig({
      NODE_ENV: "test",
      OVO_OPENSANDBOX_NODES: JSON.stringify([{ ...node, ...overrides }]),
    });
    expect(load({}).openSandbox?.nodes[0]).toMatchObject({ ...node, useServerProxy: false });
    for (const overrides of [{ cpu: "1" }, { memory: "1Gi" }, { disk: "6Gi" }, { image: "custom" },
      { templateId: "../other" }, { useServerProxy: true }]) {
      expect(() => load(overrides)).toThrow(/OVO_OPENSANDBOX_NODES/);
    }
  });

  it("supports OVO_OPENSANDBOX_NODES capacity-aware placement, failover, reservation, eviction, and strict nodeId connect", async () => {
    const cfg = loadConfig({
      NODE_ENV: "test",
      OVO_OPENSANDBOX_NODES: JSON.stringify([
        { id: "big", domain: "https://sbx-big.example.com", maxActive: 6, cpu: "2", memory: "4Gi" },
        { id: "small", domain: "https://sbx-small.example.com", maxActive: 2, cpu: "1", memory: "1Gi" },
      ]),
      OVO_SEARXNG_URL: "http://searxng:8080",
      OVO_FREE_MODELS: JSON.stringify([
        {
          id: "example-provider",
          label: "Example Provider",
          provider: "openai_compatible",
          baseUrl: "https://llm.example.com/v1",
          apiKey: "sk-local",
          models: [{ id: "qwen3-coder" }],
        },
      ]),
    });
    expect(cfg.openSandbox?.nodes).toHaveLength(2);
    expect(cfg.openSandbox?.maxActive).toBe(8);
    expect(cfg.openSandbox?.nodes[0]?.image).toBe("ghcr.io/zpoteiti/helloovo-sandbox:latest");
    expect(cfg.searxng.url).toBe("http://searxng:8080");
    expect(cfg.freeModels[0]?.models[0]).toMatchObject({
      id: "qwen3-coder",
      dailyTokens: 1_000_000,
      maxConcurrency: 1,
    });
    expect(createSandboxProvider(cfg)).toBeInstanceOf(OpenSandboxPoolProvider);

    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        OVO_OPENSANDBOX_NODES: JSON.stringify([
          { id: "bad", domain: "https://sbx.example.com", maxActive: 0 },
        ]),
      }),
    ).toThrow(/OVO_OPENSANDBOX_NODES/);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        OVO_OPENSANDBOX_NODES: JSON.stringify([
          { id: "bad", domain: "not-a-url", maxActive: 1 },
        ]),
      }),
    ).toThrow(/OVO_OPENSANDBOX_NODES/);
    expect(() =>
      loadConfig({
        NODE_ENV: "test",
        OVO_FREE_MODELS: JSON.stringify([
          { id: "bad", provider: "openai_compatible", apiKey: "k", models: [{ id: "m" }] },
        ]),
      }),
    ).toThrow(/baseUrl/);

    // Capacity-aware ranking: big(6) + small(2) at equal priority distributes
    // proportionally without overloading small.
    const placements: string[] = [];
    const loads = new Map<string, number>([
      ["big", 0],
      ["small", 0],
    ]);
    const makeNode = (id: string, maxActive: number, priority = 0) => ({
      nodeId: id,
      maxActive,
      priority,
      warmTtlSeconds: 900,
      activeCount: 0,
      isOffline: false,
      ensureReachable: vi.fn(async () => undefined),
      create: vi.fn(async () => {
        placements.push(id);
        loads.set(id, (loads.get(id) ?? 0) + 1);
        return { ...makeFakeSandboxInstance(`sbx-${id}-${placements.length}`).instance, nodeId: id };
      }),
      connect: vi.fn(async (sid: string) => ({ ...makeFakeSandboxInstance(sid).instance, nodeId: id })),
    });
    const bigNode = makeNode("big", 6, 0);
    const smallNode = makeNode("small", 2, 0);
    const capPool = new OpenSandboxPoolProvider([bigNode as never, smallNode as never], {
      getNodeLoads: async () => new Map(loads),
      tryReserveNode: async (nodeId, maxActive) => (loads.get(nodeId) ?? 0) < maxActive,
      releaseNodeReservation: async () => undefined,
    });
    for (let i = 0; i < 8; i += 1) {
      await capPool.create({ workspaceId: `ws-${i}`, skipLocalLimit: true });
    }
    expect(placements).toEqual(["big", "small", "big", "big", "big", "small", "big", "big"]);
    expect(loads.get("small")).toBe(2);
    expect(loads.get("big")).toBe(6);

    // Priority tiering: priority 0 fills before priority 1 is touched.
    const prioOrder: string[] = [];
    const prioLoads = new Map<string, number>([
      ["primary", 0],
      ["secondary", 0],
    ]);
    const makePrioNode = (id: string, maxActive: number, priority: number) => ({
      nodeId: id,
      maxActive,
      priority,
      warmTtlSeconds: 900,
      activeCount: 0,
      isOffline: false,
      ensureReachable: vi.fn(async () => undefined),
      create: vi.fn(async () => {
        prioOrder.push(id);
        prioLoads.set(id, (prioLoads.get(id) ?? 0) + 1);
        return { ...makeFakeSandboxInstance(`sbx-${id}-${prioOrder.length}`).instance, nodeId: id };
      }),
      connect: vi.fn(async (sid: string) => ({ ...makeFakeSandboxInstance(sid).instance, nodeId: id })),
    });
    const prioPool = new OpenSandboxPoolProvider(
      [makePrioNode("secondary", 2, 1) as never, makePrioNode("primary", 2, 0) as never],
      {
        getNodeLoads: async () => new Map(prioLoads),
        tryReserveNode: async (nodeId, maxActive) => (prioLoads.get(nodeId) ?? 0) < maxActive,
        releaseNodeReservation: async () => undefined,
      },
    );
    for (let i = 0; i < 4; i += 1) {
      await prioPool.create({ workspaceId: `ws-p-${i}`, skipLocalLimit: true });
    }
    expect(prioOrder).toEqual(["primary", "primary", "secondary", "secondary"]);

    // When all nodes are full, eviction hook frees a slot on a healthy node and retries.
    const evictHook = vi.fn(async () => {
      prioLoads.set("primary", 1);
      return "primary";
    });
    await prioPool.create({
      workspaceId: "ws-evict",
      skipLocalLimit: true,
      evictIdleOnNodes: evictHook,
    });
    expect(evictHook).toHaveBeenCalledWith(["secondary", "primary"]);
    expect(prioOrder[4]).toBe("primary");

    // Multi-replica Redis reservation blocks concurrent over-allocation on a node.
    const recBig = makeRecord({ sandboxId: "sbx-res-1", nodeId: "big", conversationId: "c-res-1", lastUsedAt: 100 });
    await registerWarmSandbox(recBig, "tok-1", 900);
    await releaseWarmSandboxLock(recBig.sandboxId, "tok-1");
    expect(await tryReserveSandboxNodeSlot("big", 2, "res-a")).toBe(true);
    expect(await tryReserveSandboxNodeSlot("big", 2, "res-b")).toBe(false);
    expect((await getSandboxNodeLoads(["big", "small"])).get("big")).toBe(2);
    await releaseSandboxNodeReservation("big", "res-a");
    expect((await getSandboxNodeLoads(["big", "small"])).get("big")).toBe(1);
    const freedNode = await evictOneLruWarmSandboxOnNodes({
      nodeIds: ["big", "small"],
      warmTtlSeconds: 900,
      killById: async () => undefined,
    });
    expect(freedNode).toBe("big");
    expect((await getSandboxNodeLoads(["big", "small"])).get("big")).toBe(0);

    // Failover & strict nodeId connect (unknown nodeId throws instead of falling back).
    const nodeA = {
      nodeId: "secondary",
      maxActive: 2,
      priority: 0,
      warmTtlSeconds: 900,
      activeCount: 0,
      isOffline: false,
      ensureReachable: vi.fn(async () => {
        throw new Error("secondary offline");
      }),
      create: vi.fn(async () => {
        throw new Error("secondary offline");
      }),
      connect: vi.fn(async (id: string) => ({ ...makeFakeSandboxInstance(id).instance, nodeId: "secondary" })),
    };
    const nodeB = {
      nodeId: "primary",
      maxActive: 8,
      priority: 0,
      warmTtlSeconds: 900,
      activeCount: 0,
      isOffline: false,
      ensureReachable: vi.fn(async () => undefined),
      create: vi.fn(async () => ({ ...makeFakeSandboxInstance("sbx-primary").instance, nodeId: "primary" })),
      connect: vi.fn(async (id: string) => ({ ...makeFakeSandboxInstance(id).instance, nodeId: "primary" })),
    };
    const pool = new OpenSandboxPoolProvider([nodeA as never, nodeB as never]);
    expect(pool.maxActive).toBe(10);
    await expect(pool.ensureReachable()).resolves.toBeUndefined();
    const created = await pool.create({ workspaceId: "ws-1" });
    expect(created.id).toBe("sbx-primary");
    expect(created.nodeId).toBe("primary");
    const reconnected = await pool.connect("sbx-primary", "primary");
    expect(reconnected.nodeId).toBe("primary");
    expect(nodeB.connect).toHaveBeenCalledWith("sbx-primary");
    expect(nodeA.connect).not.toHaveBeenCalled();
    await expect(pool.connect("sbx-ghost", "removed-node")).rejects.toThrow(
      /Unknown OpenSandbox node "removed-node"/,
    );
    await expect(pool.control("resume", "sbx-ghost", "removed-node"))
      .rejects.toMatchObject({ code: "sandbox_node_removed" });
    expect(nodeA.connect).not.toHaveBeenCalled();
    expect(nodeB.connect).toHaveBeenCalledTimes(1);
  });
});
