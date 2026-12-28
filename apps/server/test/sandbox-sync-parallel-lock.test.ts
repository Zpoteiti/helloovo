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
      if (script.includes('redis.call("expire", KEYS[1], ARGV[2])')) {
        const key = String(args[0]);
        const expected = String(args[1]);
        const ttl = Number(args[2]);
        const cur = await client.get(key);
        if (cur !== expected) return 0;
        return client.expire(key, ttl);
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

    // Simulate another replica/run taking over sbx-hb-2's lock in Redis.
    await client.set("ovo:sandbox:busy:sbx-hb-2", "run-other-replica", "EX", 120);

    // Trigger heartbeat callback registered by initSandboxRegistryCluster().
    await heartbeatHandlers[0]();

    expect(expireSpy).toHaveBeenCalledWith("ovo:sandbox:busy:sbx-hb-1", 600);
    expect(expireSpy).toHaveBeenCalledWith("ovo:sandbox:busy:sbx-hb-3", 600);
    expect(expireSpy).not.toHaveBeenCalledWith("ovo:sandbox:busy:sbx-hb-2", 600);
    expect(await client.get("ovo:sandbox:busy:sbx-hb-2")).toBe("run-other-replica");

    // Releasing sbx-hb-1 directly and sbx-hb-3 by runId stops further renewals;
    // sbx-hb-2 was already pruned after compare-and-expire returned 0.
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
