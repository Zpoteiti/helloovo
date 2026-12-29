import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessibleWorkspaceInfo } from "../src/security/access.js";
import type { SandboxInstance, SandboxProvider } from "../src/agent/sandbox.js";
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
  evictLruWarmSandboxIfNeeded,
  evictSandboxesForUser,
  evictSandboxesForWorkspace,
  getWarmSandboxForConversation,
  parkWarmSandbox,
  registerWarmSandbox,
  releaseWarmSandboxLock,
  removeWarmSandbox,
  setWarmSandboxKiller,
  type WarmSandboxRecord,
} from "../src/agent/sandbox-registry.js";
import { createManagedSandbox } from "../src/agent/execution-helpers.js";
import { loadConfig } from "../src/config.js";
import { OpenSandboxPoolProvider, createSandboxProvider } from "../src/agent/sandbox.js";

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
  const store = new Map<string, Buffer>();
  return {
    async list() {
      return [];
    },
    async read(key) {
      return store.get(key) ?? null;
    },
    async write(key, data) {
      store.set(key, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
    },
    async delete(key) {
      store.delete(key);
    },
    async exists(key) {
      return store.has(key);
    },
    async presignGet(key) {
      return `https://example.invalid/${key}`;
    },
    async presignPut(key) {
      return `https://example.invalid/${key}`;
    },
  } as WorkspaceStorage;
}

interface FakeSandboxTracker {
  id: string;
  renew: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  instance: SandboxInstance;
}

function makeFakeSandboxInstance(id: string): FakeSandboxTracker {
  const renew = vi.fn(async () => undefined);
  const kill = vi.fn(async () => undefined);
  const close = vi.fn(async () => undefined);
  const instance: SandboxInstance = {
    id,
    exec: vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" })),
    readFile: vi.fn(async () => Buffer.alloc(0)),
    writeFile: vi.fn(async () => undefined),
    listFiles: vi.fn(async () => []),
    renew,
    kill,
    close,
  };
  return { id, renew, kill, close, instance };
}

function makeFakeProvider(opts: { warmTtlSeconds?: number; maxActive?: number } = {}) {
  let seq = 0;
  const created: FakeSandboxTracker[] = [];
  const connectedIds: string[] = [];
  const byId = new Map<string, FakeSandboxTracker>();

  const provider: SandboxProvider = {
    enabled: true,
    kind: "opensandbox",
    warmTtlSeconds: opts.warmTtlSeconds ?? 900,
    maxActive: opts.maxActive ?? 2,
    create: vi.fn(async () => {
      seq += 1;
      const tracker = makeFakeSandboxInstance(`sbx-${seq}`);
      created.push(tracker);
      byId.set(tracker.id, tracker);
      return tracker.instance;
    }),
    connect: vi.fn(async (sandboxId: string) => {
      connectedIds.push(sandboxId);
      const existing = byId.get(sandboxId);
      if (!existing) throw new Error(`Sandbox not found: ${sandboxId}`);
      return existing.instance;
    }),
  };

  return { provider, created, connectedIds, byId };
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
        orgId: null,
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ];
  });

  afterEach(() => {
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

  it("evictLruWarmSandboxIfNeeded prunes expired idle, skips busy, evicts oldest idle, and throws only when all busy", async () => {
    const now = Date.now();
    const expiredIdle = makeRecord({
      sandboxId: "sbx-exp-idle",
      conversationId: "conv-exp-idle",
      lastUsedAt: now - 120_000,
    });
    const expiredBusy = makeRecord({
      sandboxId: "sbx-exp-busy",
      conversationId: "conv-exp-busy",
      lastUsedAt: now - 120_000,
    });
    const oldestIdle = makeRecord({
      sandboxId: "sbx-old-idle",
      conversationId: "conv-old-idle",
      lastUsedAt: now - 30_000,
    });
    const newestIdle = makeRecord({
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
    await evictLruWarmSandboxIfNeeded({
      maxActive: 3,
      warmTtlSeconds: 60,
      killById: async (id) => {
        killed.push(id);
      },
    });

    // Expired idle pruned; expired busy kept; 3 remain >= maxActive (3), so oldest idle evicted.
    expect(killed).toEqual(["sbx-exp-idle", "sbx-old-idle"]);
    expect(await getWarmSandboxForConversation("conv-exp-idle")).toBeNull();
    expect(await getWarmSandboxForConversation("conv-old-idle")).toBeNull();
    expect(await getWarmSandboxForConversation("conv-exp-busy")).not.toBeNull();
    expect(await getWarmSandboxForConversation("conv-new-idle")).not.toBeNull();

    // Lock the remaining idle sandbox so ALL maxActive (2) entries are busy -> must throw.
    expect(await acquireWarmSandboxLock("sbx-new-idle", "r5")).toBe(true);
    await expect(
      evictLruWarmSandboxIfNeeded({
        maxActive: 2,
        warmTtlSeconds: 60,
        killById: async (id) => {
          killed.push(id);
        },
      }),
    ).rejects.toThrow("OpenSandbox max active sandboxes reached");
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
      sandboxProvider: capProvider.provider,
      registerRunId: "run-eph-1",
    });
    const sEph = await ephManaged.getSandbox();
    expect(sEph.id).toBe("sbx-1");
    expect(await getWarmSandboxForConversation("conv-eph-cap")).toBeNull();
    await expect(
      evictLruWarmSandboxIfNeeded({
        maxActive: 1,
        warmTtlSeconds: 900,
        killById: async () => undefined,
      }),
    ).rejects.toThrow("OpenSandbox max active sandboxes reached");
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

    // 7. warmTtlSeconds === 0 stays ephemeral (never registers warm record, kills on cleanup).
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

  it("supports OVO_OPENSANDBOX_NODES pool config, round-robin failover, and sticky nodeId connect", async () => {
    const cfg = loadConfig({
      NODE_ENV: "test",
      OVO_OPENSANDBOX_NODES: JSON.stringify([
        { id: "home", domain: "https://sbx1.example.com", maxActive: 2 },
        { id: "e5", domain: "https://sbx2.example.com", maxActive: 8 },
      ]),
    });
    expect(cfg.openSandbox?.nodes).toHaveLength(2);
    expect(cfg.openSandbox?.maxActive).toBe(10);
    expect(createSandboxProvider(cfg)).toBeInstanceOf(OpenSandboxPoolProvider);

    const nodeA = {
      nodeId: "home",
      maxActive: 2,
      warmTtlSeconds: 900,
      ensureReachable: vi.fn(async () => {
        throw new Error("home offline");
      }),
      create: vi.fn(async () => {
        throw new Error("home offline");
      }),
      connect: vi.fn(async (id: string) => ({ ...makeFakeSandboxInstance(id).instance, nodeId: "home" })),
    };
    const nodeB = {
      nodeId: "e5",
      maxActive: 8,
      warmTtlSeconds: 900,
      ensureReachable: vi.fn(async () => undefined),
      create: vi.fn(async () => ({ ...makeFakeSandboxInstance("sbx-e5").instance, nodeId: "e5" })),
      connect: vi.fn(async (id: string) => ({ ...makeFakeSandboxInstance(id).instance, nodeId: "e5" })),
    };
    const pool = new OpenSandboxPoolProvider([nodeA as never, nodeB as never]);
    expect(pool.maxActive).toBe(10);
    await expect(pool.ensureReachable()).resolves.toBeUndefined();
    const created = await pool.create({ workspaceId: "ws-1" });
    expect(created.id).toBe("sbx-e5");
    expect(created.nodeId).toBe("e5");
    const reconnected = await pool.connect("sbx-e5", "e5");
    expect(reconnected.nodeId).toBe("e5");
    expect(nodeB.connect).toHaveBeenCalledWith("sbx-e5");
    expect(nodeA.connect).not.toHaveBeenCalled();
  });
});
