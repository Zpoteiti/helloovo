import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getRedisClient } from "../src/infra/redis.js";
import {
  SandboxSyncSession,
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
import type { SandboxInstance } from "../src/agent/sandbox.js";

function sha(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function installCasArchiveLuaSupport(): void {
  const client = getRedisClient();
  const origEval = client.eval.bind(client);
  client.eval = async (script: string, numkeys: number, ...args: (string | number)[]) => {
    if (script.includes("local snapshotGen = tonumber")) {
      const genKey = String(args[0]);
      const archKey = String(args[1]);
      const snapshotGen = Number.parseInt(String(args[2]), 10);
      const payload = String(args[3]);
      const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
      if (snapshotGen > cur) return [0, null];
      const existingRaw = await client.get(archKey);
      if (existingRaw) {
        const parsed = JSON.parse(existingRaw) as { gen?: number };
        if (typeof parsed.gen === "number" && parsed.gen >= snapshotGen) return [0, null];
      }
      await client.set(archKey, payload);
      return [1, existingRaw];
    }
    if (script.includes("local cur = tonumber")) {
      const genKey = String(args[0]);
      const archKey = String(args[1]);
      const expected = Number.parseInt(String(args[2]), 10);
      const payload = String(args[3]);
      const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
      if (cur !== expected) return [0, null];
      const prev = await client.get(archKey);
      await client.set(archKey, payload);
      return [1, prev];
    }
    return origEval(script, numkeys, ...args);
  };
}

function makePlan(storagePrefix: string) {
  return resolveSandboxMountPlans([
    {
      id: "ws-delta",
      name: "Default",
      storagePrefix,
      ownerUserId: "u1",
      orgId: null,
      role: "admin",
      writable: true,
      isDefault: true,
    },
  ])[0]!;
}

type TestObject = { body: Buffer; etag: string };

function makeDeltaEnv(prefix: string, initial: Record<string, TestObject>) {
  const store = new Map<string, TestObject>(Object.entries(initial));
  const listCalls: string[] = [];
  const del = vi.fn(async (key: string) => {
    store.delete(key);
  });
  const write = vi.fn(async (key: string, data: string | Buffer | Uint8Array) => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    store.set(key, { body: buf, etag: `etag-${sha(buf).slice(0, 12)}` });
  });
  const presignGet = vi.fn(
    async (key: string) =>
      `https://r2.example.invalid/${encodeURIComponent(key)}?X-Amz-Signature=secret-get-sig`,
  );
  const presignPut = vi.fn(
    async (key: string) =>
      `https://r2.example.invalid/${encodeURIComponent(key)}?X-Amz-Signature=secret-put-sig`,
  );
  const storage: SyncStorage = {
    async list(p) {
      listCalls.push(p);
      const normalized = p.endsWith("/") ? p : `${p}/`;
      return [...store.entries()]
        .filter(([k]) => k.startsWith(normalized))
        .map(([key, obj]) => ({
          key,
          size: obj.body.byteLength,
          etag: obj.etag,
        }));
    },
    async read(key) {
      return store.get(key)?.body ?? null;
    },
    write,
    delete: del,
    async head(key) {
      const obj = store.get(key);
      if (!obj) return null;
      return { size: obj.body.byteLength, etag: obj.etag };
    },
    presignGet,
    presignPut,
  };

  const execCalls: string[] = [];
  const sandbox: SandboxInstance = {
    id: "sbx-delta-1",
    provider: "opensandbox",
    exec: vi.fn(async (cmd: string) => {
      execCalls.push(cmd);
      if (cmd.includes("sha256sum -z -- ")) {
        const prefixWithSlash = `${prefix}/`;
        const quoted = cmd.split("sha256sum -z -- ")[1] ?? "";
        const matches = [...quoted.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
          m[1]!.replace(/'\\''/g, "'"),
        );
        const stdout = matches
          .map((relPath) => {
            const obj = store.get(`${prefixWithSlash}${relPath}`);
            return obj ? `${sha(obj.body)}  ${relPath}\0` : "";
          })
          .join("");
        return { exitCode: 0, stdout, stderr: "" };
      }
      if (cmd.includes("__OVO_SIZES__")) {
        const prefixWithSlash = `${prefix}/`;
        const entries = [...store.entries()].filter(([k]) => k.startsWith(prefixWithSlash));
        const hashes = entries
          .map(([k, v]) => `${sha(v.body)}  ./${k.slice(prefixWithSlash.length)}\0`)
          .join("");
        const sizes = entries
          .map(([k, v]) => `${v.body.byteLength}\0./${k.slice(prefixWithSlash.length)}\0`)
          .join("");
        return { exitCode: 0, stdout: `${hashes}\0__OVO_SIZES__\0${sizes}`, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    }),
    writeFile: vi.fn(async () => undefined),
    readFile: vi.fn(async () => Buffer.alloc(0)),
    kill: vi.fn(async () => undefined),
  };

  return { store, listCalls, del, write, presignGet, presignPut, storage, execCalls, sandbox };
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
  env.store.set(archKey, { body: Buffer.from("fake-tarball"), etag: "etag-arch" });
  env.store.set(manKey, {
    body: Buffer.from(JSON.stringify({ gen, files: manifestFiles }), "utf8"),
    etag: "etag-man",
  });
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
    expect(spawnSync("sh", ["-n"], { input: rmCmd, encoding: "utf8" }).status).toBe(0);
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
    env.store.set(`${prefix}/a.txt`, liveObjects[`${prefix}/a.txt`]!);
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
