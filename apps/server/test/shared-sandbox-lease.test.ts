import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessibleWorkspaceInfo } from "../src/security/access.js";
import type { SandboxProvider } from "../src/agent/sandbox.js";

const mockWorkspaces = vi.hoisted(() => ({
  rows: [] as AccessibleWorkspaceInfo[],
}));

vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  return { db: createSimpleSelectDb(() => mockWorkspaces.rows) };
});

vi.mock("../src/security/access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/security/access.js")>();
  return {
    ...actual,
    listAccessibleWorkspacesForUser: vi.fn(async () => mockWorkspaces.rows),
  };
});

import { getRedisClient } from "../src/infra/redis.js";
import {
  SandboxSyncSession,
  packDirtyWorkspacesOnIdle,
  resolveSandboxMountPlans,
} from "../src/agent/sandbox-sync.js";
import {
  archiveKeyForGen,
  invalidateWorkspaceArchive,
  manifestKeyForGen,
  setWorkspaceArchivePointer,
} from "../src/agent/workspace-archive-cache.js";
import {
  getActiveWarmLeaseCount,
  getWarmSandboxForConversation,
  registerWarmSandbox,
  releaseWarmSandboxLock,
  setBeforeIdleKillHook,
  sweepIdleWarmSandboxes,
} from "../src/agent/sandbox-registry.js";
import { createManagedSandbox } from "../src/agent/execution-helpers.js";
import { createFakeStorage, sha256Hex as sha } from "./helpers/memory-storage.js";
import {
  createFakeSandbox,
  installArchiveLuaSupport,
  makeTestMountPlan,
} from "./helpers/fake-sandbox.js";

describe("shared warm sandbox leases, safe reconnect, and idle archive packing", () => {
  beforeEach(() => {
    setBeforeIdleKillHook(null);
    mockWorkspaces.rows = [
      {
        id: "ws-shared-1",
        name: "Default",
        storagePrefix: "users/u-shared/workspace",
        ownerUserId: "u-shared",
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ];
  });

  afterEach(async () => {
    setBeforeIdleKillHook(null);
    const client = getRedisClient();
    await client.del("ovo:sandbox:warm", "ovo:sandbox:conv:conv-bg", "ovo:sandbox:conv:conv-2runs");
    vi.restoreAllMocks();
  });

  it("keeps container and syncSession alive across parent cleanup while bg exec holds a lease, then pushes and parks on last release", async () => {
    const { store, writtenKeys, storage } = createFakeStorage({
      initial: { "users/u-shared/workspace/a.txt": "v1" },
      includeEtagInList: true,
    });
    const { fs, kill, close, renew, sandbox } = createFakeSandbox({
      id: "sbx-bg-1",
      initial: { "/workspaces/default/a.txt": "v1" },
    });

    const provider: SandboxProvider = {
      enabled: true,
      kind: "opensandbox",
      warmTtlSeconds: 900,
      maxActive: 4,
      create: vi.fn(async () => sandbox),
      connect: vi.fn(async () => sandbox),
    };

    const parent = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-bg",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: "users/u-shared/workspace",
      storage,
      sandboxProvider: provider,
      registerRunId: "run-parent",
    });
    await parent.getSandbox();
    const releaseBgLease = parent.holdLease();

    // Parent run finishes while background exec still holds its lease.
    await parent.cleanup();
    expect(close).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(parent.getWarmSandbox()).toBe(sandbox);
    expect(await getActiveWarmLeaseCount("sbx-bg-1")).toBe(1);

    // Background exec writes a new file and finishes -> afterSandboxExec pushes it, then lease release parks container.
    fs.set("/workspaces/default/bg-out.txt", Buffer.from("bg-result", "utf8"));
    await parent.afterSandboxExec();
    expect(store.get("users/u-shared/workspace/bg-out.txt")?.toString()).toBe("bg-result");
    expect(writtenKeys.some((k) => k.endsWith(".manifest.json"))).toBe(false);

    await releaseBgLease();
    expect(kill).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledTimes(1);
    expect(renew).toHaveBeenCalledWith(1080);
    expect(await getActiveWarmLeaseCount("sbx-bg-1")).toBe(0);
    expect(await getWarmSandboxForConversation("conv-bg")).toMatchObject({ sandboxId: "sbx-bg-1" });
  });

  it("shares one container across concurrent runs without clobbering local files and refreshes external updates safely", async () => {
    const { store, storage } = createFakeStorage({
      initial: { "users/u-shared/workspace/local.txt": "orig-local" },
      includeEtagInList: true,
    });
    const { fs, sandbox } = createFakeSandbox({
      id: "sbx-2runs",
      initial: { "/workspaces/default/local.txt": "orig-local" },
    });
    const create = vi.fn(async () => sandbox);
    const provider: SandboxProvider = {
      enabled: true,
      kind: "opensandbox",
      warmTtlSeconds: 900,
      maxActive: 4,
      create,
      connect: vi.fn(async () => sandbox),
    };

    const run1 = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-2runs",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: "users/u-shared/workspace",
      storage,
      sandboxProvider: provider,
      registerRunId: "r-1",
    });
    const run2 = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-2runs",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: "users/u-shared/workspace",
      storage,
      sandboxProvider: provider,
      registerRunId: "r-2",
    });
    const [s1, s2] = await Promise.all([run1.getSandbox(), run2.getSandbox()]);
    expect(s1).toBe(s2);
    expect(create).toHaveBeenCalledTimes(1);

    // Local dirty edit must NOT be overwritten when refreshFromRemote pulls a new external file.
    fs.set("/workspaces/default/local.txt", Buffer.from("dirty-local", "utf8"));
    store.set("users/u-shared/workspace/local.txt", Buffer.from("remote-overwrite", "utf8"));
    store.set("users/u-shared/workspace/external.txt", Buffer.from("from-other-replica", "utf8"));
    await invalidateWorkspaceArchive("users/u-shared/workspace");

    await run2.refreshFromRemote();
    expect(fs.get("/workspaces/default/local.txt")?.toString()).toBe("dirty-local");
    expect(fs.get("/workspaces/default/external.txt")?.toString()).toBe("from-other-replica");

    await run1.cleanup();
    await run2.cleanup();
  });

  it("defers .tar.gz packing out of pushAll() and packs dirty workspaces once during idle sweep", async () => {
    const prefix = "users/u-idle/workspace";
    const uploadedTarballs: string[] = [];
    const uploadedManifests: string[] = [];
    const { storage, store } = createFakeStorage({
      initial: { [`${prefix}/doc.txt`]: "hello" },
      presign: true,
      includeEtagInList: true,
      fixedEtag: () => "etag-doc",
      onWrite: (key) => {
        if (key.endsWith(".manifest.json")) uploadedManifests.push(key);
      },
      presignGetUrl: (k) => `https://r2.invalid/${k}`,
      presignPutUrl: (k) => {
        uploadedTarballs.push(k);
        return `https://r2.invalid/${k}`;
      },
    });
    const { sandbox } = createFakeSandbox({
      id: "sbx-idle-pack",
      initial: { "/workspaces/default/doc.txt": "hello" },
      extraExec(cmd, fs) {
        if (!cmd.includes("create-dirs")) return;
        // This download must copy the actual remote bytes for idle verification.
        fs.set("/workspaces/default/doc.txt", Buffer.from(store.get(`${prefix}/doc.txt`)!));
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    });
    const plans = [makeTestMountPlan({ id: "ws-idle", storagePrefix: prefix, ownerUserId: "u-idle" })];

    // Seed stale pointer at gen 0, bump gen to 1.
    installArchiveLuaSupport({ spy: true });
    await setWorkspaceArchivePointer(
      prefix,
      { gen: 0, archiveKey: archiveKeyForGen(prefix, 0), manifestKey: manifestKeyForGen(prefix, 0) },
      0,
    );
    await invalidateWorkspaceArchive(prefix);

    // Direct pushAll() must NOT upload a tarball.
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.attachWarm();
    await session.pushAll();
    expect(uploadedTarballs).toHaveLength(0);

    // Idle sweep triggers beforeIdleKillHook -> packs dirty workspace once before kill.
    const order: string[] = [];
    setBeforeIdleKillHook(async () => {
      const packed = await packDirtyWorkspacesOnIdle(sandbox, storage, plans);
      expect(packed).toBe(1);
      order.push("packed");
    });
    const oldRec = {
      sandboxId: "sbx-idle-pack",
      conversationId: "conv-idle-pack",
      userId: "u-idle",
      mountedWorkspaceIds: ["ws-idle"],
      createdAt: Date.now() - 1_200_000,
      lastUsedAt: Date.now() - 1_200_000,
    };
    await registerWarmSandbox(oldRec, "old-holder", 60);
    await releaseWarmSandboxLock(oldRec.sandboxId, "old-holder");

    const swept = await sweepIdleWarmSandboxes({
      warmTtlSeconds: 60,
      skipThrottle: true,
      killById: async () => {
        order.push("killed");
      },
    });
    expect(swept).toBe(1);
    expect(order).toEqual(["packed", "killed"]);
    expect(uploadedTarballs).toHaveLength(1);
    expect(uploadedManifests).toHaveLength(1);
  });

  it("handles mountedIds mismatch ephemerally, guards invalidateSandbox under sibling lease, and hydrates manifest ETags on attachWarm", async () => {
    const prefix = "users/u-shared/workspace";
    const archKey = archiveKeyForGen(prefix, 0);
    const manKey = manifestKeyForGen(prefix, 0);
    const { store, read: readSpy, storage } = createFakeStorage({
      initial: {
        [`${prefix}/unchanged.txt`]: "same",
        [`${prefix}/changed.txt`]: "v2",
        [manKey]: JSON.stringify({
          gen: 0,
          files: {
            "unchanged.txt": { hash: sha("same"), size: 4, etag: `etag-${sha("same").slice(0, 8)}` },
            "changed.txt": { hash: sha("v1"), size: 2, etag: `etag-${sha("v1").slice(0, 8)}` },
          },
        }),
      },
      includeEtagInList: true,
    });
    const makeSbx = (id: string) =>
      createFakeSandbox({
        id,
        initial: {
          "/workspaces/default/unchanged.txt": "same",
          "/workspaces/default/changed.txt": "v1",
        },
      }).sandbox;

    const client = getRedisClient();
    installArchiveLuaSupport({ spy: true });
    await client.del(`ovo:sandbox:gen:sbx-etag:${sha(prefix).slice(0, 16)}`);
    await setWorkspaceArchivePointer(prefix, { gen: 0, archiveKey: archKey, manifestKey: manKey }, 0);
    await invalidateWorkspaceArchive(prefix);

    // 1. Cold attachWarm() skips unchanged.txt by hydrating ETag from manifest and downloads only changed.txt.
    const session = new SandboxSyncSession(
      makeSbx("sbx-etag"),
      storage,
      [makeTestMountPlan({ id: "ws-shared-1", storagePrefix: prefix, ownerUserId: "u-shared" })],
    );
    const attached = await session.attachWarm();
    expect(attached.pulledFiles).toBe(1);
    expect(readSpy).toHaveBeenCalledWith(`${prefix}/changed.txt`);
    expect(readSpy).not.toHaveBeenCalledWith(`${prefix}/unchanged.txt`);

    // 2. mountedIds mismatch while shared sandbox is leased runs second caller ephemerally;
    //    invalidateSandbox on one holder refuses to wipe sibling syncSession.
    const sbxMain = makeSbx("sbx-mm-main");
    const sbxEph = makeSbx("sbx-mm-eph");
    let createSeq = 0;
    const provider: SandboxProvider = {
      enabled: true,
      kind: "opensandbox",
      warmTtlSeconds: 900,
      maxActive: 4,
      create: vi.fn(async () => (++createSeq === 1 ? sbxMain : sbxEph)),
      connect: vi.fn(async () => sbxMain),
    };
    const r1 = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-mm-test",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: prefix,
      storage,
      sandboxProvider: provider,
      registerRunId: "r-mm-1",
    });
    const r2 = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-mm-test",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: prefix,
      storage,
      sandboxProvider: provider,
      registerRunId: "r-mm-2",
    });
    expect((await r1.getSandbox()).id).toBe("sbx-mm-main");
    // invalidateSandbox refused while r2 shares the lease -> r1 stays healthy.
    await r1.invalidateSandbox();
    expect(r1.getWarmSandbox()).toBe(sbxMain);

    // Add a newly shared workspace -> r2 gets ephemeral fallback sandbox instead of stale mount set.
    mockWorkspaces.rows = [
      ...mockWorkspaces.rows,
      {
        id: "ws-shared-2",
        name: "Extra",
        storagePrefix: "workspaces/ws-shared-2",
        ownerUserId: "u-other",
        role: "editor",
        writable: true,
        isDefault: false,
      },
    ];
    expect((await r2.getSandbox()).id).toBe("sbx-mm-eph");
    await r2.cleanup();
    expect(sbxEph.kill).toHaveBeenCalledTimes(1);
    expect(sbxMain.kill).not.toHaveBeenCalled();
    await r1.cleanup();
  });
});
