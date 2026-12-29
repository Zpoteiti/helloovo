import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const heartbeatHandlers: Array<() => void | Promise<void>> = [];

vi.mock("../src/infra/redis.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/infra/redis.js")>();
  return {
    ...actual,
    registerHeartbeatCallback: vi.fn((fn: () => void | Promise<void>) => {
      heartbeatHandlers.push(fn);
      return () => {
        const idx = heartbeatHandlers.indexOf(fn);
        if (idx >= 0) heartbeatHandlers.splice(idx, 1);
      };
    }),
  };
});

import { getRedisClient } from "../src/infra/redis.js";
import {
  SandboxSyncSession,
  parseBatchedScanOutput,
  resolveSandboxMountPlans,
  type SyncStorage,
} from "../src/agent/sandbox-sync.js";
import {
  acquireWarmSandboxLock,
  initSandboxRegistryCluster,
  registerWarmSandbox,
  releaseWarmSandboxLock,
  releaseWarmSandboxLockByRunId,
  removeWarmSandbox,
  renewOwnedWarmSandboxLocks,
} from "../src/agent/sandbox-registry.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";

function sha(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

function makeDirectBatchStorage(fileCount: number) {
  const entries = Array.from({ length: fileCount }, (_, idx) => {
    const relPath = `docs/page-${String(idx).padStart(3, "0")}.md`;
    const body = Buffer.from(`# Page ${idx}\n`, "utf8");
    const key = `workspaces/ws-par/files/${relPath}`;
    return { key, relPath, body, etag: `etag-${sha(body).slice(0, 8)}` };
  });
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const storage: SyncStorage = {
    read: vi.fn(async (key: string) => byKey.get(key)?.body ?? null),
    write: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
    head: vi.fn(async () => null),
    list: vi.fn(async (prefix: string) => {
      const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
      return entries
        .filter((e) => e.key.startsWith(p))
        .map((e) => ({
          key: e.key,
          size: e.body.byteLength,
          etag: e.etag,
        }));
    }),
    presignGet: vi.fn(
      async (key: string) =>
        `https://r2.example.invalid/${key}?X-Amz-Signature=super-secret-sig-${sha(key).slice(0, 8)}`,
    ),
    presignPut: vi.fn(async (key: string) => `https://r2.example.invalid/${key}?sig=put`),
  };
  return storage;
}

function installRenewLuaSupport() {
  const client = getRedisClient();
  const origEval = client.eval.bind(client);
  const origExpire = client.expire.bind(client);
  const expireSpy = vi.spyOn(client, "expire").mockImplementation(async (key, seconds) => {
    return origExpire(key, seconds);
  });
    const evalSpy = vi
    .spyOn(client, "eval")
    .mockImplementation(async (script: string, numkeys: number, ...args: (string | number)[]) => {
      if (script.includes('redis.call("hget", KEYS[1], ARGV[1])')) {
        const key = String(args[0]);
        const field = String(args[1]);
        const exp = String(args[2]);
        const ttl = Number(args[3]);
        const cur = await client.hget(key, field);
        if (!cur) return 0;
        await client.hset(key, field, exp);
        await client.expire(key, ttl);
        return 1;
      }
      return origEval(script, numkeys, ...args);
    });
  return { client, expireSpy, evalSpy };
}

describe("sandbox-sync parallel curl -K batch pulls", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("pulls batches with --parallel --parallel-max 24 and logs counts without leaking signed URLs", async () => {
    const storage = makeDirectBatchStorage(205);
    const execCalls: Array<{ cmd: string; timeoutSeconds?: number }> = [];
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const sandbox: SandboxInstance = {
      id: "sbx-par-1",
      provider: "opensandbox",
      exec: vi.fn(async (cmd: string, opts?: { timeoutSeconds?: number }) => {
        execCalls.push({ cmd, timeoutSeconds: opts?.timeoutSeconds });
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
      writeFile: vi.fn(async () => undefined),
      readFile: vi.fn(async () => Buffer.alloc(0)),
      kill: vi.fn(async () => undefined),
    };

    const [plan] = resolveSandboxMountPlans([
      {
        id: "ws-par",
        name: "docs-ws",
        role: "owner",
        storagePrefix: "workspaces/ws-par",
        isDefault: true,
        ownerUserId: "user-1",
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, [plan]);
    const summary = await session.pullAll();

    expect(summary.pulledFiles).toBe(205);
    const curlCalls = execCalls.filter((c) => c.cmd.includes('curl --parallel'));
    expect(curlCalls).toHaveLength(2);

    for (const call of curlCalls) {
      expect(call.cmd).toContain('chmod 600 "$cfg"');
      expect(call.cmd).not.toContain("$$cfg");
      expect(call.cmd).not.toContain("\\$cfg");
      const shCheck = spawnSync("sh", ["-n"], { input: call.cmd, encoding: "utf8" });
      expect(shCheck.status).toBe(0);

      const curlLine = call.cmd.split("\n").find((line) => line.startsWith("curl ")) ?? "";
      expect(curlLine).toContain("--parallel --parallel-max 24");
      expect(curlLine).toContain("-f");
      expect(curlLine).toContain("--connect-timeout 8");
      expect(curlLine).toContain("--speed-limit 10240");
      expect(curlLine).toContain("--speed-time 15");
      expect(curlLine).toContain("--max-time 60");
      expect(curlLine).toContain('-K "$cfg"');
      expect(curlLine).not.toContain("X-Amz-Signature");
      expect(curlLine).not.toContain("super-secret-sig");
      expect(call.timeoutSeconds).toBeGreaterThanOrEqual(120);
    }

    const batch1NextCount = (curlCalls[0].cmd.match(/^next$/gm) ?? []).length;
    const batch2NextCount = (curlCalls[1].cmd.match(/^next$/gm) ?? []).length;
    expect(batch1NextCount).toBe(199);
    expect(batch2NextCount).toBe(4);

    const logged = infoSpy.mock.calls.map((args) => args.join(" "));
    expect(logged.some((line) => line.includes("pulled 200/205 files"))).toBe(true);
    expect(logged.some((line) => line.includes("pulled 205/205 files"))).toBe(true);
    for (const line of logged) {
      expect(line).not.toContain("https://");
      expect(line).not.toContain("X-Amz-Signature");
      expect(line).not.toContain("super-secret-sig");
    }
  });
});

describe("sandbox-registry warm busy-lock heartbeat renewal", () => {
  afterEach(async () => {
    heartbeatHandlers.length = 0;
    await removeWarmSandbox("sbx-hb-1", "conv-hb-1");
    await removeWarmSandbox("sbx-hb-2", "conv-hb-2");
    await removeWarmSandbox("sbx-hb-3", "conv-hb-3");
    vi.restoreAllMocks();
  });

  it("renews matching runId locks via heartbeat Lua, skips mismatched owners, and stops after release/remove", async () => {
    const { client, expireSpy } = installRenewLuaSupport();
    initSandboxRegistryCluster();
    expect(heartbeatHandlers).toHaveLength(1);

    expect(await acquireWarmSandboxLock("sbx-hb-1", "run-a")).toBe(true);
    await registerWarmSandbox(
      {
        sandboxId: "sbx-hb-2",
        conversationId: "conv-hb-2",
        userId: "user-1",
        mountedWorkspaceIds: ["ws-1"],
        createdAt: Date.now(),
        lastUsedAt: Date.now(),
      },
      "run-b",
      300,
    );
    expect(await acquireWarmSandboxLock("sbx-hb-3", "run-c")).toBe(true);

    // Simulate another replica/run releasing sbx-hb-2's lease and removing it from Redis.
    await client.hdel("ovo:sandbox:leases:sbx-hb-2", "run-b");
    await client.hset("ovo:sandbox:leases:sbx-hb-2", "run-other-replica", String(Date.now() + 60_000));

    // Trigger heartbeat callback registered by initSandboxRegistryCluster().
    await heartbeatHandlers[0]();

    expect(expireSpy).toHaveBeenCalledWith("ovo:sandbox:leases:sbx-hb-1", 660);
    expect(expireSpy).toHaveBeenCalledWith("ovo:sandbox:leases:sbx-hb-3", 660);
    expect(await client.hget("ovo:sandbox:leases:sbx-hb-2", "run-other-replica")).not.toBeNull();

    // Releasing sbx-hb-1 directly and sbx-hb-3 by runId stops further renewals;
    // sbx-hb-2 was already pruned after compare-and-renew returned 0.
    expireSpy.mockClear();
    await releaseWarmSandboxLock("sbx-hb-1", "run-a");
    await releaseWarmSandboxLockByRunId("run-c");

    const renewed = await renewOwnedWarmSandboxLocks();
    expect(renewed).toBe(0);
    expect(expireSpy).not.toHaveBeenCalled();

    // removeWarmSandbox also drops local ownership immediately.
    expect(await acquireWarmSandboxLock("sbx-hb-1", "run-d")).toBe(true);
    await removeWarmSandbox("sbx-hb-1", "conv-hb-1");
    expect(await renewOwnedWarmSandboxLocks()).toBe(0);
    expect(expireSpy).not.toHaveBeenCalled();
  });
});

describe("sandbox-sync curl retry, per-file fallback, and ETag normalization", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("retries transient curl exit 35 without disabling direct transfer for the session", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const prefix = "users/u-retry/workspace";
    const store = new Map<string, Buffer>([[`${prefix}/a.txt`, Buffer.from("v1")]]);
    const writeSpy = vi.fn(async (k: string, d: string | Buffer | Uint8Array) => {
      store.set(k, typeof d === "string" ? Buffer.from(d) : Buffer.from(d));
    });
    const readSpy = vi.fn(async (k: string) => store.get(k) ?? null);
    const storage: SyncStorage = {
      list: async () => [{ key: `${prefix}/a.txt`, size: 2, etag: '"etag-a1"' }],
      read: readSpy,
      write: writeSpy,
      delete: async (k) => {
        store.delete(k);
      },
      head: async (k) => {
        const b = store.get(k);
        return b ? { size: b.byteLength, etag: '"etag-a1"' } : null;
      },
      presignGet: async (k) => `https://r2.example/${k}?sig=get`,
      presignPut: async (k) => `https://r2.example/${k}?sig=put`,
    };

    let uploadAttempts = 0;
    let downloadAttempts = 0;
    let localContent = "v1";
    const sandbox: SandboxInstance = {
      id: "sbx-retry-1",
      async exec(cmd) {
        if (cmd.includes("command -v curl")) return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd.includes("readlink -f --")) return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd.includes("curl --parallel")) {
          downloadAttempts += 1;
          return downloadAttempts === 1
            ? { exitCode: 35, stdout: "", stderr: "TLS handshake blip" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("upload-file = ") && !cmd.includes("tar -czf")) {
          uploadAttempts += 1;
          return uploadAttempts === 1
            ? { exitCode: 35, stdout: "", stderr: "TLS handshake blip" }
            : { exitCode: 0, stdout: "", stderr: "" };
        }
        if (cmd.includes("__OVO_SIZES__")) {
          const h = sha(localContent);
          return {
            exitCode: 0,
            stdout: [`${h}  ./a.txt`, "__OVO_SIZES__", "2", "./a.txt", ""].join("\0"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => Buffer.from(localContent),
      writeFile: async () => undefined,
      listFiles: async () => [],
      renew: async () => undefined,
      kill: async () => undefined,
      close: async () => undefined,
    };

    const [plan] = resolveSandboxMountPlans([
      {
        id: "ws-retry",
        name: "Default",
        storagePrefix: prefix,
        ownerUserId: "u-retry",
        role: "owner",
        writable: true,
        isDefault: true,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, [plan!]);
    const pulled = await session.pullAll();
    expect(downloadAttempts).toBe(2);
    expect(session.isDirectTransferEnabled).toBe(true);
    expect(pulled.warnings).toHaveLength(0);

    // Push also retries exit 35, matches quoted head() ETag against unquoted baseline (no read/conflict),
    // avoids relay, and does NOT pack a .tar.gz archive on pushAll().
    localContent = "v2";
    readSpy.mockClear();
    const pushed = await session.pushAll();
    expect(uploadAttempts).toBe(2);
    expect(pushed.pushedFiles).toBe(1);
    expect(readSpy).not.toHaveBeenCalled();
    expect(writeSpy.mock.calls.some((args) => args[0] === `${prefix}/a.txt`)).toBe(false);
    expect(writeSpy.mock.calls.some((args) => String(args[0]).endsWith("1.manifest.json"))).toBe(false);
    expect(session.isDirectTransferEnabled).toBe(true);
    expect(pushed.warnings).toHaveLength(0);
  });

  it("falls back per-file without disabling direct transfer when a sibling succeeds, and disables immediately on fatal exit 60", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const prefix = "users/u-perfile/workspace";
    const store = new Map<string, Buffer>();
    const relayWrites: string[] = [];
    const storage: SyncStorage = {
      list: async () => [],
      read: async (k) => store.get(k) ?? null,
      write: async (k, d) => {
        relayWrites.push(k);
        store.set(k, typeof d === "string" ? Buffer.from(d) : Buffer.from(d));
      },
      delete: async (k) => {
        store.delete(k);
      },
      head: async (k) => {
        const b = store.get(k);
        return b ? { size: b.byteLength, etag: '"e"' } : null;
      },
      presignGet: async (k) => `https://r2.example/${k}?sig=get`,
      presignPut: async (k) => `https://r2.example/${k}?sig=put`,
    };

    let badCalls = 0;
    const sandbox: SandboxInstance = {
      id: "sbx-perfile-1",
      async exec(cmd) {
        if (cmd.includes("command -v curl")) return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd.includes("readlink -f --")) return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd.startsWith("python3 -c ")) return { exitCode: 127, stdout: "", stderr: "" };
        if (cmd.startsWith("[ ! -L ")) return { exitCode: 0, stdout: "3", stderr: "" };
        if (cmd.includes("curl ") && cmd.includes("bad.txt")) {
          badCalls += 1;
          return { exitCode: 56, stdout: "", stderr: "recv failure" };
        }
        if (cmd.includes("__OVO_SIZES__")) {
          return {
            exitCode: 0,
            stdout: [
              `${sha("bad")}  ./bad.txt`,
              `${sha("ok")}  ./ok.txt`,
              "__OVO_SIZES__",
              "3",
              "./bad.txt",
              "2",
              "./ok.txt",
              "",
            ].join("\0"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => Buffer.from("bad"),
      writeFile: async () => undefined,
      listFiles: async () => [],
      renew: async () => undefined,
      kill: async () => undefined,
      close: async () => undefined,
    };

    const [plan] = resolveSandboxMountPlans([
      {
        id: "ws-perfile",
        name: "Default",
        storagePrefix: prefix,
        ownerUserId: "u-perfile",
        role: "owner",
        writable: true,
        isDefault: true,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, [plan!]);
    await session.pullAll();
    const pushed = await session.pushAll();
    expect(badCalls).toBe(3);
    expect(pushed.pushedFiles).toBe(2);
    expect(relayWrites).toContain(`${prefix}/bad.txt`);
    expect(relayWrites).not.toContain(`${prefix}/ok.txt`);
    expect(session.isDirectTransferEnabled).toBe(true);

    // Serial single-file exhausted retries: 1st & 2nd exhausted ops keep direct ON; 3rd disables it.
    let serialCalls = 0;
    const serialSandbox: SandboxInstance = {
      ...sandbox,
      id: "sbx-serial-1",
      async exec(cmd) {
        if (cmd.includes("command -v curl")) return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd.includes("curl --parallel")) {
          serialCalls += 1;
          return { exitCode: 35, stdout: "", stderr: "TLS reset" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const serialStorage: SyncStorage = {
      ...storage,
      list: async () => [{ key: `${prefix}/solo.txt`, size: 2 }],
      read: async () => Buffer.from("hi"),
    };
    const serialSession = new SandboxSyncSession(serialSandbox, serialStorage, [plan!]);
    const s1 = await serialSession.pullAll();
    expect(serialCalls).toBe(3);
    expect(serialSession.isDirectTransferEnabled).toBe(true);
    expect(s1.warnings.filter((w) => w.includes("server-relayed"))).toHaveLength(0);

    const s2 = await serialSession.pullAll();
    expect(serialCalls).toBe(6);
    expect(serialSession.isDirectTransferEnabled).toBe(true);
    expect(s2.warnings.filter((w) => w.includes("server-relayed"))).toHaveLength(0);

    const s3 = await serialSession.pullAll();
    expect(serialCalls).toBe(9);
    expect(serialSession.isDirectTransferEnabled).toBe(false);
    expect(s3.warnings.filter((w) => w.includes("server-relayed"))).toHaveLength(1);

    // Preserve leading spaces in filenames returned by sha256sum -z.
    const leadHash = sha("lead");
    expect(
      parseBatchedScanOutput(
        [`${leadHash}  ./ leading.txt`, "__OVO_SIZES__", "4", "./ leading.txt", ""].join("\0"),
      ),
    ).toEqual([{ hash: leadHash, size: 4, relPath: " leading.txt" }]);

    // Fatal CA cert failure (exit 60) disables immediately on first attempt.
    let certCalls = 0;
    const fatalSandbox: SandboxInstance = {
      ...sandbox,
      id: "sbx-fatal-1",
      async exec(cmd) {
        if (cmd.includes("command -v curl")) return { exitCode: 0, stdout: "", stderr: "" };
        if (cmd.includes("curl --parallel")) {
          certCalls += 1;
          return { exitCode: 60, stdout: "", stderr: "SSL certificate problem" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const fatalStorage: SyncStorage = {
      ...storage,
      list: async () => [{ key: `${prefix}/a.txt`, size: 2 }],
      read: async () => Buffer.from("hi"),
    };
    const fatalSession = new SandboxSyncSession(fatalSandbox, fatalStorage, [plan!]);
    await fatalSession.pullAll();
    expect(certCalls).toBe(1);
    expect(fatalSession.isDirectTransferEnabled).toBe(false);
  });

  it("cleans up uploaded archive tarball when manifest write throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const prefix = "users/u-orphan/workspace";
    const deleted: string[] = [];
    const storage: SyncStorage = {
      list: async () => [{ key: `${prefix}/a.txt`, size: 2, etag: "ea" }],
      read: async () => Buffer.from("hi"),
      write: async (key) => {
        if (key.endsWith(".manifest.json")) throw new Error("R2 write boom");
      },
      delete: async (key) => {
        deleted.push(key);
      },
      head: async () => ({ size: 2, etag: "ea" }),
      presignGet: async (k) => `https://r2.example/${k}?sig=get`,
      presignPut: async (k) => `https://r2.example/${k}?sig=put`,
    };
    const sandbox: SandboxInstance = {
      id: "sbx-orphan-1",
      async exec(cmd) {
        if (cmd.includes("__OVO_SIZES__")) {
          return {
            exitCode: 0,
            stdout: [`${sha("hi")}  ./a.txt`, "__OVO_SIZES__", "2", "./a.txt", ""].join("\0"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => Buffer.alloc(0),
      writeFile: async () => undefined,
      listFiles: async () => [],
      renew: async () => undefined,
      kill: async () => undefined,
      close: async () => undefined,
    };
    const [plan] = resolveSandboxMountPlans([
      {
        id: "ws-orphan",
        name: "Default",
        storagePrefix: prefix,
        ownerUserId: "u-orphan",
        role: "owner",
        writable: true,
        isDefault: true,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, [plan!]);
    await session.pullAll();
    expect(deleted.some((k) => k.endsWith(".tar.gz"))).toBe(true);
  });
});
