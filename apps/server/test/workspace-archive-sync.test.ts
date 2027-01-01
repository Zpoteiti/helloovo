import { spawnSync } from "node:child_process";
import { beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { config } from "../src/config.js";
import { getRedisClient } from "../src/infra/redis.js";
import {
  SANDBOX_FALLBACK_MAX_FILE_BYTES,
  SANDBOX_MAX_FILE_BYTES,
  SANDBOX_MAX_FILES_PER_WORKSPACE,
  SandboxSyncSession,
  parseBatchedScanOutput,
  resolveSandboxMountPlans,
  type SyncStorage,
} from "../src/agent/sandbox-sync.js";
import {
  archiveKeyForGen,
  getWorkspaceArchiveGen,
  getWorkspaceArchivePointer,
  invalidateWorkspaceArchive,
  manifestKeyForGen,
  setWorkspaceArchivePointer,
} from "../src/agent/workspace-archive-cache.js";
import {
  acquireWarmSandboxLock,
  registerWarmSandbox,
  releaseWarmSandboxLockByRunId,
} from "../src/agent/sandbox-registry.js";
import { createFakeStorage, sha256Hex as sha } from "./helpers/memory-storage.js";
import {
  createFakeSandbox,
  installArchiveLuaSupport,
  makeTestMountPlan,
} from "./helpers/fake-sandbox.js";

// Pushes now fail closed if ownership lookup fails. Use only synthetic owned
// roots so this storage suite never needs an actual PostgreSQL connection.
vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  return { db: createSimpleSelectDb(() => ["shared-head", "shared-3way"].map((id) => ({
    storagePrefix: "workspaces/" + id,
  }))) };
});

function makeDirectStorage(initial: Record<string, string>) {
  return createFakeStorage({ initial, presign: true, trackEtags: true });
}

function makeDirectSandbox(opts: {
  curlPresent?: boolean;
  curlExitCode?: number;
  archiveFiles?: Record<string, string>;
} = {}) {
  return createFakeSandbox({
    id: "sbx-direct-1",
    mountRoot: "/workspace",
    skipNoiseDirs: true,
    ...opts,
  });
}

describe("per-workspace archive sync & presigned R2 transfer", () => {
  beforeEach(() => {
    installArchiveLuaSupport({ monotonicCas: false });
  });

  it("uses updated limits and parses batched sha256sum+stat output", () => {
    expect(SANDBOX_MAX_FILES_PER_WORKSPACE).toBe(10_000);
    expect(SANDBOX_MAX_FILE_BYTES).toBe(100 * 1024 * 1024);
    expect(SANDBOX_FALLBACK_MAX_FILE_BYTES).toBe(25 * 1024 * 1024);
    const h = sha("hello");
    const parsed = parseBatchedScanOutput(
      [`${h}  ./src/a.ts`, "__OVO_SIZES__", "5", "./src/a.ts", ""].join("\0"),
    );
    expect(parsed).toEqual([{ hash: h, size: 5, relPath: "src/a.ts" }]);
  });

  it("fetches a manifest and a tarball for 5,000 clean 10 KiB files and writes nothing back", async () => {
    const prefix = "workspaces/bulk-5k";
    const fileCount = 5_000;
    const fileSize = 10 * 1024;
    const files: Record<string, { hash: string; size: number; etag: string }> = {};
    const hashLines: string[] = [];
    const sizeLines: string[] = [];

    for (let i = 0; i < fileCount; i += 1) {
      const rel = `file-${String(i).padStart(4, "0")}.bin`;
      const hash = sha(`synthetic-${i}`);
      files[rel] = { hash, size: fileSize, etag: `etag-${i}` };
      hashLines.push(`${hash}  ./${rel}`);
      sizeLines.push(String(fileSize), `./${rel}`);
    }
    const scanOutput = [...hashLines, "__OVO_SIZES__", ...sizeLines, ""].join("\0");

    await invalidateWorkspaceArchive(prefix);
    const gen = await getWorkspaceArchiveGen(prefix);
    const archKey = archiveKeyForGen(prefix, gen);
    const manKey = manifestKeyForGen(prefix, gen);
    const {
      storage, listCalls, writtenKeys, deletedKeys,
      read, write, del, head, presignGet, presignPut,
    } = makeDirectStorage({ [manKey]: JSON.stringify({ gen, files }) });
    await setWorkspaceArchivePointer(prefix, { gen, archiveKey: archKey, manifestKey: manKey }, gen);
    expect(await getWorkspaceArchivePointer(prefix)).toMatchObject({
      gen,
      archiveKey: archKey,
      manifestKey: manKey,
    });

    const { sandbox, commands, setScanOverride } = createFakeSandbox({ id: "sbx-bulk" });
    let scanCalls = 0;
    setScanOverride((cmd) => {
      if (!cmd.includes("__OVO_SIZES__")) return null;
      scanCalls += 1;
      return scanOutput;
    });

    const session = new SandboxSyncSession(sandbox, storage, [
      makeTestMountPlan({ storagePrefix: prefix }),
    ]);

    const pulled = await session.pullAll();
    expect(pulled.pulledFiles).toBe(fileCount);
    expect(pulled.pulledBytes).toBe(fileCount * fileSize);
    expect(pulled.skippedFiles).toBe(0);
    expect(pulled.warnings).toEqual([]);
    expect(presignGet).toHaveBeenCalledTimes(1);
    expect(presignGet).toHaveBeenCalledWith(archKey, 300);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(manKey);
    expect(listCalls).toHaveLength(0);
    expect(head).not.toHaveBeenCalled();
    expect(commands.filter((c) => c.includes("curl -f"))).toHaveLength(1);
    expect(scanCalls).toBe(0);

    const pushed = await session.pushAll();
    expect(scanCalls).toBe(1);
    expect(pushed.pushedFiles).toBe(0);
    expect(pushed.deletedFiles).toBe(0);
    expect(pushed.skippedFiles).toBe(0);
    expect(pushed.warnings).toEqual([]);
    expect(presignPut).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(writtenKeys).toEqual([]);
    expect(del).not.toHaveBeenCalled();
    expect(deletedKeys).toEqual([]);
    expect(listCalls).toHaveLength(0);
    expect(head).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([500, 2048])("accounts for prior mounts before unpacking another user's shared archive on a %i MiB disk", async (mib) => {
    const total = mib * 1024 * 1024;
    const count = Math.ceil(total / SANDBOX_MAX_FILE_BYTES);
    const previous = config.workspaceQuotaBytes;
    onTestFinished(() => { config.workspaceQuotaBytes = previous; });
    config.workspaceQuotaBytes = total;
    const first = "workspaces/full", shared = "workspaces/extra";
    const { storage, store, presignGet, listCalls } = makeDirectStorage({ [`${shared}/extra.txt`]: "extra" });
    for (const prefix of [first, shared]) {
      const archiveKey = archiveKeyForGen(prefix, 0);
      const manifestKey = manifestKeyForGen(prefix, 0);
      const files = prefix === first
        ? Object.fromEntries(Array.from({ length: count }, (_, i) => [
            `file-${i}`, { hash: sha(String(i)), size: Math.min(SANDBOX_MAX_FILE_BYTES, total - i * SANDBOX_MAX_FILE_BYTES) },
          ]))
        : { "extra.txt": { hash: sha("extra"), size: 5 } };
      store.set(manifestKey, Buffer.from(JSON.stringify({ gen: 0, files })));
      expect(await setWorkspaceArchivePointer(prefix, { gen: 0, archiveKey, manifestKey }, 0)).toBe(true);
    }
    const { sandbox } = createFakeSandbox({ id: "two-mounts" });
    const session = new SandboxSyncSession(sandbox, storage, [
      makeTestMountPlan({ storagePrefix: first }),
      makeTestMountPlan({ storagePrefix: shared, name: "Extra", isDefault: false, ownerUserId: "peer" }),
    ]);
    expect(await session.pullAll()).toMatchObject({
      pulledFiles: count, pulledBytes: total, skippedFiles: 1,
    });
    expect(listCalls).toEqual([shared]);
    expect(presignGet.mock.calls.map(([key]) => key)).toEqual([archiveKeyForGen(first, 0)]);
  });

  it("refuses to publish a cold archive if downloaded sizes differ from LIST", async () => {
    const prefix = "workspaces/size-changed";
    const { storage, presignPut } = makeDirectStorage({ [`${prefix}/one`]: "short" });
    const { sandbox } = createFakeSandbox({ id: "size-changed" });
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: prefix })]);
    await session.pullAll();
    expect(presignPut).not.toHaveBeenCalled();
    expect(await getWorkspaceArchivePointer(prefix)).toBeNull();
    expect(await getRedisClient().get(`ovo:sandbox:gen:${sandbox.id}:${sha(prefix).slice(0, 16)}`)).toBeNull();
  });

  it("pulls archive cache hit with a single presignGet via -K (0600, no URL on curl argv)", async () => {
    const prefix = "workspaces/shared-1";
    const gen = 3;
    const archKey = archiveKeyForGen(prefix, gen);
    const manKey = manifestKeyForGen(prefix, gen);
    const { storage, presignGet, read } = makeDirectStorage({
      [manKey]: JSON.stringify({
        gen,
        files: { "a.txt": { hash: sha("alpha"), size: 5 } },
      }),
    });
    const client = getRedisClient();
    await client.set(`ovo:ws:gen:${archKey.split("/")[1]}`, String(gen));
    await setWorkspaceArchivePointer(
      prefix,
      { gen, archiveKey: archKey, manifestKey: manKey },
      gen,
    );
    const { sandbox, commands, fs } = makeDirectSandbox({
      archiveFiles: { "a.txt": "alpha" },
    });
    const session = new SandboxSyncSession(
      sandbox,
      storage,
      resolveSandboxMountPlans([
        {
          id: "shared-1",
          name: "Shared",
          storagePrefix: prefix,
          ownerUserId: "u-owner",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );

    const summary = await session.pullAll();
    expect(summary.pulledFiles).toBe(1);
    expect(fs.get("/workspaces/shared-f3a3cc0537c4/a.txt")?.toString()).toBe("alpha");
    expect(presignGet).toHaveBeenCalledTimes(1);
    expect(presignGet).toHaveBeenCalledWith(archKey, 300);
    expect(read).toHaveBeenCalledWith(manKey);
    const curlCmd = commands.find((c) => c.includes("curl -f"))!;
    expect(curlCmd).toContain('chmod 600 "$cfg"');
    expect(curlCmd).not.toContain("$$cfg");
    expect(curlCmd).not.toContain("\\$cfg");
    expect(curlCmd).toContain("trap 'rm -f");
    expect(curlCmd).toContain("--connect-timeout 8");
    expect(curlCmd).toContain("--speed-limit 10240 --speed-time 15");
    expect(curlCmd).toContain('-K "$cfg"');
    const syntax = spawnSync("sh", ["-n", "-c", curlCmd], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
    expect(syntax.status).toBe(0);
    // URL appears inside single-quoted heredoc config, never on the curl invocation line.
    const curlInvocationLine = curlCmd.split("\n").find((l) => l.startsWith("curl "))!;
    expect(curlInvocationLine).not.toContain("sig=secret-get");
  });

  it("discards stale archive repack and deletes both gen-versioned tarball and manifest", async () => {
    const prefix = "users/u1/workspace";
    const { storage, presignPut, store, del } = makeDirectStorage({
      [`${prefix}/file.txt`]: "downloaded", // same bytes as the fake curl transfer
    });
    const { sandbox } = makeDirectSandbox();
    const session = new SandboxSyncSession(
      sandbox,
      storage,
      resolveSandboxMountPlans([
        {
          id: "ws-1",
          name: "Default",
          storagePrefix: prefix,
          ownerUserId: "u1",
          role: "admin",
          writable: true,
          isDefault: true,
        },
      ]),
    );

    // Advance gen while sandbox is packing the tarball.
    const origExec = sandbox.exec.bind(sandbox);
    sandbox.exec = async (cmd, opts) => {
      if (cmd.includes("tar -czf")) {
        await invalidateWorkspaceArchive(prefix);
      }
      return origExec(cmd, opts);
    };

    await session.pullAll();
    expect(presignPut).toHaveBeenCalledTimes(1);
    expect(await getWorkspaceArchivePointer(prefix)).toBeNull();
    expect(await getWorkspaceArchiveGen(prefix)).toBe(1);
    expect(store.has(archiveKeyForGen(prefix, 0))).toBe(false);
    expect(store.has(manifestKeyForGen(prefix, 0))).toBe(false);
    expect(del).toHaveBeenCalledWith(archiveKeyForGen(prefix, 0));
    expect(del).toHaveBeenCalledWith(manifestKeyForGen(prefix, 0));
  });

  it("does not overwrite remote file when head() throws transient error, and tracks etag for >25 MB files", async () => {
    const prefix = "workspaces/shared-head";
    const bigSize = 30 * 1024 * 1024;
    const keyBig = `${prefix}/big.bin`;
    const keyErr = `${prefix}/err.txt`;
    let headThrow = false;
    const { store, presignPut, storage: baseStorage } = createFakeStorage({
      initial: { [keyErr]: "v1-err" },
      presign: true,
      presignGetUrl: (key) => `https://r2.example/${key}?sig=get`,
      presignPutUrl: (key) => `https://r2.example/${key}?sig=put`,
      onHead: (key) => {
        if (headThrow && key === keyErr) throw new Error("S3 503 SlowDown");
        if (key === keyBig) return { size: bigSize, etag: "etag-big-v1" };
        return undefined;
      },
    });
    const storage: SyncStorage = {
      ...baseStorage,
      async list() {
        return [
          { key: keyBig, size: bigSize },
          { key: keyErr, size: 6 },
        ];
      },
    };

    const { sandbox, fs } = makeDirectSandbox({ curlPresent: true });
    const session = new SandboxSyncSession(
      sandbox,
      storage,
      [makeTestMountPlan({ id: "shared-head", name: "Shared", storagePrefix: prefix, ownerUserId: "u-owner", role: "editor", isDefault: false })],
    );
    await session.pullAll();

    // Update big.bin locally (etag matches etag-big-v1 -> must NOT false-conflict!)
    // and modify err.txt while head() throws transient 503 (must fail closed, NOT upload).
    const newBig = Buffer.alloc(16, 7);
    fs.set("/workspaces/shared-2cd0ccbb21d8/big.bin", newBig);
    fs.set("/workspaces/shared-2cd0ccbb21d8/err.txt", Buffer.from("v2-err", "utf8"));
    headThrow = true;

    const pushed = await session.pushAll();
    expect(pushed.pushedFiles).toBe(1);
    expect(presignPut).toHaveBeenCalledWith(keyBig, 300);
    expect(presignPut).not.toHaveBeenCalledWith(keyErr, 300);
    expect(pushed.warnings.some((w) => w.includes("S3 503 SlowDown"))).toBe(true);
    expect(store.get(keyErr)?.toString()).toBe("v1-err");
  });

  it("falls back seamlessly to server-relayed mode when curl is missing or hits a network timeout", async () => {
    const prefix = "workspaces/team-fb";
    const { storage, presignGet } = makeDirectStorage({
      [`${prefix}/doc.txt`]: "fallback-body",
    });
    const noCurl = makeDirectSandbox({ curlPresent: false });
    const s1 = new SandboxSyncSession(
      noCurl.sandbox,
      storage,
      resolveSandboxMountPlans([
        {
          id: "team-fb",
          name: "Team FB",
          storagePrefix: prefix,
          ownerUserId: "u-owner",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    const r1 = await s1.pullAll();
    expect(r1.pulledFiles).toBe(1);
    expect(noCurl.fs.get("/workspaces/team-fb-dda80fae4e63/doc.txt")?.toString()).toBe("fallback-body");
    expect(presignGet).not.toHaveBeenCalled();
    expect(r1.warnings.some((w) => w.includes("server-relayed"))).toBe(true);

    // Single exhausted curl exit 28 op falls back for this op while keeping direct enabled;
    // 3 consecutive exhausted ops disable direct transfer with a single warning.
    const timeoutSbx = makeDirectSandbox({ curlPresent: true, curlExitCode: 28 });
    const s2 = new SandboxSyncSession(
      timeoutSbx.sandbox,
      storage,
      resolveSandboxMountPlans([
        {
          id: "team-fb",
          name: "Team FB",
          storagePrefix: prefix,
          ownerUserId: "u-owner",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    const r2 = await s2.pullAll();
    expect(r2.pulledFiles).toBe(1);
    expect(timeoutSbx.fs.get("/workspaces/team-fb-dda80fae4e63/doc.txt")?.toString()).toBe("fallback-body");
    expect(s2.isDirectTransferEnabled).toBe(true);
    expect(r2.warnings.filter((w) => w.includes("server-relayed"))).toHaveLength(0);

    const r3 = await s2.pullAll();
    expect(s2.isDirectTransferEnabled).toBe(true);
    expect(r3.warnings.filter((w) => w.includes("server-relayed"))).toHaveLength(0);

    const r4 = await s2.pullAll();
    expect(s2.isDirectTransferEnabled).toBe(false);
    expect(r4.warnings.filter((w) => w.includes("server-relayed"))).toHaveLength(1);

    // 30 MB file is skipped in fallback mode (25 MB cap) without calling read().
    const bigKey = `${prefix}/huge.bin`;
    const bigRead = vi.fn(async () => Buffer.alloc(0));
    const bigStorage: SyncStorage = {
      ...storage,
      read: bigRead,
      async list() {
        return [{ key: bigKey, size: 30 * 1024 * 1024 }];
      },
    };
    const bigFb = new SandboxSyncSession(
      makeDirectSandbox({ curlPresent: false }).sandbox,
      bigStorage,
      resolveSandboxMountPlans([
        {
          id: "team-fb",
          name: "Team FB",
          storagePrefix: prefix,
          ownerUserId: "u-owner",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    const bigRes = await bigFb.pullAll();
    expect(bigRes.skippedFiles).toBe(1);
    expect(bigRead).not.toHaveBeenCalled();
  });

  it("handles 3-way concurrent edits/deletes without clobbering B/C changes", async () => {
    const prefix = "workspaces/shared-3way";
    const { storage, store } = makeDirectStorage({
      [`${prefix}/a.txt`]: "v1-a",
      [`${prefix}/b.txt`]: "v1-b",
      [`${prefix}/c.txt`]: "v1-c",
      [`${prefix}/del.txt`]: "v1-del",
    });
    const { sandbox, fs } = makeDirectSandbox({ curlPresent: false });
    const session = new SandboxSyncSession(
      sandbox,
      storage,
      resolveSandboxMountPlans([
        {
          id: "shared-3way",
          name: "Shared",
          storagePrefix: prefix,
          ownerUserId: "u-owner",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    await session.pullAll();

    // A edits a.txt & deletes del.txt; B edits b.txt & del.txt remotely; C edits c.txt via Web UI.
    await storage.write(`${prefix}/b.txt`, "v2-b-from-B");
    await storage.write(`${prefix}/c.txt`, "v2-c-from-Web");
    await storage.write(`${prefix}/del.txt`, "v2-del-from-B");
    await invalidateWorkspaceArchive(prefix);

    fs.set("/workspaces/shared-a0ecb05d3918/a.txt", Buffer.from("v2-a-from-A", "utf8"));
    fs.delete("/workspaces/shared-a0ecb05d3918/del.txt");

    const pushed = await session.pushAll();
    expect(pushed.pushedFiles).toBe(1);
    expect(pushed.deletedFiles).toBe(0);
    expect(store.get(`${prefix}/a.txt`)?.toString()).toBe("v2-a-from-A");
    expect(store.get(`${prefix}/b.txt`)?.toString()).toBe("v2-b-from-B");
    expect(store.get(`${prefix}/c.txt`)?.toString()).toBe("v2-c-from-Web");
    expect(store.get(`${prefix}/del.txt`)?.toString()).toBe("v2-del-from-B");
  });

  it("releases only the matching runId warm-sandbox busy lock", async () => {
    await registerWarmSandbox(
      {
        sandboxId: "sbx-dead",
        conversationId: "conv-dead",
        userId: "u1",
        mountedWorkspaceIds: ["ws-1"],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      },
      "run-dead",
      900,
    );
    await registerWarmSandbox(
      {
        sandboxId: "sbx-live",
        conversationId: "conv-live",
        userId: "u1",
        mountedWorkspaceIds: ["ws-1"],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      },
      "run-live",
      900,
    );

    // Dead run's lease is released while live run's lease remains intact and blocks teardown guard.
    const released = await releaseWarmSandboxLockByRunId("run-dead");
    expect(released).toBe(1);
    const { acquireWarmSandboxTeardownGuard } = await import("../src/agent/sandbox-registry.js");
    expect(await acquireWarmSandboxTeardownGuard("sbx-dead", "guard-dead")).toBe(true);
    expect(await acquireWarmSandboxTeardownGuard("sbx-live", "guard-live")).toBe(false);
  });
});
