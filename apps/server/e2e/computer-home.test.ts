import { spawn } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, readlink, realpath, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { homePrefix, privateHome, type HomeVersions } from "../src/agent/computer-home.js";
import type { ComputerScope } from "../src/agent/computer-scope.js";
import { BLOCK_BYTES, homeCommand } from "../src/agent/home-script.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import type { WorkspaceStorage } from "../src/storage/index.js";
import { makeTestMountPlan } from "../test/helpers/fake-sandbox.js";
import { createFakeStorage } from "../test/helpers/memory-storage.js";

vi.mock("../src/db/index.js", async () => ({ db: (await import("../test/helpers/mock-db.js")).createSimpleSelectDb(() => [{ storagePrefix: "owned-files" }]) }));

type Version = Parameters<HomeVersions["publish"]>[0];
type HomeSandbox = Pick<SandboxInstance, "id" | "nodeId" | "exec" | "readFile" | "writeFile">;
const TEST_KEY = "0123456789abcdef".repeat(4);
const PY_CMD = /^\/usr\/bin\/python3 -IS - '([A-Za-z0-9+/=]+)' <<'OVO_HOME_PY'\n([\s\S]+)\nOVO_HOME_PY$/;
const RM_CMD = /^\/bin\/rm -rf -- (\/tmp\/\.ovo-home-[0-9a-f-]+)$/;
const TMP_DIR = /^\/tmp\/\.ovo-home-[0-9a-f-]+$/;
const TMP_FILE = /^\/tmp\/\.ovo-home-[0-9a-f-]+\/\d+$/;
const EXPECTED_PY = PY_CMD.exec(homeCommand({ action: "start", dir: "/tmp", tmp: "/tmp/.ovo-home-0", limit: 1 }))?.[2] ?? "";

let seq = 0;
const roots: string[] = [];
const nextId = (p: string) => `${p}-${++seq}`;
const scopeOf = (userId: string, audience: ComputerScope["audience"] = "personal"): ComputerScope => ({
  userId, audience, permissionMode: "build", workspaceId: `ws-${userId}`, workspacePrefix: `users/${userId}/workspace`,
  plans: audience === "group" ? [] : [makeTestMountPlan({ id: `ws-${userId}`, ownerUserId: userId, storagePrefix: `users/${userId}/workspace` })],
});
function memoryVersions(): HomeVersions {
  const map = new Map<string, Version>();
  return {
    read: async (userId) => map.get(userId),
    publish: async (next, expected) => ((map.get(next.userId)?.revision ?? null) !== expected ? false : (map.set(next.userId, next), true)),
  };
}
const runPy = (b64: string, src: string) => new Promise<{ exitCode: number; stdout: string; stderr: string; timedOut: boolean }>((resolve, reject) => {
  const p = spawn("/usr/bin/python3", ["-IS", "-", b64], { cwd: "/", env: { PATH: "/usr/bin:/bin" } });
  const out: Buffer[] = [], err: Buffer[] = [];
  p.stdout.on("data", (c: Buffer) => out.push(c));
  p.stderr.on("data", (c: Buffer) => err.push(c));
  p.on("error", reject);
  p.on("close", (code) => resolve({ exitCode: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut: false }));
  p.stdin.end(src);
});
function fakeSandbox(id: string, nodeId: string, root: string) {
  const exec = vi.fn(async (cmd: string) => {
    const rmMatch = RM_CMD.exec(cmd);
    if (rmMatch?.[1]) { await rm(rmMatch[1], { recursive: true, force: true }); return { exitCode: 0, stdout: "", stderr: "", timedOut: false }; }
    const py = PY_CMD.exec(cmd);
    if (py?.[1] && py[2] === EXPECTED_PY) {
      const cfg = JSON.parse(Buffer.from(py[1], "base64").toString("utf8")) as { dir?: unknown; tmp?: unknown };
      if (cfg.dir === root && typeof cfg.tmp === "string" && TMP_DIR.test(cfg.tmp)) return runPy(py[1], py[2]);
    }
    throw new Error(`Blocked unexpected command: ${cmd.slice(0, 48)}`);
  });
  const stub: HomeSandbox = {
    id, nodeId, exec,
    async readFile(path: string, maxBytes?: number) {
      if (!TMP_FILE.test(path)) throw new Error(`Blocked readFile: ${path}`);
      const buf = await readFile(path);
      if (maxBytes !== undefined && buf.length > maxBytes) throw new Error("Block exceeds maxBytes");
      return buf;
    },
    async writeFile(path: string, data: string | Uint8Array) {
      if (!TMP_FILE.test(path)) throw new Error(`Blocked writeFile: ${path}`);
      await writeFile(path, data);
    },
  };
  return { sandbox: stub as SandboxInstance, exec };
}
async function makeNode(storage: WorkspaceStorage, store: HomeVersions, nodeId: string, limit = BLOCK_BYTES * 2) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "ovo-home-")));
  roots.push(dir);
  const { sandbox, exec } = fakeSandbox(nextId("sb"), nodeId, dir);
  const home = privateHome(storage, { limit, key: TEST_KEY, store, dir });
  if (!home) throw new Error("privateHome disabled");
  if (!home.current || !home.restore || !home.checkpoint) throw new Error("missing home lifecycle");
  return { dir, sandbox, exec, home: { current: home.current, restore: home.restore, checkpoint: home.checkpoint } };
}

afterEach(async () => { await Promise.all(roots.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });

describe("privateHome integration (linux)", () => {
  it("migrates across nodes, preserves safe symlinks & modes, skips unsafe links and caches", async () => {
    const fake = createFakeStorage(), store = memoryVersions(), sc = scopeOf(nextId("u"));
    const [a, b] = await Promise.all([makeNode(fake.storage, store, "node-a"), makeNode(fake.storage, store, "node-b")]);
    await a.home.restore(a.sandbox, sc);
    await Promise.all([".local/bin", ".cache", ".local/links"].map((d) => mkdir(join(a.dir, d), { recursive: true })));
    await writeFile(join(a.dir, ".local/bin/tool"), "#!/bin/sh\necho hi\n");
    await chmod(join(a.dir, ".local/bin/tool"), 0o755);
    await writeFile(join(a.dir, ".cache/skip"), "cache");
    const ephemeral = [".config/gcloud/credentials.db", ".config/gh/hosts.yml", ".aws/credentials", ".ssh/id_ed25519",
      ".git-credentials", ".netrc", ".config/chromium/Profile/Cookies", ".npmrc", ".codex/auth.json", ".local/share/opencode/auth.json"];
    for (const file of ephemeral) {
      await mkdir(join(a.dir, file, ".."), { recursive: true });
      await writeFile(join(a.dir, file), "temporary session");
    }
    await Promise.all([
      symlink("../bin/tool", join(a.dir, ".local/links/tool")), symlink("/usr/bin/python3", join(a.dir, ".local/py")),
      symlink("/etc/passwd", join(a.dir, ".local/escape")), symlink("../../../etc/passwd", join(a.dir, ".local/rel-escape")),
    ]);
    await a.home.checkpoint(a.sandbox, sc);
    await b.home.restore(b.sandbox, sc);
    expect([await readFile(join(b.dir, ".local/bin/tool"), "utf8"), (await stat(join(b.dir, ".local/bin/tool"))).mode & 0o777]).toEqual(["#!/bin/sh\necho hi\n", 0o755]);
    expect([await readlink(join(b.dir, ".local/links/tool")), await readlink(join(b.dir, ".local/py"))]).toEqual(["../bin/tool", "/usr/bin/python3"]);
    for (const p of [".cache/skip", ".local/escape", ".local/rel-escape", ...ephemeral]) await expect(lstat(join(b.dir, p))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("never checkpoints files, skills or private settings a second time", async () => {
    const fake = createFakeStorage(), store = memoryVersions(), sc = scopeOf(nextId("u"));
    const first = await makeNode(fake.storage, store, "source", 32);
    await first.home.restore(first.sandbox, sc);
    await mkdir(join(first.dir, ".ovo/skills/local"), { recursive: true });
    await writeFile(join(first.dir, ".ovo/skills/local/SKILL.md"), "x".repeat(500));
    await writeFile(join(first.dir, ".ovo/settings.json"), "untrusted");
    await writeFile(join(first.dir, "report.md"), "x".repeat(500));
    await first.home.checkpoint(first.sandbox, sc);
    expect(await store.read(sc.userId)).toBeUndefined();
    await mkdir(join(first.dir, ".config"));
    await writeFile(join(first.dir, ".config/example"), "private");
    await first.home.checkpoint(first.sandbox, sc);
    expect((await store.read(sc.userId))?.sizeBytes).toBe(7);
    const cold = await makeNode(fake.storage, store, "cold", 32);
    await cold.home.restore(cold.sandbox, sc);
    expect(await readdir(cold.dir)).toEqual([".config"]);
    expect(await readFile(join(cold.dir, ".config/example"), "utf8")).toBe("private");
  });

  it("keeps old private home files encrypted and away from live packages and user files", async () => {
    const fake = createFakeStorage(), store = memoryVersions(), sc = scopeOf(nextId("u"));
    const first = await makeNode(fake.storage, store, "old");
    await first.home.restore(first.sandbox, sc);
    await mkdir(join(first.dir, ".ovo/skills/legacy"), { recursive: true });
    await writeFile(join(first.dir, ".ovo/skills/legacy/SKILL.md"), "private, not installed");
    await writeFile(join(first.dir, "note"), "private");
    // Reproduce the old collector with a private archive containing these two roots.
    const oldGuest: SandboxInstance = { ...first.sandbox, async exec(cmd, opts) {
      const match = PY_CMD.exec(cmd);
      if (!match) return first.sandbox.exec(cmd, opts);
      const settings = JSON.parse(Buffer.from(match[1]!, "base64").toString());
      if (settings.action !== "pack") throw new Error("Unexpected operation");
      settings.environmentRoots = [".ovo", "note"];
      return runPy(Buffer.from(JSON.stringify(settings)).toString("base64"), EXPECTED_PY);
    } };
    await first.home.checkpoint(oldGuest, sc);
    const before = (await store.read(sc.userId))!;
    const next = await makeNode(fake.storage, store, "new");
    await next.home.restore(next.sandbox, sc);
    const recovered = join(next.dir, ".local/share/ovo/recovered-home");
    expect(await readdir(next.dir)).toEqual([".local"]);
    expect(await readFile(join(recovered, "note"), "utf8")).toBe("private");
    expect(await readFile(join(recovered, ".ovo/skills/legacy/SKILL.md"), "utf8")).toBe("private, not installed");
    await writeFile(join(next.dir, "note"), "new public content");
    await next.home.checkpoint(next.sandbox, sc);
    expect((await store.read(sc.userId))?.sizeBytes).toBe(before.sizeBytes);
  });

  it("restores only program blocks to scheduled tasks and never publishes their private scratch files", async () => {
    const fake = createFakeStorage(), store = memoryVersions(), userId = nextId("u");
    const account = scopeOf(userId), scheduled = scopeOf(userId, "automation");
    const [user, job, fresh] = await Promise.all(["user", "job", "fresh"].map(node => makeNode(fake.storage, store, node)));
    await user.home.restore(user.sandbox, account);
    const programs = [".local/bin/run", ".local/lib/node_modules/example/package.json",
      ".local/lib/python3.14/site-packages/tool/__init__.py"];
    const privateFiles = [".config/auth.json", ".ssh/config", ".local/share/client/state", ".config/.env", ".profile"];
    for (const file of [...programs, ...privateFiles]) {
      await mkdir(join(user.dir, file, ".."), { recursive: true });
      await writeFile(join(user.dir, file), file);
    }
    await user.home.checkpoint(user.sandbox, account);
    const saved = (await store.read(userId))!;
    expect(saved.manifest.toolBlocks).toBeGreaterThan(0);
    expect(saved.manifest.toolBlocks).toBeLessThan(saved.manifest.blocks.length);
    fake.read.mockClear();
    await job.home.restore(job.sandbox, scheduled);
    const transferred = fake.read.mock.calls.map(([key]) => key);
    expect(transferred).toEqual(saved.manifest.blocks.slice(0, saved.manifest.toolBlocks).map(h => homePrefix(userId) + h));
    for (const file of programs) expect(await readFile(join(job.dir, file), "utf8")).toBe(file);
    for (const file of privateFiles) await expect(lstat(join(job.dir, file))).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(join(job.dir, "unattended"), "scratch");
    await job.home.checkpoint(job.sandbox, scheduled);
    expect(await store.read(userId)).toEqual(saved);
    await fresh.home.restore(fresh.sandbox, account);
    for (const file of privateFiles) expect(await readFile(join(fresh.dir, file), "utf8")).toBe(file);
    await expect(lstat(join(fresh.dir, "unattended"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("deduplicates unchanged blocks, skips no-op saves, and cleans up interrupted uploads", async () => {
    let writes = 0, failAt = -1;
    const fake = createFakeStorage({ onWrite: () => { if (++writes === failAt) throw new Error("upload broken"); } });
    const store = memoryVersions(), u = nextId("u"), sc = scopeOf(u);
    const [a, b] = await Promise.all([makeNode(fake.storage, store, "node-a"), makeNode(fake.storage, store, "node-b")]);
    await a.home.restore(a.sandbox, sc);
    await mkdir(join(a.dir, ".config"));
    await Promise.all([writeFile(join(a.dir, ".config/a.bin"), Buffer.alloc(BLOCK_BYTES, 7)), writeFile(join(a.dir, ".config/z.txt"), "v1")]);
    await a.home.checkpoint(a.sandbox, sc);
    const v1 = await store.read(u);
    expect([v1?.manifest.blocks.length, fake.writtenKeys.length]).toEqual([2, 2]);
    await a.home.checkpoint(a.sandbox, sc);
    expect(fake.writtenKeys).toHaveLength(2);
    await writeFile(join(a.dir, ".config/z.txt"), "v2-updated");
    await a.home.checkpoint(a.sandbox, sc);
    const v2 = await store.read(u);
    expect([v2?.manifest.blocks[0], fake.writtenKeys.length]).toEqual([v1?.manifest.blocks[0], 3]);
    expect(v2?.manifest.prior?.revision).toBe(v1?.revision);
    expect(fake.store.has(homePrefix(u) + v1?.manifest.blocks[1])).toBe(true);
    await Promise.all([writeFile(join(a.dir, ".config/a.bin"), Buffer.alloc(BLOCK_BYTES, 9)), writeFile(join(a.dir, ".config/z.txt"), "v3-interrupted")]);
    failAt = writes + 2;
    await expect(a.home.checkpoint(a.sandbox, sc)).rejects.toThrow("upload broken");
    expect([(await store.read(u))?.revision, fake.store.size]).toEqual([v2?.revision, 4]);
    await b.home.restore(b.sandbox, sc);
    expect([(await stat(join(b.dir, ".config/a.bin"))).size, await readFile(join(b.dir, ".config/z.txt"), "utf8")]).toEqual([BLOCK_BYTES, "v2-updated"]);
    failAt = -1;
    await Promise.all([rm(join(a.dir, ".config/a.bin")), writeFile(join(a.dir, ".config/z.txt"), "v4-clean")]);
    await a.home.checkpoint(a.sandbox, sc);
    expect(fake.deletedKeys).toContain(homePrefix(u) + v1?.manifest.blocks[1]);
    expect(fake.store.size).toBe(3);
  });

  it("reserves space for the owner’s files and keeps a working checkpoint when software no longer fits", async () => {
    const fake = createFakeStorage({ initial: { "owned-files/notes.txt": "a".repeat(1000) } });
    const store = memoryVersions(), sc = scopeOf(nextId("u"));
    const a = await makeNode(fake.storage, store, "node-a", 1024);
    await a.home.restore(a.sandbox, sc);
    await writeFile(join(a.dir, ".profile"), "a".repeat(24));
    await a.home.checkpoint(a.sandbox, sc);
    const published = await store.read(sc.userId);
    expect(published?.sizeBytes).toBe(24);
    await writeFile(join(a.dir, ".profile"), "b".repeat(25));
    await expect(a.home.checkpoint(a.sandbox, sc)).rejects.toMatchObject({ code: "home_quota" });
    expect(await store.read(sc.userId)).toEqual(published);
    await fake.storage.delete("owned-files/notes.txt");
    await a.home.checkpoint(a.sandbox, sc);
    expect((await store.read(sc.userId))?.sizeBytes).toBe(25);
  });

  it("rejects stale writes, enforces quota, and isolates owners and group audiences", async () => {
    const fake = createFakeStorage(), store = memoryVersions(), u1 = nextId("u"), u2 = nextId("u"), sc1 = scopeOf(u1), sc2 = scopeOf(u2);
    const [a, b, c, d] = await Promise.all([makeNode(fake.storage, store, "node-a", 1024), makeNode(fake.storage, store, "node-b", 1024),
      makeNode(fake.storage, store, "node-c", 1024), makeNode(fake.storage, store, "node-d", 4)]);
    await a.home.restore(a.sandbox, sc1);
    await writeFile(join(a.dir, ".profile"), Buffer.alloc(2048, 1));
    await expect(a.home.checkpoint(a.sandbox, sc1)).rejects.toMatchObject({ code: "home_quota" });
    expect(await store.read(u1)).toBeUndefined();
    await writeFile(join(a.dir, ".profile"), "v1");
    await a.home.checkpoint(a.sandbox, sc1);
    await b.home.restore(b.sandbox, sc1);
    await writeFile(join(a.dir, ".profile"), "v2-node-a");
    await a.home.checkpoint(a.sandbox, sc1);
    const revA = (await store.read(u1))?.revision;
    expect(await a.home.current(a.sandbox, sc1)).toBe(true);
    expect(await b.home.current(b.sandbox, sc1)).toBe(false);
    await b.home.checkpoint(b.sandbox, sc1);
    expect(await b.home.current(b.sandbox, sc1)).toBe(false);
    await writeFile(join(b.dir, ".profile"), "v2-stale-node-b");
    await expect(b.home.checkpoint(b.sandbox, sc1)).rejects.toMatchObject({ code: "home_conflict" });
    expect((await store.read(u1))?.revision).toBe(revA);
    await c.home.restore(c.sandbox, scopeOf(u1, "group"));
    expect(c.exec).not.toHaveBeenCalled();
    await expect(c.home.checkpoint(c.sandbox, sc1)).rejects.toMatchObject({ code: "home_conflict" });
    await expect(d.home.restore(d.sandbox, sc1)).rejects.toMatchObject({ code: "home_quota" });
    expect([...fake.store.keys()].every((k) => k.startsWith(homePrefix(u1)))).toBe(true);
    await c.home.restore(c.sandbox, sc2);
    expect(await readdir(c.dir)).toEqual([]);
    const vAlice = await store.read(u1), hash = vAlice?.manifest.blocks[0], blob = hash ? fake.store.get(homePrefix(u1) + hash) : undefined;
    if (!vAlice || !hash || !blob) throw new Error("missing alice snapshot");
    fake.store.set(homePrefix(u2) + hash, blob);
    expect(await store.publish({ ...vAlice, userId: u2, revision: "stolen" }, null)).toBe(true);
    await expect(c.home.restore(c.sandbox, sc2)).rejects.toThrow();
    await expect(lstat(join(c.dir, ".profile"))).rejects.toMatchObject({ code: "ENOENT" });
  });
  it("defends publication against revocation, restored timestamps and changed base defaults", async () => {
    const fake = createFakeStorage(), store = memoryVersions(), sc = scopeOf(nextId("u"));
    const a = await makeNode(fake.storage, store, "node-a");
    const b = await makeNode(fake.storage, store, "node-b");
    await a.home.restore(a.sandbox, sc);
    const file = join(a.dir, ".profile");
    const when = new Date("2020-01-01T12:00:00Z");
    await writeFile(file, "before");
    await utimes(file, when, when);
    await a.home.checkpoint(a.sandbox, sc);
    const before = await store.read(sc.userId);
    await writeFile(file, "change");
    await utimes(file, when, when);
    const revoke = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("retired"));
    await expect(a.home.checkpoint(a.sandbox, sc, revoke)).rejects.toThrow("retired");
    expect((await store.read(sc.userId))?.revision).toBe(before?.revision);
    await a.home.checkpoint(a.sandbox, sc);
    expect((await store.read(sc.userId))?.revision).not.toBe(before?.revision);
    await writeFile(join(b.dir, ".profile"), "image default");
    await b.home.restore(b.sandbox, sc);
    expect(await readFile(join(b.dir, ".profile"), "utf8")).toBe("change");
  });
});
