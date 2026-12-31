import { afterEach, describe, expect, it, vi } from "vitest";
import * as meter from "../src/agent/compute-usage.js";
import { getRedisClient } from "../src/infra/redis.js";
import { createManagedSandbox } from "../src/agent/managed-sandbox.js";
import { computerKey, loadComputerScope, type ComputerScope } from "../src/agent/computer-scope.js";
import {
  acquireWarmSandboxLock, evictSandboxesForWorkspace, getActiveWarmLeaseCount,
  getWarmSandboxForConversation, parkWarmSandbox, registerWarmSandbox, releaseWarmSandboxLock,
  releaseWarmSandboxLockByRunId, renewOwnedWarmSandboxLocks, removeWarmSandbox, teardownIdleRecord,
} from "../src/agent/sandbox-registry.js";
import { invalidateWorkspaceArchive } from "../src/agent/workspace-archive-cache.js";
import { createSharedToolCallbacks } from "../src/agent/tool-context.js";
import { createFakeSandbox, createFakeSandboxProvider, makeTestMountPlan } from "./helpers/fake-sandbox.js";
import { createFakeStorage } from "./helpers/memory-storage.js";
import type { SandboxProvider } from "../src/agent/sandbox.js";

const access = vi.hoisted(() => vi.fn());
vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  return { db: createSimpleSelectDb(() => []) };
});
vi.mock("../src/security/access.js", async (original) => ({
  ...await original<typeof import("../src/security/access.js")>(),
  listAccessibleWorkspacesForUser: access,
}));
vi.mock("../src/storage/quota.js", async (original) => ({
  ...await original<typeof import("../src/storage/quota.js")>(),
  getUserWorkspaceUsage: async () => ({ usedBytes: 0, existingBytes: 0 }),
}));

const prefix = "users/me/workspace";
const scope = (): ComputerScope => ({
  userId: "me", audience: "personal", permissionMode: "build", workspaceId: "main", workspacePrefix: prefix,
  plans: [makeTestMountPlan({ id: "main", storagePrefix: prefix, ownerUserId: "me" })],
});

function fixture(conversationId: string, sandboxProvider: SandboxProvider, computer = scope()) {
  return {
    computer, userId: computer.userId, workspaceId: computer.workspaceId, workspacePrefix: computer.workspacePrefix,
    sandboxProvider, storage: createFakeStorage().storage, warm: true, conversationId,
  };
}

afterEach(() => { access.mockReset(); });

describe("logical computer lifecycle", () => {
  it("shares across private channels but partitions users, permissions, paths, modes and audiences", () => {
    const a = scope();
    const shared = makeTestMountPlan({ id: "shared", storagePrefix: "team/one", ownerUserId: "team", isDefault: false });
    const b = { ...a, plans: [...a.plans, shared] };
    expect(computerKey(a)).toBe(computerKey(scope()));
    expect(computerKey(a)).not.toBe(computerKey({ ...a, userId: "other" }));
    expect(computerKey(a)).not.toBe(computerKey({ ...a, permissionMode: "plan" }));
    expect(computerKey(b)).toBe(computerKey({ ...b, plans: [...b.plans].reverse() }));
    expect(computerKey(b)).not.toBe(computerKey(a));
    for (const change of [{ writable: false }, { mountPath: "/workspaces/other" }, { storagePrefix: "team/two" }]) {
      expect(computerKey(b)).not.toBe(computerKey({ ...a, plans: [...a.plans, { ...shared, ...change }] }));
    }
    expect(computerKey({ ...a, audience: "automation" })).toBeUndefined();
    expect(computerKey({ ...a, audience: "group" })).toBeUndefined();
  });

  it("does not reuse a personal instance, disk or connections for a group even with the same invoker", async () => {
    const group = await loadComputerScope({
      userId: "me", conversationId: "group-id", permissionMode: "unrestricted", triggerSource: "im",
    }, true);
    const { provider, created } = createFakeSandboxProvider();
    const personal = createManagedSandbox(fixture("web", provider));
    const user = await personal.getSandbox();
    const input = fixture("group-id", provider, group);
    const sandbox = createManagedSandbox(input);
    const list = vi.spyOn(input.storage, "list");
    try {
      const isolated = await sandbox.getSandbox();
      expect(isolated.id).not.toBe(user.id);
      expect(group.plans).toEqual([]);
      const ctx = createSharedToolCallbacks({ userId: "me", conversationId: "group-id", isGroupChannel: true });
      await expect(ctx.bindDevice!("laptop", "exec")).rejects.toMatchObject({ code: "forbidden" });
      await expect(ctx.mcpCallTool!("remote__read", {})).rejects.toMatchObject({ code: "forbidden" });
      expect(await ctx.mcpSearchTools!("", undefined)).toEqual([]);
      expect(await ctx.sendExternalMessage!({ channel: "web", text: "x", conversationId: "other", toolCallId: "t" }))
        .toMatchObject({ ok: false });
    } finally {
      await sandbox.cleanup();
      await personal.cleanup();
    }
    expect(created[1]?.kill).toHaveBeenCalledOnce();
    expect(list).not.toHaveBeenCalled();
    expect(access).not.toHaveBeenCalled();
  });

  it("guards publication until the last private session exits, including a second replica joining a cold start", async () => {
    const { storage, store } = createFakeStorage({ initial: { [prefix + "/note"]: "initial" }, includeEtagInList: true });
    const sb = createFakeSandbox({ id: "pc-test" });
    const hold = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const write = sb.sandbox.writeFile.bind(sb.sandbox);
    vi.spyOn(sb.sandbox, "writeFile").mockImplementationOnce(async (path, bytes) => {
      started.resolve();
      await hold.promise;
      return write(path, bytes);
    });
    const provider: SandboxProvider = {
      kind: "opensandbox", enabled: true, warmTtlSeconds: 300,
      create: vi.fn(async () => sb.sandbox), connect: vi.fn(async () => sb.sandbox),
    };
    // Use two independent local controller maps over the same Redis client.
    const redis = getRedisClient();
    vi.resetModules();
    const cluster = await import("../src/infra/redis.js");
    cluster.setRedisClientsForTests(redis, redis);
    const second = await import("../src/agent/managed-sandbox.js");
    const a = createManagedSandbox({ ...fixture("web", provider), storage });
    const b = createManagedSandbox({ ...fixture("slack", provider), storage });
    const c = second.createManagedSandbox({ ...fixture("wechat", provider), storage });
    const key = computerKey(scope())!;
    try {
      const aBoot = a.getSandbox();
      await started.promise;
      const bBoot = b.getSandbox();
      const cBoot = c.getSandbox();
      await Promise.resolve();
      expect(b.getWarmSandbox()).toBeNull();
      expect(provider.connect).not.toHaveBeenCalled();
      hold.resolve();
      const handles = await Promise.all([aBoot, bBoot, cBoot]);
      expect(handles.map((x) => x.id)).toEqual(["pc-test", "pc-test", "pc-test"]);
      expect(provider.create).toHaveBeenCalledOnce();
      expect(provider.connect).toHaveBeenCalledOnce();
      expect(await getActiveWarmLeaseCount("pc-test")).toBe(2);
      expect(await getWarmSandboxForConversation("web")).toBeNull();
      const record = (await getWarmSandboxForConversation(key))!;
      expect(record.sandboxId).toBe("pc-test");
      expect(await registerWarmSandbox({ ...record, sandboxId: "stale" }, "late", 300)).toBe(false);
      await a.forceKill();
      await a.cleanup();
      expect(sb.kill).not.toHaveBeenCalled();
      sb.fs.set("/workspaces/default/note", Buffer.from("first"));
      await b.afterSandboxExec();
      expect(store.get(prefix + "/note")?.toString()).toBe("first");
      sb.fs.set("/workspaces/default/note", Buffer.from("second"));
      await c.afterSandboxExec();
      expect(store.get(prefix + "/note")?.toString()).toBe("second");
      await b.cleanup();
      expect(await getActiveWarmLeaseCount("pc-test")).toBe(1);
      store.set(prefix + "/other", Buffer.from("new"));
      await invalidateWorkspaceArchive(prefix);
      await c.refreshFromRemote();
      expect(sb.fs.get("/workspaces/default/other")?.toString()).toBe("new");
    } finally {
      hold.resolve();
      await Promise.all([a.cleanup(), b.cleanup(), c.cleanup()]);
    }
    expect(await getActiveWarmLeaseCount("pc-test")).toBe(0);
    expect((await getWarmSandboxForConversation(key))?.sandboxId).toBe("pc-test");
  });

  it("holds a controller lease independent of the first run and idle sweep", async () => {
    const { provider, created } = createFakeSandboxProvider({ idPrefix: "run-detach" });
    const a = createManagedSandbox({ ...fixture("a", provider), registerRunId: "first-run" });
    const b = createManagedSandbox({ ...fixture("b", provider), registerRunId: "second-run" });
    const key = computerKey(scope())!;
    try {
      const { id } = await a.getSandbox();
      expect((await b.getSandbox()).id).toBe(id);
      await a.cleanup();
      await releaseWarmSandboxLockByRunId("first-run");
      expect(await getActiveWarmLeaseCount(id)).toBe(1);
      expect(await renewOwnedWarmSandboxLocks()).toBeGreaterThanOrEqual(1);
      const record = (await getWarmSandboxForConversation(key))!;
      expect(await teardownIdleRecord(record, "idle", created[0]!.kill)).toBe(false);
      expect(created[0]!.kill).not.toHaveBeenCalled();
    } finally {
      await a.cleanup();
      await b.cleanup();
    }
  });

  it.each(["forceKill", "invalidateSandbox", "renewFailure"] as const)(
    "%s cannot retire a computer in use by another replica", async (op) => {
      const { provider, created } = createFakeSandboxProvider({ idPrefix: op });
      const managed = createManagedSandbox(fixture("a", provider));
      const { id } = await managed.getSandbox();
      const binding = computerKey(scope())!;
      const record = (await getWarmSandboxForConversation(binding))!;
      expect(await acquireWarmSandboxLock(id, "peer", record)).toBe(true);
      try {
        if (op === "renewFailure") {
          created[0]!.renew.mockRejectedValueOnce(new Error("temporary disconnect"));
          await managed.cleanup();
        } else await managed[op]();
        expect(await getActiveWarmLeaseCount(id)).toBe(1);
        expect(await getWarmSandboxForConversation(binding)).toMatchObject({ sandboxId: id });
        expect(await getRedisClient().get("ovo:sandbox:baseline:" + id)).not.toBeNull();
        expect(created[0]!.kill).not.toHaveBeenCalled();
        expect(created[0]!.close).toHaveBeenCalledOnce();
      } finally {
        await managed.cleanup();
        await releaseWarmSandboxLock(id, "peer");
        await removeWarmSandbox(id, binding);
      }
    },
  );

  it("rechecks a grant after a delayed create before pulling any private object", async () => {
    const shared = { id: "share", name: "team", ownerUserId: "owner", storagePrefix: "owners/team", isDefault: false, writable: true };
    const personal = { id: "main", storagePrefix: prefix, ownerUserId: "me", writable: true, isDefault: true };
    access.mockResolvedValue([personal, shared]);
    const computer = scope();
    computer.plans.push(makeTestMountPlan(shared));
    const sb = createFakeSandbox({ id: "slow-launch" });
    const { storage } = createFakeStorage();
    const list = vi.spyOn(storage, "list");
    const provider: SandboxProvider = {
      kind: "opensandbox", enabled: true, warmTtlSeconds: 300,
      create: async () => { access.mockResolvedValue([personal]); return sb.sandbox; },
      connect: async () => sb.sandbox,
    };
    const managed = createManagedSandbox({ ...fixture("a", provider, computer), storage });
    try {
      await expect(managed.getSandbox()).rejects.toMatchObject({ code: "forbidden" });
      expect(list).not.toHaveBeenCalled();
      expect(sb.kill).toHaveBeenCalledOnce();
      expect(await getWarmSandboxForConversation(computerKey(computer)!)).toBeNull();
    } finally {
      await managed.cleanup();
    }
  });

  it("emergency eviction still stops background work and drops remote leases", async () => {
    const { provider, created } = createFakeSandboxProvider({ idPrefix: "evict-running" });
    const managed = createManagedSandbox(fixture("channel", provider));
    const { id } = await managed.getSandbox();
    const release = managed.holdLease();
    await managed.cleanup();
    const key = computerKey(scope())!;
    const record = (await getWarmSandboxForConversation(key))!;
    expect(await acquireWarmSandboxLock(id, "peer", record)).toBe(true);
    try {
      await evictSandboxesForWorkspace("main");
      expect(await getActiveWarmLeaseCount(id)).toBe(0);
      expect(await getWarmSandboxForConversation(key)).toBeNull();
      expect(created[0]!.kill).toHaveBeenCalledOnce();
      expect(managed.getWarmSandbox()).toBeNull();
    } finally {
      await release();
    }
  });

  it("re-checks a mounted shared folder before reusing the handle and before publishing", async () => {
    const shared = { id: "share", name: "team", ownerUserId: "owner", storagePrefix: "owners/team", isDefault: false, writable: true };
    const personal = { id: "main", storagePrefix: prefix, ownerUserId: "me", writable: true, isDefault: true };
    access.mockResolvedValue([personal, shared]);
    const computer = scope();
    computer.plans.push(makeTestMountPlan(shared));
    const { provider } = createFakeSandboxProvider();
    const managed = createManagedSandbox(fixture("web", provider, computer));
    try {
      await managed.getSandbox();
      access.mockResolvedValue([personal, { ...shared, writable: false }]);
      await expect(managed.getSandbox()).rejects.toMatchObject({ code: "forbidden" });
      await expect(managed.afterSandboxExec()).rejects.toMatchObject({ code: "forbidden" });
      access.mockResolvedValue([personal]);
      await expect(managed.getSandbox()).rejects.toMatchObject({ code: "forbidden" });
    } finally {
      await managed.forceKill();
      await managed.cleanup();
    }
  });
});

describe("resuming a metered computer", () => {
  async function parked(id: string) {
    const { provider } = createFakeSandboxProvider({ idPrefix: id });
    const initial = createManagedSandbox(fixture("web", provider));
    const first = await initial.getSandbox();
    await initial.cleanup();
    const saved = (await getWarmSandboxForConversation(computerKey(scope())!))!;
    expect(await acquireWarmSandboxLock(first.id, "setup", saved)).toBe(true);
    const rec = { ...saved, sleep: { since: Date.now(), refreshedAt: Date.now() } };
    await parkWarmSandbox(rec, "setup", 300);
    vi.mocked(first.renew).mockClear();
    const control = vi.fn<NonNullable<SandboxProvider["control"]>>(async () => undefined);
    provider.control = control;
    return { provider, control, first, rec };
  }

  it("does not unpause if a concurrent job spends the last seconds during boot", async () => {
    const { provider, control, rec } = await parked("budget-race");
    const managed = createManagedSandbox(fixture("web", provider));
    const limit = vi.spyOn(meter, "requireComputeTime").mockResolvedValueOnce(2000)
      .mockRejectedValue(Object.assign(new Error("Exhausted"), { status: 429 }));
    try {
      await expect(managed.getSandbox()).rejects.toMatchObject({ status: 429 });
      expect(control).not.toHaveBeenCalled();
      expect(provider.connect).not.toHaveBeenCalled();
      expect((await getWarmSandboxForConversation(rec.conversationId))?.sleep).toEqual(rec.sleep);
      expect(await getActiveWarmLeaseCount(rec.sandboxId)).toBe(0);
    } finally {
      limit.mockRestore();
      await managed.cleanup();
      await removeWarmSandbox(rec.sandboxId, rec.conversationId);
    }
  });

  it("retires an obsolete environment using the new awake record and restores the latest", async () => {
    const { provider, first, control, rec } = await parked("obsolete");
    const restore = vi.fn(async () => undefined);
    const managed = createManagedSandbox({ ...fixture("web", provider), lifecycle: { current: async () => false, restore } });
    try {
      const active = await managed.getSandbox();
      expect(active.id).not.toBe(first.id);
      expect(control.mock.calls.map(([action, id]) => [action, id])).toEqual([["resume", first.id], ["kill", first.id]]);
      expect(restore).toHaveBeenCalledOnce();
      expect(await getActiveWarmLeaseCount(first.id)).toBe(0);
      expect((await getWarmSandboxForConversation(rec.conversationId))?.sandboxId).toBe(active.id);
    } finally {
      await managed.cleanup();
      const next = await getWarmSandboxForConversation(rec.conversationId);
      if (next) await removeWarmSandbox(next.sandboxId, next.conversationId);
    }
  });

  it("keeps an unreachable computer and permits a replacement only when a removed node has no live holders", async () => {
    const { provider, control, first, rec } = await parked("removed");
    const offline = Object.assign(new Error("temporarily unreachable"), { code: "sandbox_offline" });
    const removed = Object.assign(new Error("node removed by administrator"), { code: "sandbox_node_removed" });
    control.mockRejectedValueOnce(offline).mockRejectedValue(removed);
    const open = () => createManagedSandbox(fixture("web", provider));
    const a = open();
    try { await expect(a.getSandbox()).rejects.toBe(offline); }
    finally { await a.cleanup(); }
    const held = (await getWarmSandboxForConversation(rec.conversationId))!;
    expect(held.sleep).toEqual(rec.sleep);
    expect(await acquireWarmSandboxLock(first.id, "peer", held)).toBe(true);
    const b = open();
    try {
      await expect(b.getSandbox()).rejects.toBe(removed);
      expect(await getActiveWarmLeaseCount(first.id)).toBe(1);
      expect(provider.create).toHaveBeenCalledOnce();
    } finally {
      await b.cleanup();
      await releaseWarmSandboxLock(first.id, "peer");
    }
    const c = open();
    try {
      const next = await c.getSandbox();
      expect(next.id).not.toBe(first.id);
      expect((await getWarmSandboxForConversation(rec.conversationId))?.sandboxId).toBe(next.id);
      expect(provider.create).toHaveBeenCalledTimes(2);
    } finally {
      await c.cleanup();
      const next = await getWarmSandboxForConversation(rec.conversationId);
      if (next) await removeWarmSandbox(next.sandboxId, next.conversationId);
    }
  });

  it("does not resume a sleeping disk without its last saved baseline", async () => {
    const { provider, first, rec, control } = await parked("lost-baseline");
    await getRedisClient().del("ovo:sandbox:baseline:" + rec.sandboxId);
    const opts = fixture("web", provider);
    await opts.storage.write(prefix + "/new", "changed on the web");
    const managed = createManagedSandbox(opts);
    try {
      const next = await managed.getSandbox();
      expect(next.id).not.toBe(first.id);
      expect(await next.readFile("/workspaces/default/new")).toEqual(Buffer.from("changed on the web"));
      expect(control.mock.calls.map(([action, id]) => [action, id])).toEqual([["kill", first.id]]);
      expect(provider.connect).not.toHaveBeenCalled();
    } finally {
      await managed.cleanup();
      const next = await getWarmSandboxForConversation(rec.conversationId);
      if (next) await removeWarmSandbox(next.sandboxId, next.conversationId);
    }
  });

  it("caps the reconnected lease and rechecks allowance after refreshing a local handle", async () => {
    const { provider, first, rec } = await parked("short");
    const managed = createManagedSandbox(fixture("web", provider));
    const limit = vi.spyOn(meter, "requireComputeTime").mockResolvedValue(3140);
    try {
      expect((await managed.getSandbox()).id).toBe(first.id);
      expect(first.renew).toHaveBeenCalledWith(124);
      limit.mockResolvedValueOnce(10).mockRejectedValue(Object.assign(new Error("Exhausted"), { status: 429 }));
      await expect(managed.getSandbox()).rejects.toMatchObject({ status: 429 });
    } finally {
      limit.mockRestore();
      await managed.cleanup();
      await removeWarmSandbox(rec.sandboxId, rec.conversationId);
    }
  });
});
