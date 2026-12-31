import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRedisClient } from "../src/infra/redis.js";
import {
  SandboxSyncSession,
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
import { createFakeStorage, sha256Hex as sha } from "./helpers/memory-storage.js";
import {
  createFakeSandbox,
  installArchiveLuaSupport,
  makeTestMountPlan,
} from "./helpers/fake-sandbox.js";

function installCasArchiveLuaSupport(): void {
  installArchiveLuaSupport();
}

function makePlan(storagePrefix: string) {
  return makeTestMountPlan({ id: "ws-delta", storagePrefix });
}

type TestObject = { body: Buffer; etag: string };

function makeDeltaEnv(prefix: string, initial: Record<string, TestObject>) {
  const { store, etags, listCalls, del, write, presignGet, presignPut, storage } =
    createFakeStorage({
      initial: Object.fromEntries(Object.entries(initial).map(([k, v]) => [k, v.body])),
      presign: true,
      trackEtags: true,
      includeEtagInList: true,
      fixedEtag: (_k, buf) => `etag-${sha(buf).slice(0, 12)}`,
      presignGetUrl: (key) =>
        `https://r2.example.invalid/${encodeURIComponent(key)}?X-Amz-Signature=secret-get-sig`,
      presignPutUrl: (key) =>
        `https://r2.example.invalid/${encodeURIComponent(key)}?X-Amz-Signature=secret-put-sig`,
    });
  for (const [k, v] of Object.entries(initial)) etags.set(k, v.etag);
  const { commands: execCalls, sandbox } = createFakeSandbox({
    id: "sbx-delta-1",
    provider: "opensandbox",
    scanMode: "none",
    extraExec(cmd) {
      if (cmd.includes("sha256sum -z -- ")) {
        const prefixWithSlash = `${prefix}/`;
        const quoted = cmd.split("sha256sum -z -- ")[1] ?? "";
        const matches = [...quoted.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
          m[1]!.replace(/'\\''/g, "'"),
        );
        const stdout = matches
          .map((relPath) => {
            const buf = store.get(`${prefixWithSlash}${relPath}`);
            return buf ? `${sha(buf)}  ${relPath}\0` : "";
          })
          .join("");
        return { exitCode: 0, stdout, stderr: "" };
      }
      if (cmd.includes("__OVO_SIZES__")) {
        const prefixWithSlash = `${prefix}/`;
        const entries = [...store.entries()].filter(([k]) => k.startsWith(prefixWithSlash));
        const hashes = entries
          .map(([k, v]) => `${sha(v)}  ./${k.slice(prefixWithSlash.length)}\0`)
          .join("");
        const sizes = entries
          .map(([k, v]) => `${v.byteLength}\0./${k.slice(prefixWithSlash.length)}\0`)
          .join("");
        return { exitCode: 0, stdout: `${hashes}\0__OVO_SIZES__\0${sizes}`, stderr: "" };
      }
      return undefined;
    },
  });
  sandbox.writeFile = vi.fn(async () => undefined);
  sandbox.readFile = vi.fn(async () => Buffer.alloc(0));

  return { store, etags, listCalls, del, write, presignGet, presignPut, storage: storage as SyncStorage, execCalls, sandbox };
}

async function seedBaselineArchive(
  prefix: string,
  env: ReturnType<typeof makeDeltaEnv>,
  gen: number,
  files: Record<string, { content: string; etag: string }>,
) {
  const archKey = archiveKeyForGen(prefix, gen);
  const manKey = manifestKeyForGen(prefix, gen);
  const manifestFiles: Record<string, { hash: string; size: number; etag: string }> = {};
  for (const [relPath, info] of Object.entries(files)) {
    const buf = Buffer.from(info.content, "utf8");
    manifestFiles[relPath] = { hash: sha(buf), size: buf.byteLength, etag: info.etag };
  }
  env.store.set(archKey, Buffer.from("fake-tarball"));
  env.etags.set(archKey, "etag-arch");
  env.store.set(manKey, Buffer.from(JSON.stringify({ gen, files: manifestFiles }), "utf8"));
  env.etags.set(manKey, "etag-man");
  await setWorkspaceArchivePointer(prefix, { gen, archiveKey: archKey, manifestKey: manKey }, gen);
  return { archKey, manKey };
}

describe("workspace base tarball + ETag delta patch", () => {
  beforeEach(() => {
    installCasArchiveLuaSupport();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    const client = getRedisClient();
    const prefixes = [
      "users/u-many-small/workspace",
      "users/u-follower/workspace",
      "users/u-timeout/workspace",
      "users/u-version/workspace",
      "users/u-inv/workspace",
      "users/u-clean/workspace",
      "users/u-dirty/workspace",
      "users/u-missing/workspace",
      "users/u-future-gen/workspace",
      "users/u-list-err/workspace",
      "users/u-compact/workspace",
    ];
    for (const p of prefixes) {
      const id = sha(p).slice(0, 24);
      await client.del(`ovo:ws:gen:${id}`, `ovo:ws:archive:${id}`);
    }
  });

  it("invalidateWorkspaceArchive bumps gen while preserving the baseline archive pointer", async () => {
    const prefix = "users/u-inv/workspace";
    const pointer = {
      gen: 0,
      archiveKey: archiveKeyForGen(prefix, 0),
      manifestKey: manifestKeyForGen(prefix, 0),
    };
    expect(await setWorkspaceArchivePointer(prefix, pointer, 0)).toBe(true);

    expect(await invalidateWorkspaceArchive(prefix)).toBe(1);
    expect(await getWorkspaceArchiveGen(prefix)).toBe(1);
    expect(await getWorkspaceArchivePointer(prefix)).toEqual(pointer);

    expect(await invalidateWorkspaceArchive(prefix)).toBe(2);
    expect(await getWorkspaceArchiveGen(prefix)).toBe(2);
    expect(await getWorkspaceArchivePointer(prefix)).toEqual(pointer);
  });

  it("never treats a failed generation lookup as a clean generation-zero cache hit", async () => {
    const prefix = "users/u-version/workspace";
    const env = makeDeltaEnv(prefix, {});
    await seedBaselineArchive(prefix, env, 0, { "a.txt": { content: "stale", etag: "old" } });
    const client = getRedisClient();
    const get = client.get.bind(client);
    vi.spyOn(client, "get").mockImplementation(async (key) => {
      if (key.startsWith("ovo:ws:gen:")) throw new Error("generation unavailable");
      return get(key);
    });
    const session = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    await expect(session.pullAll()).rejects.toThrow("generation unavailable");
    expect(env.presignGet).not.toHaveBeenCalled();
    expect(session.hasPulled).toBe(false);
  });

  it("checks for changes made while another sandbox builds the first archive", async () => {
    const prefix = "users/u-follower/workspace";
    const key = `ovo:ws:cold:${sha(prefix).slice(0, 24)}`;
    const env = makeDeltaEnv(prefix, {
      [`${prefix}/a.txt`]: { body: Buffer.from("new"), etag: "new" },
    });
    const client = getRedisClient();
    await client.set(key, "peer");
    vi.useFakeTimers();
    try {
      const pull = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]).pullAll();
      await vi.advanceTimersByTimeAsync(1);
      expect(env.listCalls).toEqual([]);
      const { archKey } = await seedBaselineArchive(prefix, env, 0, {
        "a.txt": { content: "old", etag: "old" },
      });
      await invalidateWorkspaceArchive(prefix);
      await vi.advanceTimersByTimeAsync(100);
      expect(await pull).toMatchObject({ pulledFiles: 1 });
      expect(env.listCalls).toEqual([prefix]);
      expect(env.presignGet.mock.calls.map(([name]) => name)).toEqual([archKey, `${prefix}/a.txt`]);
      expect(await client.get(key)).toBe("peer");
    } finally {
      vi.useRealTimers();
      await client.del(key);
    }
  });

  it("falls back to individual reads after a bounded wait for a stalled cold pull", async () => {
    const prefix = "users/u-timeout/workspace";
    const key = `ovo:ws:cold:${sha(prefix).slice(0, 24)}`;
    const env = makeDeltaEnv(prefix, {
      [`${prefix}/a.txt`]: { body: Buffer.from("current"), etag: "v1" },
    });
    const client = getRedisClient();
    await client.set(key, "stalled");
    vi.useFakeTimers();
    try {
      const pull = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]).pullAll();
      await vi.advanceTimersByTimeAsync(29_999);
      expect(env.listCalls).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(await pull).toMatchObject({ pulledFiles: 1 });
      expect(env.listCalls).toEqual([prefix]);
      expect(await client.get(key)).toBe("stalled");
    } finally {
      vi.useRealTimers();
      await client.del(key);
    }
  });

  it("uses clean fast path when pointer.gen === currentGen without listing or repacking", async () => {
    const prefix = "users/u-clean/workspace";
    const env = makeDeltaEnv(prefix, {
      [`${prefix}/a.txt`]: { body: Buffer.from("hello"), etag: "etag-a" },
    });
    const { archKey } = await seedBaselineArchive(prefix, env, 0, {
      "a.txt": { content: "hello", etag: "etag-a" },
    });

    const session = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    const summary = await session.pullAll();

    expect(summary.pulledFiles).toBe(1);
    expect(env.listCalls).toHaveLength(0);
    expect(env.presignGet).toHaveBeenCalledTimes(1);
    expect(env.presignGet).toHaveBeenCalledWith(archKey, expect.any(Number));
    expect(env.presignPut).not.toHaveBeenCalled();
    expect(env.execCalls.some((c) => c.startsWith("rm -f "))).toBe(false);
  });

  it("patches a 5,000-file archive with one additional GET after one change and one deletion", async () => {
    const prefix = "users/u-many-small/workspace";
    const fileSize = 10 * 1024;
    const unchangedCount = 4_998;
    const modifiedRel = "files/modified.bin";
    const deletedRel = "files/deleted.bin";
    const modifiedHash = sha("modified-v2");
    const gen = 0;
    const archKey = archiveKeyForGen(prefix, gen);
    const manKey = manifestKeyForGen(prefix, gen);
    const manifestFiles: Record<string, { hash: string; size: number; etag: string }> = {};
    const liveObjects: Array<{ key: string; size: number; etag: string }> = [];

    for (let i = 0; i < unchangedCount; i += 1) {
      const rel = `files/unchanged-${String(i).padStart(4, "0")}.bin`;
      const etag = `etag-u-${i}`;
      manifestFiles[rel] = { hash: sha(rel), size: fileSize, etag };
      liveObjects.push({ key: `${prefix}/${rel}`, size: fileSize, etag: `"${etag}"` });
    }
    manifestFiles[modifiedRel] = { hash: sha("modified-v1"), size: fileSize, etag: "etag-mod-v1" };
    liveObjects.push({ key: `${prefix}/${modifiedRel}`, size: fileSize, etag: '"etag-mod-v2"' });
    manifestFiles[deletedRel] = { hash: sha("deleted-v1"), size: fileSize, etag: "etag-del-v1" };

    const fake = createFakeStorage({ presign: true });
    fake.store.set(archKey, Buffer.from("fake-tarball"));
    fake.store.set(manKey, Buffer.from(JSON.stringify({ gen, files: manifestFiles }), "utf8"));
    const list = vi.fn(
      async (_prefix: string, _opts?: { query?: string; limit?: number }) => liveObjects,
    );
    const storage: SyncStorage = { ...fake.storage, list };

    const { commands: execCalls, sandbox } = createFakeSandbox({
      id: "sbx-delta-many",
      provider: "opensandbox",
      scanMode: "none",
      extraExec(cmd) {
        if (cmd.includes("sha256sum -z -- ")) {
          return cmd.endsWith(`'${modifiedRel}'`)
            ? { exitCode: 0, stdout: `${modifiedHash}  ${modifiedRel}\0`, stderr: "" }
            : { exitCode: 1, stdout: "", stderr: `unexpected sha256sum command: ${cmd}` };
        }
        return undefined;
      },
    });

    expect(await setWorkspaceArchivePointer(prefix, { gen, archiveKey: archKey, manifestKey: manKey }, gen)).toBe(true);
    await invalidateWorkspaceArchive(prefix);

    const session = new SandboxSyncSession(sandbox, storage, [makePlan(prefix)]);
    const summary = await session.pullAll();
    expect(summary.pulledFiles).toBe(unchangedCount + 1);
    expect(summary.pulledBytes).toBe((unchangedCount + 1) * fileSize);
    expect(summary.warnings).toEqual([]);
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith(prefix, { limit: expect.any(Number) });
    expect(fake.read).toHaveBeenCalledTimes(1);
    expect(fake.read).toHaveBeenCalledWith(manKey);
    expect(fake.head).not.toHaveBeenCalled();
    expect(fake.presignGet.mock.calls.map(([key]) => key)).toEqual([
      archKey,
      `${prefix}/${modifiedRel}`,
    ]);
    expect(fake.presignPut).not.toHaveBeenCalled();
    expect(fake.write).not.toHaveBeenCalled();
    expect(fake.del).not.toHaveBeenCalled();
    expect(execCalls.filter((c) => c.startsWith("rm -f -- "))).toEqual([
      `rm -f -- '/workspaces/default/${deletedRel}'`,
    ]);
    expect(execCalls.filter((c) => c.includes("sha256sum -z -- "))).toEqual([
      `cd '/workspaces/default' && sha256sum -z -- '${modifiedRel}'`,
    ]);
    expect(execCalls.some((c) => c.includes("__OVO_SIZES__") || c.includes("tar -czf"))).toBe(false);
  });

  it("patches only modified same-size files, strips quoted ETags, deletes safely, skips unsafe paths, and avoids unnecessary repack", async () => {
    const prefix = "users/u-dirty/workspace";
    const baseFiles: Record<string, { content: string; etag: string }> = {};
    const liveObjects: Record<string, TestObject> = {};

    for (let i = 0; i < 18; i += 1) {
      const rel = `docs/doc-${String(i).padStart(2, "0")}.md`;
      const content = `unchanged-${i}`;
      baseFiles[rel] = { content, etag: `etag-doc-${i}` };
      // Return quoted ETag from list() to confirm quote stripping prevents false re-downloads.
      liveObjects[`${prefix}/${rel}`] = {
        body: Buffer.from(content, "utf8"),
        etag: `"etag-doc-${i}"`,
      };
    }
    baseFiles["same-size.txt"] = { content: "abc", etag: "etag-old" };
    liveObjects[`${prefix}/same-size.txt`] = { body: Buffer.from("xyz", "utf8"), etag: '"etag-new"' };

    // File with spaces & single quote removed from R2.
    const goneRel = "dir/old 'quoted' file.md";
    baseFiles[goneRel] = { content: "remove me", etag: "etag-gone" };

    // Malicious paths in manifest must never reach rm -f.
    baseFiles["../etc/passwd"] = { content: "bad", etag: "bad-1" };
    baseFiles["/etc/shadow"] = { content: "bad", etag: "bad-2" };
    baseFiles["sub\\win"] = { content: "bad", etag: "bad-3" };

    const env = makeDeltaEnv(prefix, liveObjects);
    const { archKey } = await seedBaselineArchive(prefix, env, 0, baseFiles);
    await invalidateWorkspaceArchive(prefix); // gen 0 -> 1, pointer stays at gen 0

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const session = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    const summary = await session.pullAll();

    // 18 unchanged + 1 same-size modified = 19 live files.
    expect(summary.pulledFiles).toBe(19);
    // Exactly 2 presignGet calls: 1 for baseline tarball + 1 for same-size.txt.
    expect(env.presignGet).toHaveBeenCalledTimes(2);
    expect(env.presignGet).toHaveBeenCalledWith(archKey, expect.any(Number));
    expect(env.presignGet).toHaveBeenCalledWith(`${prefix}/same-size.txt`, expect.any(Number));
    // 2/19 = 10.5% <= 15% and 2 <= 20 -> no compaction repack.
    expect(env.presignPut).not.toHaveBeenCalled();

    const rmCalls = env.execCalls.filter((c) => c.startsWith("rm -f -- "));
    expect(rmCalls).toHaveLength(1);
    const rmCmd = rmCalls[0]!;
    expect(spawnSync("sh", ["-n", "-c", rmCmd], { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" }).status).toBe(0);
    expect(rmCmd).toContain("'/workspaces/default/dir/old '\\''quoted'\\'' file.md'");
    expect(rmCmd).not.toContain("/etc/passwd");
    expect(rmCmd).not.toContain("/etc/shadow");
    expect(rmCmd).not.toContain("win");

    const deltaLog = infoSpy.mock.calls
      .map((args) => args.join(" "))
      .find((line) => line.includes("[sandbox-sync] delta pull /workspaces/default:"));
    expect(deltaLog).toBeDefined();
    expect(deltaLog).toContain("baseGen=0");
    expect(deltaLog).toContain("currentGen=1");
    expect(deltaLog).toContain("added=0");
    expect(deltaLog).toContain("modified=1");
    expect(deltaLog).toContain("deleted=1");
    expect(deltaLog).toContain("unchanged=18");
    expect(deltaLog).toContain("compacted=no");
    expect(deltaLog).not.toContain("X-Amz-Signature");
    expect(deltaLog).not.toContain("secret-get-sig");
  });

  it("falls back cleanly to full parallel pull when baseline tarball is missing or pointer.gen > currentGen", async () => {
    const prefix = "users/u-missing/workspace";
    const env = makeDeltaEnv(prefix, {
      [`${prefix}/a.txt`]: { body: Buffer.from("aaa"), etag: "etag-a" },
      [`${prefix}/b.txt`]: { body: Buffer.from("bbb"), etag: "etag-b" },
    });
    await seedBaselineArchive(prefix, env, 0, {
      "a.txt": { content: "aaa", etag: "etag-a" },
    });
    await invalidateWorkspaceArchive(prefix);

    const origExec = env.sandbox.exec.bind(env.sandbox);
    env.sandbox.exec = vi.fn(async (cmd, opts) => {
      // Simulate 404 on baseline tarball download (curl exit 22, non-network failure).
      if (cmd.includes('curl -f -s -S -L') && cmd.includes("tar -xzf")) {
        return { exitCode: 22, stdout: "", stderr: "404 Not Found" };
      }
      return origExec(cmd, opts);
    });

    const session = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    const summary = await session.pullAll();

    expect(summary.pulledFiles).toBe(2);
    expect(env.execCalls.some((c) => c.includes("curl --parallel --parallel-max 24"))).toBe(true);
    expect(summary.warnings.some((w) => w.includes("falling back to full pull"))).toBe(true);

    // Unexpected pointer.gen > currentGen also falls back to full parallel pull.
    const prefix2 = "users/u-future-gen/workspace";
    const env2 = makeDeltaEnv(prefix2, {
      [`${prefix2}/x.txt`]: { body: Buffer.from("xxx"), etag: "etag-x" },
    });
    await getRedisClient().set(
      `ovo:ws:archive:${sha(prefix2).slice(0, 24)}`,
      JSON.stringify({
        gen: 9,
        archiveKey: archiveKeyForGen(prefix2, 9),
        manifestKey: manifestKeyForGen(prefix2, 9),
      }),
    );
    const session2 = new SandboxSyncSession(env2.sandbox, env2.storage, [makePlan(prefix2)]);
    const summary2 = await session2.pullAll();
    expect(summary2.pulledFiles).toBe(1);
    expect(env2.execCalls.some((c) => c.includes("curl --parallel --parallel-max 24"))).toBe(true);

    // Transient storage.list() failure during dirty baseline pull never deletes baseline files.
    const prefix3 = "users/u-list-err/workspace";
    const env3 = makeDeltaEnv(prefix3, {
      [`${prefix3}/keep.txt`]: { body: Buffer.from("keep"), etag: "etag-keep" },
    });
    await seedBaselineArchive(prefix3, env3, 0, {
      "keep.txt": { content: "keep", etag: "etag-keep" },
    });
    await invalidateWorkspaceArchive(prefix3);
    env3.storage.list = vi.fn(async () => {
      throw new Error("R2 503");
    });
    const session3 = new SandboxSyncSession(env3.sandbox, env3.storage, [makePlan(prefix3)]);
    const summary3 = await session3.pullAll();
    expect(env3.execCalls.some((c) => c.startsWith("rm -f "))).toBe(false);
    expect(summary3.warnings.some((w) => w.includes("failed to list objects during delta pull"))).toBe(true);
  });

  it("compacts baseline above 15% delta ratio and rejects stale repack on concurrent gen bump", async () => {
    const prefix = "users/u-compact/workspace";
    const baseFiles: Record<string, { content: string; etag: string }> = {
      "a.txt": { content: "a", etag: "ea" },
      "b.txt": { content: "b", etag: "eb" },
      "c.txt": { content: "c", etag: "ec" },
      "d.txt": { content: "d", etag: "ed" },
    };
    const liveObjects: Record<string, TestObject> = {
      [`${prefix}/a.txt`]: { body: Buffer.from("a"), etag: "ea" },
      [`${prefix}/b.txt`]: { body: Buffer.from("b"), etag: "eb" },
      [`${prefix}/c.txt`]: { body: Buffer.from("c"), etag: "ec" },
      [`${prefix}/d.txt`]: { body: Buffer.from("d-updated"), etag: "ed-2" },
    };

    // Case 1: delta 1/4 = 25% > 15% -> compacts to gen 1 and deletes old gen 0 archive+manifest.
    const env = makeDeltaEnv(prefix, liveObjects);
    const oldKeys = await seedBaselineArchive(prefix, env, 0, baseFiles);
    await invalidateWorkspaceArchive(prefix); // gen = 1

    const session = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    await session.pullAll();

    expect(env.presignPut).toHaveBeenCalledTimes(1);
    expect(env.presignPut).toHaveBeenCalledWith(
      archiveKeyForGen(prefix, 1),
      expect.any(Number),
      "application/gzip",
    );
    expect(await getWorkspaceArchivePointer(prefix)).toEqual({
      gen: 1,
      archiveKey: archiveKeyForGen(prefix, 1),
      manifestKey: manifestKeyForGen(prefix, 1),
    });
    expect(env.del).toHaveBeenCalledWith(oldKeys.archKey);
    expect(env.del).toHaveBeenCalledWith(oldKeys.manKey);
    expect(env.store.has(manifestKeyForGen(prefix, 1))).toBe(true);

    // Case 2: concurrent gen bump during compaction discards stale gen 2 repack and keeps gen 1 baseline.
    liveObjects[`${prefix}/a.txt`] = { body: Buffer.from("a-updated"), etag: "ea-2" };
    env.store.set(`${prefix}/a.txt`, liveObjects[`${prefix}/a.txt`]!.body);
    env.etags.set(`${prefix}/a.txt`, liveObjects[`${prefix}/a.txt`]!.etag);
    await invalidateWorkspaceArchive(prefix); // gen = 2

    const origExec = env.sandbox.exec.bind(env.sandbox);
    env.sandbox.exec = vi.fn(async (cmd, opts) => {
      if (cmd.includes("tar -czf")) {
        await invalidateWorkspaceArchive(prefix); // gen = 3 mid-pack!
      }
      return origExec(cmd, opts);
    });
    const session2 = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    await session2.pullAll();

    expect(await getWorkspaceArchiveGen(prefix)).toBe(3);
    // Pointer MUST stay at gen 1 baseline (NOT overwritten by stale gen 2).
    expect(await getWorkspaceArchivePointer(prefix)).toEqual({
      gen: 1,
      archiveKey: archiveKeyForGen(prefix, 1),
      manifestKey: manifestKeyForGen(prefix, 1),
    });
    expect(env.del).toHaveBeenCalledWith(archiveKeyForGen(prefix, 2));
    expect(env.del).toHaveBeenCalledWith(manifestKeyForGen(prefix, 2));
  });

  it("retains a cold-pull baseline archive via monotonic CAS even when gen bumps mid-pull", async () => {
    const prefix = "users/u-cold-mono/workspace";
    const env = makeDeltaEnv(prefix, {
      [`${prefix}/a.txt`]: { body: Buffer.from("aaa"), etag: "etag-a" },
      [`${prefix}/b.txt`]: { body: Buffer.from("bbb"), etag: "etag-b" },
    });
    const origExec = env.sandbox.exec.bind(env.sandbox);
    env.sandbox.exec = vi.fn(async (cmd, opts) => {
      if (cmd.includes("tar -czf")) {
        await invalidateWorkspaceArchive(prefix); // gen 0 -> 1 mid-pull
      }
      return origExec(cmd, opts);
    });

    const session = new SandboxSyncSession(env.sandbox, env.storage, [makePlan(prefix)]);
    const summary = await session.pullAll();
    expect(summary.pulledFiles).toBe(2);
    expect(await getWorkspaceArchiveGen(prefix)).toBe(1);
    expect(await getWorkspaceArchivePointer(prefix)).toEqual({
      gen: 0,
      archiveKey: archiveKeyForGen(prefix, 0),
      manifestKey: manifestKeyForGen(prefix, 0),
    });

    const id = sha(prefix).slice(0, 24);
    await getRedisClient().del(`ovo:ws:gen:${id}`, `ovo:ws:archive:${id}`);
  });
});
