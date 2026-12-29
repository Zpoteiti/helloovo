import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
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
import type { SandboxInstance } from "../src/agent/sandbox.js";

function sha(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function installArchiveRedisLuaSupport(): void {
  const client = getRedisClient();
  const origEval = client.eval.bind(client);
  client.eval = async (script: string, numkeys: number, ...args: (string | number)[]) => {
    if (script.includes('redis.call("incr", KEYS[1])')) {
      const genKey = String(args[0]);
      const archKey = String(args[1]);
      const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
      const next = Number.isFinite(cur) ? cur + 1 : 1;
      await client.set(genKey, String(next));
      await client.del(archKey);
      return next;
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

function makeDirectStorage(initial: Record<string, string>) {
  const store = new Map<string, Buffer>(
    Object.entries(initial).map(([k, v]) => [k, Buffer.from(v, "utf8")]),
  );
  const etags = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [k, `etag-${sha(v).slice(0, 8)}`]),
  );
  const read = vi.fn(async (key: string) => store.get(key) ?? null);
  const write = vi.fn(async (key: string, data: string | Buffer | Uint8Array) => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    store.set(key, buf);
    etags.set(key, `etag-${sha(buf).slice(0, 8)}`);
  });
  const del = vi.fn(async (key: string) => {
    store.delete(key);
    etags.delete(key);
  });
  const presignGet = vi.fn(async (key: string) => `https://r2.example/${key}?sig=secret-get`);
  const presignPut = vi.fn(async (key: string) => `https://r2.example/${key}?sig=secret-put`);
  const head = vi.fn(async (key: string) => {
    const buf = store.get(key);
    if (!buf) return null;
    return { size: buf.byteLength, etag: etags.get(key) };
  });
  const storage: SyncStorage = {
    async list(prefix) {
      const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
      return [...store.entries()]
        .filter(([k]) => k.startsWith(p))
        .map(([key, buf]) => ({ key, size: buf.byteLength }));
    },
    read,
    write,
    delete: del,
    head,
    presignGet,
    presignPut,
  };
  return { store, etags, read, write, del, head, presignGet, presignPut, storage };
}

function makeDirectSandbox(opts: {
  curlPresent?: boolean;
  curlExitCode?: number;
  archiveFiles?: Record<string, string>;
} = {}) {
  const fs = new Map<string, Buffer>();
  const commands: string[] = [];
  const curlPresent = opts.curlPresent ?? true;

  const sandbox: SandboxInstance = {
    id: "sbx-direct-1",
    async exec(cmd) {
      commands.push(cmd);
      if (cmd.includes("command -v curl")) {
        return { exitCode: curlPresent ? 0 : 127, stdout: "", stderr: "" };
      }
      if (cmd.includes("readlink -f --")) {
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("python3 -c ")) {
        return { exitCode: 127, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("[ ! -L ")) {
        const m = cmd.match(/^\[ ! -L '([^']+)' \]/);
        const buf = m?.[1] ? fs.get(m[1]) : undefined;
        return buf
          ? { exitCode: 0, stdout: String(buf.byteLength), stderr: "" }
          : { exitCode: 1, stdout: "", stderr: "" };
      }
      if (cmd.includes("curl ") && opts.curlExitCode && opts.curlExitCode !== 0) {
        return { exitCode: opts.curlExitCode, stdout: "", stderr: "network error" };
      }
      if (cmd.includes("create-dirs")) {
        const outMatches = [...cmd.matchAll(/^output = "([^"]+)"$/gm)];
        for (const match of outMatches) {
          fs.set(match[1]!, Buffer.from("downloaded", "utf8"));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("tar -xzf") && opts.archiveFiles) {
        const m = cmd.match(/-C '([^']+)'/);
        const mount = m?.[1] ?? "/workspace";
        for (const [rel, body] of Object.entries(opts.archiveFiles)) {
          fs.set(`${mount}/${rel}`, Buffer.from(body, "utf8"));
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }
      if (cmd.includes("__OVO_SIZES__")) {
        const m = cmd.match(/^if \[ -d '([^']+)' \]/);
        const mount = m?.[1] ?? "/workspace";
        const prefix = `${mount}/`;
        const hashEntries: string[] = [];
        const sizeEntries: string[] = [];
        for (const [abs, buf] of fs.entries()) {
          if (!abs.startsWith(prefix)) continue;
          const rel = abs.slice(prefix.length);
          if (rel.includes("node_modules/") || rel.startsWith(".offload/") || rel.startsWith(".sync-cache/")) continue;
          hashEntries.push(`${sha(buf)}  ./${rel}`);
          sizeEntries.push(String(buf.byteLength), `./${rel}`);
        }
        const out = `${hashEntries.join("\0")}\0__OVO_SIZES__\0${sizeEntries.join("\0")}\0`;
        return { exitCode: 0, stdout: out, stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async readFile(p) {
      const buf = fs.get(p);
      if (!buf) throw new Error(`missing ${p}`);
      return buf;
    },
    async writeFile(p, data) {
      fs.set(p, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
    },
    async listFiles() {
      return [];
    },
    async renew() {},
    async kill() {},
    async close() {},
  };
  return { fs, commands, sandbox };
}

describe("per-workspace archive sync & presigned R2 transfer", () => {
  beforeEach(() => {
    installArchiveRedisLuaSupport();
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
          orgId: "org-1",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );

    const summary = await session.pullAll();
    expect(summary.pulledFiles).toBe(1);
    expect(fs.get("/workspaces/shared/a.txt")?.toString()).toBe("alpha");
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
    const syntax = spawnSync("sh", ["-n"], { input: curlCmd, encoding: "utf8" });
    expect(syntax.status).toBe(0);
    // URL appears inside single-quoted heredoc config, never on the curl invocation line.
    const curlInvocationLine = curlCmd.split("\n").find((l) => l.startsWith("curl "))!;
    expect(curlInvocationLine).not.toContain("sig=secret-get");
  });

  it("discards stale archive repack and deletes both gen-versioned tarball and manifest", async () => {
    const prefix = "users/u1/workspace";
    const { storage, presignPut, store, del } = makeDirectStorage({
      [`${prefix}/file.txt`]: "hello",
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
          orgId: null,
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
    const store = new Map<string, Buffer>([
      [keyErr, Buffer.from("v1-err", "utf8")],
    ]);
    const presignPut = vi.fn(async (key: string) => `https://r2.example/${key}?sig=put`);
    let headThrow = false;
    const storage: SyncStorage = {
      async list() {
        return [
          { key: keyBig, size: bigSize },
          { key: keyErr, size: 6 },
        ];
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
      async head(key) {
        if (headThrow && key === keyErr) throw new Error("S3 503 SlowDown");
        if (key === keyBig) return { size: bigSize, etag: "etag-big-v1" };
        const buf = store.get(key);
        return buf ? { size: buf.byteLength, etag: `etag-${sha(buf).slice(0, 8)}` } : null;
      },
      async presignGet(key) {
        return `https://r2.example/${key}?sig=get`;
      },
      presignPut,
    };

    const { sandbox, fs } = makeDirectSandbox({ curlPresent: true });
    const session = new SandboxSyncSession(
      sandbox,
      storage,
      resolveSandboxMountPlans([
        {
          id: "shared-head",
          name: "Shared",
          storagePrefix: prefix,
          ownerUserId: "u-owner",
          orgId: "org-1",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    await session.pullAll();

    // Update big.bin locally (etag matches etag-big-v1 -> must NOT false-conflict!)
    // and modify err.txt while head() throws transient 503 (must fail closed, NOT upload).
    const newBig = Buffer.alloc(16, 7);
    fs.set("/workspaces/shared/big.bin", newBig);
    fs.set("/workspaces/shared/err.txt", Buffer.from("v2-err", "utf8"));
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
          orgId: "org-1",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    const r1 = await s1.pullAll();
    expect(r1.pulledFiles).toBe(1);
    expect(noCurl.fs.get("/workspaces/team-fb/doc.txt")?.toString()).toBe("fallback-body");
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
          orgId: "org-1",
          role: "editor",
          writable: true,
          isDefault: false,
        },
      ]),
    );
    const r2 = await s2.pullAll();
    expect(r2.pulledFiles).toBe(1);
    expect(timeoutSbx.fs.get("/workspaces/team-fb/doc.txt")?.toString()).toBe("fallback-body");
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
          orgId: "org-1",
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
          orgId: "org-1",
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

    fs.set("/workspaces/shared/a.txt", Buffer.from("v2-a-from-A", "utf8"));
    fs.delete("/workspaces/shared/del.txt");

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

    const released = await releaseWarmSandboxLockByRunId("run-dead");
    expect(released).toBe(1);
    // Dead run's container is now immediately reusable.
    expect(await acquireWarmSandboxLock("sbx-dead", "run-next")).toBe(true);
    // Live run's lock remains untouched.
    expect(await acquireWarmSandboxLock("sbx-live", "run-intruder")).toBe(false);
  });
});
