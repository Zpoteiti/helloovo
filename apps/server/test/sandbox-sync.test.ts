import { config } from "../src/config.js";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  SANDBOX_FALLBACK_MAX_FILE_BYTES,
  SandboxSyncSession,
  packDirtyWorkspacesOnIdle,
  parseNulScanOutput,
  resolveSandboxMountPlans,
} from "../src/agent/sandbox-sync.js";
import type { AccessibleWorkspaceInfo } from "../src/security/access.js";
import { createFakeStorage, sha256Hex as sha } from "./helpers/memory-storage.js";
import { createFakeSandbox, installArchiveLuaSupport, makeTestMountPlan } from "./helpers/fake-sandbox.js";
import { getRedisClient } from "../src/infra/redis.js";
import {
  archiveKeyForGen, getOrBuildWorkspaceArchive, getWorkspaceArchiveGen, getWorkspaceArchivePointer, invalidateWorkspaceArchive,
  manifestKeyForGen, setWorkspaceArchivePointer,
} from "../src/agent/workspace-archive-cache.js";

// Keep quota accounting on the fixture's storage without contacting PostgreSQL.
vi.mock("../src/db/index.js", async () => {
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  const rows = [
    ...["users/u1/workspace", "workspaces/empty", "workspaces/partial", "workspaces/concurrent",
      "workspaces/relay"].map((storagePrefix) => ({ ownerUserId: "u1", storagePrefix })),
    ...["workspaces/ws-rw", "workspaces/team"].map((storagePrefix) => ({ ownerUserId: "u-owner", storagePrefix })),
  ];
  return { db: createPgMockDb({ rowsForTable: () => rows }) };
});

function makeFakeStorage(initial: Record<string, string>) {
  return createFakeStorage({ initial });
}

function makeFakeSandbox() {
  return createFakeSandbox({
    id: "sbx-sync-1",
    scanMode: "legacy",
    skipNoiseDirs: true,
  });
}

describe("sandbox workspace sync", () => {
  it("restores a skill tree byte-for-byte on a new computer without its checkout and local dependencies", async () => {
    const prefix = "users/u1/workspace";
    const plan = makeTestMountPlan({ storagePrefix: prefix });
    const { storage, store } = createFakeStorage();
    const first = createFakeSandbox({ id: "skill-source" });
    const sync = new SandboxSyncSession(first.sandbox, storage, [plan]);
    await sync.pullAll();
    const root = plan.mountPath + "/.ovo/skills/report/";
    const files = new Map([
      ["SKILL.md", Buffer.from("Run scripts/render.py")],
      ["scripts/render.py", Buffer.from("print('report')")],
      ["assets/logo.png", Buffer.from([137, 80, 78, 71, 0, 255])],
      ["templates/report.docx", Buffer.from([80, 75, 3, 4, 255])],
      ["requirements.txt", Buffer.from("example-package==1.0")],
    ]);
    for (const [path, data] of files) first.fs.set(root + path, data);
    for (const path of [".git/config", ".venv/bin/python", "node_modules/pkg/index.js", "scripts/__pycache__/render.pyc"]) {
      first.fs.set(root + path, Buffer.from("local only"));
    }
    const saved = await sync.pushAll();
    expect(saved.skillsChanged).toBe(true);
    expect(saved.pushedFiles).toBe(files.size);
    expect([...store.keys()].sort()).toEqual([...files.keys()].map(path => prefix + "/.ovo/skills/report/" + path).sort());

    const next = createFakeSandbox({ id: "skill-restored" });
    const cold = new SandboxSyncSession(next.sandbox, storage, [plan]);
    const pulled = await cold.pullAll();
    expect(pulled.pulledFiles).toBe(files.size);
    for (const [path, data] of files) expect(next.fs.get(root + path)).toEqual(data);
  });

  it("mounts the cloud home at /home/ovo and disambiguates duplicate shared workspace names", () => {
    const workspaces: AccessibleWorkspaceInfo[] = [
      {
        id: "default-1",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
      {
        id: "aaaaaa111111",
        name: "Docs",
        storagePrefix: "workspaces/aaaaaa111111",
        ownerUserId: "u-owner",
        role: "editor",
        writable: true,
        isDefault: false,
      },
      {
        id: "bbbbbb222222",
        name: "Docs",
        storagePrefix: "workspaces/bbbbbb222222",
        ownerUserId: "u-owner",
        role: "viewer",
        writable: false,
        isDefault: false,
      },
    ];
    const plans = resolveSandboxMountPlans(workspaces);
    expect(plans.map((p) => p.mountPath)).toEqual([
      "/home/ovo",
      "/workspaces/docs-ed39b0f87346",
      "/workspaces/docs-dfb130ae131b",
    ]);
    expect(plans[2]!.writable).toBe(false);
    const first = { ...workspaces[1]!, name: "周报" };
    const [solo] = resolveSandboxMountPlans([first]);
    const others = resolveSandboxMountPlans([{ ...first, id: "aaaaaa111112" },
      { ...first, id: "aaaaaa111113", name: "日报" }, { ...first, ownerName: "Renamed" }]);
    expect(solo!.mountPath).toMatch(/^\/workspaces\/周报-[a-f0-9]{12}$/u);
    expect(others[1]!.mountPath).toMatch(/^\/workspaces\/日报-/);
    expect(others[2]!.mountPath).toBe(solo!.mountPath);
    expect(new Set(others.map(p => p.mountPath)).size).toBe(3);

    // Display names are mutable and may collide. Only the resource identity disambiguates paths.
    const namedPlans = resolveSandboxMountPlans([
      {
        id: "def111",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
      {
        id: "x11111",
        name: "Docs",
        storagePrefix: "workspaces/x1",
        ownerUserId: "u-owner",
        ownerName: "Acme Org",
        role: "editor",
        writable: true,
        isDefault: false,
      },
      {
        id: "x22222",
        name: "Docs",
        storagePrefix: "workspaces/x2",
        ownerUserId: "u2",
        ownerName: "Alice",
        role: "viewer",
        writable: false,
        isDefault: false,
      },
      {
        id: "x33333",
        name: "default",
        storagePrefix: "workspaces/x3",
        ownerUserId: "u3",
        ownerName: "Bob",
        role: "editor",
        writable: true,
        isDefault: false,
      },
    ]);
    expect(namedPlans.map((p) => p.mountPath)).toEqual([
      "/home/ovo",
      "/workspaces/docs-1979927138b4",
      "/workspaces/docs-fca0db9fb79c",
      "/workspaces/default-a374c28fef49",
    ]);
  });

  it("pulls default + shared workspaces, skips .offload, chmods read-only mounts, and pushes only writable deltas", async () => {
    const { store, storage } = makeFakeStorage({
      "users/u1/workspace/helloworld.ts": "console.log('hi');\n",
      "users/u1/workspace/.offload/big.txt": "skip me",
      "users/u1/workspace/old.txt": "delete me",
      "workspaces/ws-rw/shared.md": "rw initial",
      "workspaces/ws-ro/spec.md": "ro initial",
    });
    const { fs, commands, sandbox } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "def",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
      {
        id: "ws-rw",
        name: "Team RW",
        storagePrefix: "workspaces/ws-rw",
        ownerUserId: "u-owner",
        role: "editor",
        writable: true,
        isDefault: false,
      },
      {
        id: "ws-ro",
        name: "Team RO",
        storagePrefix: "workspaces/ws-ro",
        ownerUserId: "u-owner",
        role: "viewer",
        writable: false,
        isDefault: false,
      },
    ]);

    const session = new SandboxSyncSession(sandbox, storage, plans);
    const pulled = await session.pullAll();
    expect(pulled.pulledFiles).toBe(4);
    expect(fs.has("/home/ovo/.offload/big.txt")).toBe(false);
    expect(fs.get("/home/ovo/helloworld.ts")?.toString()).toContain("hi");
    expect(fs.get("/workspaces/team-rw-58eb2ee094f0/shared.md")?.toString()).toBe("rw initial");
    expect(fs.get("/workspaces/team-ro-bec388bbe8f1/spec.md")?.toString()).toBe("ro initial");
    expect(commands.some((c) => c.includes("chmod -R a-w '/workspaces/team-ro-bec388bbe8f1'"))).toBe(true);

    // Simulate edits inside sandbox: create, modify, delete, and unauthorized edit in ro mount.
    fs.set("/home/ovo/out.txt", Buffer.from("generated"));
    fs.set("/home/ovo/helloworld.ts", Buffer.from("console.log('updated');\n"));
    fs.delete("/home/ovo/old.txt");
    fs.set("/workspaces/team-rw-58eb2ee094f0/shared.md", Buffer.from("rw edited"));
    fs.set("/workspaces/team-ro-bec388bbe8f1/spec.md", Buffer.from("should NOT push"));
    fs.set("/home/ovo/node_modules/pkg/index.js", Buffer.from("ignore"));

    const pushed = await session.pushAll();
    expect(pushed.pushedFiles).toBe(3);
    expect(pushed.deletedFiles).toBe(1);
    expect(store.get("users/u1/workspace/out.txt")?.toString()).toBe("generated");
    expect(store.get("users/u1/workspace/helloworld.ts")?.toString()).toContain("updated");
    expect(store.has("users/u1/workspace/old.txt")).toBe(false);
    expect(store.get("workspaces/ws-rw/shared.md")?.toString()).toBe("rw edited");
    expect(store.get("workspaces/ws-ro/spec.md")?.toString()).toBe("ro initial");
    expect(store.has("users/u1/workspace/node_modules/pkg/index.js")).toBe(false);
  });

  it("mirrors live cloud writes into an already-pulled sandbox", async () => {
    const { storage } = makeFakeStorage({});
    const { fs, sandbox } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "def",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();
    await session.mirrorWrite("users/u1/workspace", "src/new.ts", "export const x = 1;\n");
    expect(fs.get("/home/ovo/src/new.ts")?.toString()).toBe("export const x = 1;\n");
  });

  it("parses NUL-delimited scans safely and refuses symlinks, oversized reads, and shared conflicts", async () => {
    const parsed = parseNulScanOutput(
      ["abc", "12", "normal.txt", "def", "4", "weird\nname.txt", ""].join("\0"),
    );
    expect(parsed).toEqual([
      { hash: "abc", size: 12, relPath: "normal.txt" },
      { hash: "def", size: 4, relPath: "weird\nname.txt" },
    ]);

    const { store, storage } = makeFakeStorage({
      "workspaces/team/shared.md": "v1",
      "workspaces/team/gone.md": "keep-if-changed",
    });
    const { fs, sandbox, setScanOverride } = makeFakeSandbox();
    const plans = resolveSandboxMountPlans([
      {
        id: "team",
        name: "Team",
        storagePrefix: "workspaces/team",
        ownerUserId: "u-owner",
        role: "editor",
        writable: true,
        isDefault: false,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();

    // Simulate another run updating both files remotely before our push.
    store.set("workspaces/team/shared.md", Buffer.from("v2-from-other-run", "utf8"));
    store.set("workspaces/team/gone.md", Buffer.from("v2-must-not-delete", "utf8"));
    fs.set("/workspaces/team-ca8b22d0db83/shared.md", Buffer.from("v2-from-this-run", "utf8"));
    fs.delete("/workspaces/team-ca8b22d0db83/gone.md");

    const pushed = await session.pushAll();
    expect(pushed.pushedFiles).toBe(0);
    expect(pushed.deletedFiles).toBe(0);
    expect(store.get("workspaces/team/shared.md")?.toString()).toBe("v2-from-other-run");
    expect(store.get("workspaces/team/gone.md")?.toString()).toBe("v2-must-not-delete");
    expect(pushed.warnings.length).toBeGreaterThanOrEqual(2);

    // The final push on sandbox cleanup must make the same conflict decision.
    const retry = await session.pushAll();
    expect(retry).toMatchObject({ pushedFiles: 0, deletedFiles: 0 });
    expect(retry.warnings).toEqual(pushed.warnings);
    expect(store.get("workspaces/team/shared.md")?.toString()).toBe("v2-from-other-run");
    expect(store.get("workspaces/team/gone.md")?.toString()).toBe("v2-must-not-delete");

    // Simulate python3 O_NOFOLLOW rejecting a symlink (exit 42) and oversize file (exit 44).
    const execOrig = sandbox.exec.bind(sandbox);
    sandbox.exec = async (cmd, opts) => {
      if (cmd.startsWith("python3 -c ") && cmd.includes("evil-link")) {
        return { exitCode: 42, stdout: "", stderr: "" };
      }
      if (cmd.startsWith("python3 -c ") && cmd.includes("big.bin")) {
        return { exitCode: 44, stdout: "", stderr: "" };
      }
      return execOrig(cmd, opts);
    };
    setScanOverride((cmd) => {
      if (cmd.startsWith("if [ -d ")) {
        return [sha("x"), "1", "evil-link", sha("y"), "1", "big.bin", ""].join("\0");
      }
      return null;
    });
    const secPush = await session.pushAll();
    expect(secPush.pushedFiles).toBe(0);
    expect(secPush.skippedFiles).toBeGreaterThanOrEqual(2);
    expect(store.has("workspaces/team/evil-link")).toBe(false);
    expect(store.has("workspaces/team/big.bin")).toBe(false);
  });

  it.each([true, false])("distinguishes a remote deletion from an empty file with HEAD=%s", async (hasHead) => {
    const prefix = "workspaces/empty";
    const plans = [makeTestMountPlan({ storagePrefix: prefix })];
    const { store, storage, deletedKeys, writtenKeys } = createFakeStorage({
      initial: { [`${prefix}/empty`]: "", [`${prefix}/removed`]: "before", [`${prefix}/both`]: "before" },
    });
    const { fs, sandbox } = createFakeSandbox();
    const session = new SandboxSyncSession(sandbox, hasHead ? storage : { ...storage, head: undefined }, plans);
    await session.pullAll();
    fs.delete("/home/ovo/empty");
    fs.delete("/home/ovo/both");
    fs.set("/home/ovo/removed", Buffer.from("local edit"));
    store.delete(`${prefix}/both`);
    store.delete(`${prefix}/removed`);

    expect(await session.pushAll()).toMatchObject({ pushedFiles: 0, deletedFiles: 1 });
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 0, deletedFiles: 0 });
    expect(deletedKeys).toEqual([`${prefix}/empty`]);
    expect(writtenKeys).toEqual([]);
    expect(store.size).toBe(0);
  });

  it("invalidates a mixed push without marking the conflicted sandbox synced or archiving it", async () => {
    installArchiveLuaSupport();
    const prefix = "workspaces/partial";
    const plans = [makeTestMountPlan({ storagePrefix: prefix })];
    const { fs, sandbox } = createFakeSandbox();
    const key = `ovo:sandbox:gen:${sandbox.id}:${sha(prefix).slice(0, 16)}`;
    const { storage, store, presignGet, presignPut } = createFakeStorage({
      initial: { [`${prefix}/shared`]: "base", [`${prefix}/external`]: "base" },
      includeEtagInList: true,
    });
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();
    expect(await getRedisClient().get(key)).toBe("0");
    fs.set("/home/ovo/shared", Buffer.from("ours"));
    fs.set("/home/ovo/new", Buffer.from("created"));
    store.set(`${prefix}/shared`, Buffer.from("peer"));
    store.set(`${prefix}/external`, Buffer.from("remote"));
    await invalidateWorkspaceArchive(prefix);
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 1, skippedFiles: 1 });
    expect(await getWorkspaceArchiveGen(prefix)).toBe(2);
    expect(await getRedisClient().get(key)).toBeNull();
    await session.refreshFromRemote();
    expect(fs.get("/home/ovo/external")?.toString()).toBe("remote");
    expect(fs.get("/home/ovo/shared")?.toString()).toBe("ours");
    expect(await getRedisClient().get(key)).toBeNull();
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 0, skippedFiles: 1 });
    expect(store.get(`${prefix}/shared`)?.toString()).toBe("peer");
    expect(await packDirtyWorkspacesOnIdle(sandbox, { ...storage, presignGet, presignPut }, plans)).toBe(0);
    expect(presignPut).not.toHaveBeenCalled();
    expect(await getWorkspaceArchivePointer(prefix)).toBeNull();
  });

  it("refreshes unrelated remote changes after a successful local push", async () => {
    const prefix = "workspaces/concurrent";
    const plans = [makeTestMountPlan({ storagePrefix: prefix })];
    const { fs, sandbox } = createFakeSandbox();
    const { storage, store } = createFakeStorage({
      initial: { [`${prefix}/external`]: "before" }, includeEtagInList: true,
    });
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();
    store.set(`${prefix}/external`, Buffer.from("after"));
    await invalidateWorkspaceArchive(prefix);
    fs.set("/home/ovo/new", Buffer.from("local"));
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 1, skippedFiles: 0 });
    expect((await session.refreshFromRemote()).pulledFiles).toBe(1);
    expect(fs.get("/home/ovo/external")?.toString()).toBe("after");
    expect(store.get(`${prefix}/new`)?.toString()).toBe("local");
  });

  it("uses GET and PUT response ETags without extra HEADs and still checks for concurrent edits", async () => {
    const prefix = "workspaces/relay";
    const key = `${prefix}/doc`;
    const { sandbox, fs } = createFakeSandbox({ id: "relay-meta" });
    const { storage, store, head, etags, read, write } = createFakeStorage({
      initial: { [key]: "base" }, trackEtags: true, includeEtagInList: true,
    });
    storage.readWithMeta = async (path) => {
      const data = store.get(path);
      return data ? { data, etag: etags.get(path) } : null;
    };
    storage.writeWithMeta = async (path, data) => {
      await write(path, data);
      const etag = etags.get(path);
      // A peer writes immediately after our PUT. A redundant HEAD would capture their ETag.
      store.set(path, Buffer.from("peer"));
      etags.set(path, "peer");
      return { etag };
    };
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: prefix })]);
    expect(await session.pullAll()).toMatchObject({ pulledFiles: 1 });
    expect(head).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    fs.set("/home/ovo/doc", Buffer.from("ours"));
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 1 });
    expect(head).toHaveBeenCalledTimes(1); // pre-write conflict check only
    fs.set("/home/ovo/doc", Buffer.from("newer"));
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 0, skippedFiles: 1 });
    expect(write).toHaveBeenCalledTimes(1);
    expect(store.get(key)?.toString()).toBe("peer");
  });

  it.each(["before", "after"])("rejects a mismatched relay ETag when a peer writes %s the read", async (timing) => {
    const prefix = "workspaces/relay";
    const key = `${prefix}/doc`;
    const { sandbox, fs } = createFakeSandbox();
    const { storage, store, read, writtenKeys } = createFakeStorage({
      initial: { [key]: "base" }, includeEtagInList: true,
    });
    storage.read = async (path) => {
      if (timing === "before") store.set(key, Buffer.from("peer"));
      const bytes = await read(path);
      if (timing === "after") store.set(key, Buffer.from("peer"));
      return bytes;
    };
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: prefix })]);
    await session.pullAll();
    storage.read = read;
    expect(await getRedisClient().get(`ovo:sandbox:gen:${sandbox.id}:${sha(prefix).slice(0, 16)}`)).toBeNull();
    expect(fs.get("/home/ovo/doc")?.toString()).toBe(timing === "before" ? "peer" : "base");
    // Reverting to the old list ETag is also a change from the bytes we pulled.
    if (timing === "before") store.set(key, Buffer.from("base"));
    fs.set("/home/ovo/doc", Buffer.from("ours"));
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 0, skippedFiles: 1 });
    expect(writtenKeys).toEqual([]);
    expect(store.get(key)?.toString()).toBe(timing === "before" ? "base" : "peer");
  });

  it("confirms actual deletions on disk when scans omit oversized files, symlinks or an absent mount", async () => {
    const prefix = "workspaces/disappeared";
    const dir = mkdtempSync(join(tmpdir(), "ovo-delete-"));
    const { storage, deletedKeys } = createFakeStorage({
      initial: { [`${prefix}/big`]: "ok", [`${prefix}/link`]: "ok", [`${prefix}/gone`]: "ok" },
    });
    try {
      const { sandbox } = createFakeSandbox({
        extraExec(cmd) {
          if (!cmd.includes(dir)) return;
          const { status, stdout, stderr } = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
          return { exitCode: status ?? 1, stdout, stderr };
        },
      });
      sandbox.writeFile = async (path, bytes) => writeFileSync(path, bytes);
      const session = new SandboxSyncSession(sandbox, storage, [
        { ...makeTestMountPlan({ storagePrefix: prefix }), mountPath: dir },
      ]);
      await session.pullAll();
      truncateSync(join(dir, "big"), SANDBOX_FALLBACK_MAX_FILE_BYTES + 1);
      rmSync(join(dir, "gone"));
      rmSync(join(dir, "link"));
      symlinkSync("gone", join(dir, "link"));
      expect(await session.pushAll()).toMatchObject({ deletedFiles: 1, skippedFiles: 2 });
      rmSync(dir, { recursive: true });
      expect((await session.pushAll()).deletedFiles).toBe(0);
      expect(deletedKeys).toEqual([`${prefix}/gone`]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("releases the cold lease after failure and never clears a successor's lease", async () => {
    const prefix = "workspaces/retry-cold";
    const key = `ovo:ws:cold:${sha(prefix).slice(0, 24)}`;
    const client = getRedisClient();
    await expect(getOrBuildWorkspaceArchive(prefix, async () => {
      throw new Error("bootstrap failed");
    })).rejects.toThrow("bootstrap failed");
    expect(await client.get(key)).toBeNull();
    await getOrBuildWorkspaceArchive(prefix, async () => {
      expect(await client.get(key)).toBeTruthy();
      await client.set(key, "successor");
    });
    expect(await client.get(key)).toBe("successor");
    await client.del(key);
  });

  it("allows only one simultaneous packer to publish each generation", async () => {
    installArchiveLuaSupport();
    const prefix = "workspaces/racing";
    const plans = [makeTestMountPlan({ storagePrefix: prefix })];
    const { storage, presignPut, presignGet, deletedKeys, store, listCalls } = createFakeStorage({
      initial: { [`${prefix}/one`]: "downloaded" }, presign: true, includeEtagInList: true,
    });
    await Promise.all(["first", "second"].map(async (id) => {
      const { sandbox } = createFakeSandbox({ id });
      expect(await new SandboxSyncSession(sandbox, storage, plans).pullAll()).toMatchObject({ pulledFiles: 1 });
    }));
    expect(listCalls).toEqual([prefix]);
    expect(presignGet.mock.calls.map(([key]) => key)).toEqual([`${prefix}/one`, archiveKeyForGen(prefix, 0)]);
    expect(presignPut).toHaveBeenCalledTimes(1);
    expect(deletedKeys).toEqual([]);
    expect((await getWorkspaceArchivePointer(prefix))?.gen).toBe(0);
    expect(store.has(manifestKeyForGen(prefix, 0))).toBe(true);
  });

  it.each(["write", "cas"])("keeps a newly published same-generation archive after losing the %s race", async (failure) => {
    installArchiveLuaSupport();
    const prefix = "workspaces/winner";
    const manifestKey = manifestKeyForGen(prefix, 0);
    const archiveKey = archiveKeyForGen(prefix, 0);
    const { sandbox } = createFakeSandbox();
    const { storage, write, deletedKeys, store } = createFakeStorage({
      initial: { [`${prefix}/one`]: "downloaded" }, presign: true, includeEtagInList: true,
    });
    storage.write = async (key, data) => {
      await write(key, data);
      // A sibling published after our lease expired, before we could commit.
      store.set(archiveKey, Buffer.from("peer tarball"));
      await setWorkspaceArchivePointer(prefix, { gen: 0, archiveKey, manifestKey }, 0);
      if (failure === "write") throw new Error("lost acknowledgement");
    };
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: prefix })]);
    await session.pullAll();
    expect(deletedKeys).toEqual([]);
    expect(store.has(manifestKey)).toBe(true);
    expect(store.get(archiveKey)?.toString()).toBe("peer tarball");
  });

  it.each(["edit", "delete", "extra", "list-error", "over-budget", "over-bytes"])(
    "rejects an unverified idle snapshot even with a current generation (%s)", async (difference) => {
      installArchiveLuaSupport();
      const prefix = "workspaces/unverified";
      const plans = [makeTestMountPlan({ storagePrefix: prefix })];
      const { fs, sandbox, setScanOverride } = createFakeSandbox();
      const { storage, read, presignGet, presignPut } = createFakeStorage({
        initial: Object.fromEntries(Array.from({ length: difference === "over-budget" ? 21 : 2 },
          (_, i) => [`${prefix}/doc${i}`, "peer"])),
        includeEtagInList: true,
      });
      await new SandboxSyncSession(sandbox, storage, plans).pullAll();
      read.mockClear();
      if (difference === "edit") fs.set("/home/ovo/doc0", Buffer.from("ours"));
      if (difference === "delete") fs.delete("/home/ovo/doc0");
      if (difference === "extra") fs.set("/home/ovo/extra", Buffer.from("ours"));
      if (difference === "list-error") storage.list = async () => { throw new Error("R2 unavailable"); };
      if (difference === "over-bytes") {
        const size = SANDBOX_FALLBACK_MAX_FILE_BYTES + 1;
        storage.list = async () => [{ key: `${prefix}/doc0`, size }];
        setScanOverride((cmd) => cmd.includes("__OVO_SIZES__")
          ? [sha("peer"), String(size), "doc0", ""].join("\0") : null);
      }
      expect(await packDirtyWorkspacesOnIdle(sandbox, { ...storage, presignGet, presignPut }, plans)).toBe(0);
      expect(presignPut).not.toHaveBeenCalled();
      if (difference.startsWith("over-")) expect(read).not.toHaveBeenCalled();
    },
  );

  it("reuses matching ETags from the previous manifest and verifies only changed bytes on idle", async () => {
    installArchiveLuaSupport();
    const prefix = "workspaces/verified";
    const plans = [makeTestMountPlan({ storagePrefix: prefix })];
    const { sandbox } = createFakeSandbox();
    const manifestKey = manifestKeyForGen(prefix, 0);
    const stable = { hash: sha("stable"), size: 6, etag: `etag-${sha("stable").slice(0, 8)}` };
    const { storage, read, presignGet, presignPut, store } = createFakeStorage({
      initial: {
        [`${prefix}/kept`]: "stable", [`${prefix}/new`]: "new",
        [manifestKey]: JSON.stringify({ gen: 0, files: { kept: stable } }),
      },
      includeEtagInList: true,
    });
    await setWorkspaceArchivePointer(prefix, { gen: 0, archiveKey: archiveKeyForGen(prefix, 0), manifestKey }, 0);
    await invalidateWorkspaceArchive(prefix);
    await new SandboxSyncSession(sandbox, storage, plans).pullAll();
    read.mockClear();
    expect(await packDirtyWorkspacesOnIdle(sandbox, { ...storage, presignGet, presignPut }, plans)).toBe(1);
    expect(read.mock.calls).toEqual([[manifestKey], [`${prefix}/new`]]);
    expect(JSON.parse(store.get(manifestKeyForGen(prefix, 1))!.toString())).toMatchObject({
      gen: 1, files: { kept: stable, new: { hash: sha("new"), size: 3 } },
    });
  });

  it("uploads changed files concurrently and re-probes direct transfer after tools are installed", async () => {
    const { store, storage } = makeFakeStorage({});
    let presignAvailable = false;
    const origWrite = storage.write.bind(storage);
    let inFlight = 0;
    let maxInFlight = 0;
    storage.write = async (key, bytes, contentType) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      try {
        return await origWrite(key, bytes, contentType);
      } finally {
        inFlight -= 1;
      }
    };
    (storage as { presignGet?: (k: string) => Promise<string> }).presignGet = async (k) =>
      `https://r2.example/get/${k}`;
    (storage as { presignPut?: (k: string) => Promise<string> }).presignPut = async (k) =>
      `https://r2.example/put/${k}`;

    const { fs, sandbox } = makeFakeSandbox();
    const execOrig = sandbox.exec.bind(sandbox);
    let probeCalls = 0;
    sandbox.exec = async (cmd, opts) => {
      if (cmd.includes("command -v curl")) {
        probeCalls += 1;
        return { exitCode: presignAvailable ? 0 : 127, stdout: "", stderr: "" };
      }
      return execOrig(cmd, opts);
    };

    const plans = resolveSandboxMountPlans([
      {
        id: "p1",
        name: "Default",
        storagePrefix: "users/u1/workspace",
        ownerUserId: "u1",
        role: "admin",
        writable: true,
        isDefault: true,
      },
    ]);
    const session = new SandboxSyncSession(sandbox, storage, plans);
    await session.pullAll();
    expect(probeCalls).toBe(1);
    expect(session.isDirectTransferEnabled).toBe(false);

    for (let i = 0; i < 12; i += 1) {
      fs.set(`/home/ovo/.ovo/skills/s${i}/SKILL.md`, Buffer.from(`skill-${i}`, "utf8"));
    }
    const pushRes = await session.pushAll();
    expect(pushRes.pushedFiles).toBe(12);
    expect(probeCalls).toBe(2);
    expect(maxInFlight).toBeGreaterThan(1);
    expect(store.size).toBe(12);

    // Once curl is installed, the next pushAll() re-probes and enables direct transfer.
    presignAvailable = true;
    await session.pushAll();
    expect(probeCalls).toBe(3);
    expect(session.isDirectTransferEnabled).toBe(true);
  });
});

describe("durable file sync failures", () => {
  it.each(["upload", "quota"])("preserves a rename source after %s failure and completes on retry", async cause => {
    const prefix = "users/u1/workspace";
    let fail = cause === "upload";
    const { store, storage } = createFakeStorage({
      initial: { [prefix + "/a.txt"]: "old" },
      onWrite: () => { if (fail) throw new Error("Failed upload"); },
    });
    const { fs, sandbox } = createFakeSandbox();
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: prefix })]);
    await session.pullAll();
    fs.delete("/home/ovo/a.txt");
    fs.set("/home/ovo/b.txt", Buffer.from("changed"));
    const before = config.workspaceQuotaBytes;
    try {
      if (cause === "quota") Object.defineProperty(config, "workspaceQuotaBytes", { value: 7, configurable: true });
      expect(await session.pushAll()).toMatchObject({ incomplete: true, pushedFiles: 0, deletedFiles: 0 });
      expect(store.get(prefix + "/a.txt")?.toString()).toBe("old");
    } finally { Object.defineProperty(config, "workspaceQuotaBytes", { value: before, configurable: true }); }
    fail = false;
    expect(await session.pushAll()).toMatchObject({ pushedFiles: 1, deletedFiles: 1 });
    expect(store.has(prefix + "/a.txt")).toBe(false);
    expect(store.get(prefix + "/b.txt")?.toString()).toBe("changed");
  });

  it("never publishes an empty baseline or a ready session after a listing failure", async () => {
    const { storage } = createFakeStorage();
    storage.list = async () => { throw new Error("temporary failure"); };
    const { sandbox } = createFakeSandbox();
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: "users/u1/workspace" })]);
    await expect(session.initialize(false)).rejects.toMatchObject({ code: "sync_failed" });
    expect(session.hasPulled).toBe(false);
    expect((await session.pushAll()).deletedFiles).toBe(0);
  });

  it("reports a new oversized file without hashing or deleting its previous remote name", async () => {
    const prefix = "users/u1/workspace";
    const dir = mkdtempSync(join(tmpdir(), "ovo-large-"));
    const { storage, store } = makeFakeStorage({ [prefix + "/previous"]: "prior" });
    try {
      const { sandbox } = createFakeSandbox({ extraExec(cmd) {
        if (!cmd.includes(dir)) return;
        const { status, stdout, stderr } = spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
        return { exitCode: status ?? 1, stdout, stderr };
      } });
      sandbox.writeFile = async (path, data) => writeFileSync(path, data);
      const session = new SandboxSyncSession(sandbox, storage, [{ ...makeTestMountPlan({ storagePrefix: prefix }), mountPath: dir }]);
      await session.pullAll();
      rmSync(join(dir, "previous"));
      writeFileSync(join(dir, "large"), "");
      truncateSync(join(dir, "large"), 101 * 1024 * 1024);
      const saved = await session.pushAll();
      expect(saved).toMatchObject({ incomplete: true, skippedFiles: 1, deletedFiles: 0 });
      expect(saved.warnings.join(" ")).toContain("/large");
      expect(store.get(prefix + "/previous")?.toString()).toBe("prior");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it("uses the cold file limit when deciding whether to refresh a warm computer", async () => {
    const prefix = "users/u1/workspace";
    const { storage } = createFakeStorage();
    const { sandbox } = createFakeSandbox();
    const session = new SandboxSyncSession(sandbox, storage, [makeTestMountPlan({ storagePrefix: prefix })]);
    await session.initialize(false);
    storage.list = async () => Array.from({ length: 10001 }, (_, i) => ({ key: prefix + "/f" + i, size: 1 }));
    await invalidateWorkspaceArchive(prefix);
    expect(await session.refreshFromRemote()).toMatchObject({ incomplete: true, pulledFiles: 0, skippedFiles: 1 });
  });
});
