import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessibleWorkspaceInfo } from "../src/security/access.js";
import type { SandboxInstance, SandboxProvider } from "../src/agent/sandbox.js";
import type { SyncStorage } from "../src/agent/sandbox-sync.js";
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

function sha(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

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
    const store = new Map<string, Buffer>([
      ["users/u-shared/workspace/a.txt", Buffer.from("v1", "utf8")],
    ]);
    const writtenKeys: string[] = [];
    const storage: WorkspaceStorage = {
      kind: "s3",
      async list(prefix) {
        const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
        return [...store.entries()]
          .filter(([k]) => k.startsWith(p))
          .map(([key, buf]) => ({ key, size: buf.byteLength, etag: `etag-${sha(buf).slice(0, 8)}` }));
      },
      async read(key) {
        return store.get(key) ?? null;
      },
      async write(key, data) {
        writtenKeys.push(key);
        store.set(key, typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
      },
      async delete(key) {
        store.delete(key);
      },
      async exists(key) {
        return store.has(key);
      },
      async head(key) {
        const b = store.get(key);
        return b ? { size: b.byteLength, etag: `etag-${sha(b).slice(0, 8)}` } : null;
      },
    };

    const fs = new Map<string, Buffer>([
      ["/workspaces/default/a.txt", Buffer.from("v1", "utf8")],
    ]);
    const kill = vi.fn(async () => undefined);
    const close = vi.fn(async () => undefined);
    const renew = vi.fn(async () => undefined);
    const sandbox: SandboxInstance = {
      id: "sbx-bg-1",
      exec: vi.fn(async (cmd: string) => {
        if (cmd.startsWith("python3 -c ")) return { exitCode: 127, stdout: "", stderr: "" };
        if (cmd.startsWith("[ ! -L ")) {
          const m = cmd.match(/^\[ ! -L '([^']+)' \]/);
          const buf = m?.[1] ? fs.get(m[1]) : undefined;
          return buf
            ? { exitCode: 0, stdout: String(buf.byteLength), stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "" };
        }
        if (cmd.includes("__OVO_SIZES__")) {
          const hashEntries: string[] = [];
          const sizeEntries: string[] = [];
          for (const [abs, buf] of fs.entries()) {
            const rel = abs.replace("/workspaces/default/", "");
            hashEntries.push(`${sha(buf)}  ./${rel}`);
            sizeEntries.push(String(buf.byteLength), `./${rel}`);
          }
          return {
            exitCode: 0,
            stdout: `${hashEntries.join("\0")}\0__OVO_SIZES__\0${sizeEntries.join("\0")}\0`,
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
      readFile: async (p) => fs.get(p) ?? Buffer.alloc(0),
      writeFile: async (p, d) => {
        fs.set(p, typeof d === "string" ? Buffer.from(d, "utf8") : Buffer.from(d));
      },
      listFiles: async () => [],
      renew,
      kill,
      close,
    };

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
    const store = new Map<string, Buffer>([
      ["users/u-shared/workspace/local.txt", Buffer.from("orig-local", "utf8")],
    ]);
    const fs = new Map<string, Buffer>([
      ["/workspaces/default/local.txt", Buffer.from("orig-local", "utf8")],
    ]);
    const create = vi.fn(async () => sandbox);
    const sandbox: SandboxInstance = {
      id: "sbx-2runs",
      exec: vi.fn(async (cmd: string) => {
        if (cmd.includes("sha256sum -z -- ")) {
          const quoted = cmd.split("sha256sum -z -- ")[1] ?? "";
          const rels = [...quoted.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
            m[1]!.replace(/'\\''/g, "'"),
          );
          const out = rels
            .map((rel) => {
              const b = fs.get(`/workspaces/default/${rel}`);
              return b ? `${sha(b)}  ${rel}\0` : "";
            })
            .join("");
          return { exitCode: 0, stdout: out, stderr: "" };
        }
        if (cmd.startsWith("python3 -c ")) return { exitCode: 127, stdout: "", stderr: "" };
        if (cmd.startsWith("[ ! -L ")) {
          const m = cmd.match(/^\[ ! -L '([^']+)' \]/);
          const buf = m?.[1] ? fs.get(m[1]) : undefined;
          return buf
            ? { exitCode: 0, stdout: String(buf.byteLength), stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "" };
        }
        if (cmd.includes("__OVO_SIZES__")) {
          const h: string[] = [];
          const s: string[] = [];
          for (const [abs, buf] of fs.entries()) {
            const rel = abs.replace("/workspaces/default/", "");
            h.push(`${sha(buf)}  ./${rel}`);
            s.push(String(buf.byteLength), `./${rel}`);
          }
          return { exitCode: 0, stdout: `${h.join("\0")}\0__OVO_SIZES__\0${s.join("\0")}\0`, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      }),
      readFile: async (p) => fs.get(p) ?? Buffer.alloc(0),
      writeFile: async (p, d) => {
        fs.set(p, typeof d === "string" ? Buffer.from(d, "utf8") : Buffer.from(d));
      },
      listFiles: async () => [],
      renew: async () => undefined,
      kill: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const provider: SandboxProvider = {
      enabled: true,
      kind: "opensandbox",
      warmTtlSeconds: 900,
      maxActive: 4,
      create,
      connect: vi.fn(async () => sandbox),
    };
    const storage: WorkspaceStorage = {
      kind: "s3",
      async list(prefix) {
        const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
        return [...store.entries()]
          .filter(([k]) => k.startsWith(p))
          .map(([key, buf]) => ({ key, size: buf.byteLength, etag: `etag-${sha(buf).slice(0, 8)}` }));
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
      async head(key) {
        const b = store.get(key);
        return b ? { size: b.byteLength, etag: `etag-${sha(b).slice(0, 8)}` } : null;
      },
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
    const storage: SyncStorage = {
      async list() {
        return [{ key: `${prefix}/doc.txt`, size: 5, etag: "etag-doc" }];
      },
      async read() {
        return Buffer.from("hello");
      },
      async write(key) {
        if (key.endsWith(".manifest.json")) uploadedManifests.push(key);
      },
      async delete() {},
      async head() {
        return { size: 5, etag: "etag-doc" };
      },
      async presignGet(k) {
        return `https://r2.invalid/${k}`;
      },
      async presignPut(k) {
        uploadedTarballs.push(k);
        return `https://r2.invalid/${k}`;
      },
    };
    const sandbox: SandboxInstance = {
      id: "sbx-idle-pack",
      exec: async (cmd) => {
        if (cmd.startsWith("python3 -c ")) return { exitCode: 127, stdout: "", stderr: "" };
        if (cmd.startsWith("[ ! -L ")) {
          const m = cmd.match(/^\[ ! -L '([^']+)' \]/);
          const buf = m?.[1] ? fs.get(m[1]) : undefined;
          return buf
            ? { exitCode: 0, stdout: String(buf.byteLength), stderr: "" }
            : { exitCode: 1, stdout: "", stderr: "" };
        }
        if (cmd.includes("__OVO_SIZES__")) {
          return {
            exitCode: 0,
            stdout: [`${sha("hello")}  ./doc.txt`, "__OVO_SIZES__", "5", "./doc.txt", ""].join("\0"),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async () => Buffer.from("hello"),
      writeFile: async () => undefined,
      listFiles: async () => [],
      renew: async () => undefined,
      kill: async () => undefined,
      close: async () => undefined,
    };
    const plans = resolveSandboxMountPlans([
      {
        id: "ws-idle",
        name: "Default",
        storagePrefix: prefix,
        ownerUserId: "u-idle",
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ]);

    // Seed stale pointer at gen 0, bump gen to 1.
    const client = getRedisClient();
    const origEval = client.eval.bind(client);
    vi.spyOn(client, "eval").mockImplementation(async (script, numkeys, ...args) => {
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
    });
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
    const store = new Map<string, Buffer>([
      [`${prefix}/unchanged.txt`, Buffer.from("same", "utf8")],
      [`${prefix}/changed.txt`, Buffer.from("v2", "utf8")],
    ]);
    const archKey = archiveKeyForGen(prefix, 0);
    const manKey = manifestKeyForGen(prefix, 0);
    store.set(
      manKey,
      Buffer.from(
        JSON.stringify({
          gen: 0,
          files: {
            "unchanged.txt": { hash: sha("same"), size: 4, etag: `etag-${sha("same").slice(0, 8)}` },
            "changed.txt": { hash: sha("v1"), size: 2, etag: `etag-${sha("v1").slice(0, 8)}` },
          },
        }),
        "utf8",
      ),
    );
    const readSpy = vi.fn(async (k: string) => store.get(k) ?? null);
    const storage: SyncStorage = {
      list: async (p) => {
        const norm = p.endsWith("/") ? p : `${p}/`;
        return [...store.entries()]
          .filter(([k]) => k.startsWith(norm))
          .map(([key, buf]) => ({ key, size: buf.byteLength, etag: `etag-${sha(buf).slice(0, 8)}` }));
      },
      read: readSpy,
      write: async () => undefined,
      delete: async () => undefined,
      head: async (k) => {
        const b = store.get(k);
        return b ? { size: b.byteLength, etag: `etag-${sha(b).slice(0, 8)}` } : null;
      },
    };
    const fs = new Map<string, Buffer>([
      ["/workspaces/default/unchanged.txt", Buffer.from("same", "utf8")],
      ["/workspaces/default/changed.txt", Buffer.from("v1", "utf8")],
    ]);
    const makeSbx = (id: string): SandboxInstance => ({
      id,
      exec: async (cmd) => {
        if (cmd.includes("sha256sum -z -- ")) {
          const quoted = cmd.split("sha256sum -z -- ")[1] ?? "";
          const rels = [...quoted.matchAll(/'((?:[^']|'\\'')*)'/g)].map((m) =>
            m[1]!.replace(/'\\''/g, "'"),
          );
          return {
            exitCode: 0,
            stdout: rels
              .map((rel) => {
                const b = fs.get(`/workspaces/default/${rel}`);
                return b ? `${sha(b)}  ${rel}\0` : "";
              })
              .join(""),
            stderr: "",
          };
        }
        if (cmd.includes("__OVO_SIZES__")) {
          const h: string[] = [];
          const s: string[] = [];
          for (const [abs, buf] of fs.entries()) {
            const rel = abs.replace("/workspaces/default/", "");
            h.push(`${sha(buf)}  ./${rel}`);
            s.push(String(buf.byteLength), `./${rel}`);
          }
          return { exitCode: 0, stdout: `${h.join("\0")}\0__OVO_SIZES__\0${s.join("\0")}\0`, stderr: "" };
        }
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      readFile: async (p) => fs.get(p) ?? Buffer.alloc(0),
      writeFile: async (p, d) => {
        fs.set(p, typeof d === "string" ? Buffer.from(d, "utf8") : Buffer.from(d));
      },
      listFiles: async () => [],
      renew: async () => undefined,
      kill: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    });

    const client = getRedisClient();
    const origEval = client.eval.bind(client);
    vi.spyOn(client, "eval").mockImplementation(async (script, numkeys, ...args) => {
      if (script.includes("local cur = tonumber")) {
        const genKey = String(args[0]);
        const archRedisKey = String(args[1]);
        const expected = Number.parseInt(String(args[2]), 10);
        const payload = String(args[3]);
        const cur = Number.parseInt((await client.get(genKey)) ?? "0", 10);
        if (cur !== expected) return [0, null];
        const prev = await client.get(archRedisKey);
        await client.set(archRedisKey, payload);
        return [1, prev];
      }
      return origEval(script, numkeys, ...args);
    });
    await client.del(`ovo:sandbox:gen:sbx-etag:${sha(prefix).slice(0, 16)}`);
    await setWorkspaceArchivePointer(prefix, { gen: 0, archiveKey: archKey, manifestKey: manKey }, 0);
    await invalidateWorkspaceArchive(prefix);

    // 1. Cold attachWarm() skips unchanged.txt by hydrating ETag from manifest and downloads only changed.txt.
    const session = new SandboxSyncSession(
      makeSbx("sbx-etag"),
      storage,
      resolveSandboxMountPlans([
        {
          id: "ws-shared-1",
          name: "Default",
          storagePrefix: prefix,
          ownerUserId: "u-shared",
          role: "admin",
          writable: true,
          isDefault: true,
        },
      ]),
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
    const wsStorage = {
      ...storage,
      kind: "s3" as const,
      exists: async (k: string) => store.has(k),
    };
    const r1 = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-mm-test",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: prefix,
      storage: wsStorage,
      sandboxProvider: provider,
      registerRunId: "r-mm-1",
    });
    const r2 = createManagedSandbox({
      userId: "u-shared",
      conversationId: "conv-mm-test",
      warm: true,
      workspaceId: "ws-shared-1",
      workspacePrefix: prefix,
      storage: wsStorage,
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
