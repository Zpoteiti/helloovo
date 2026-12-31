import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, expect, it } from "vitest";
import { applyLayout, layoutEntries } from "../src/agent/sandbox-layout.js";
import { reconcileWarmFile } from "../src/agent/sandbox-patch.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import { createFakeSandbox, makeTestMountPlan } from "../test/helpers/fake-sandbox.js";
import { sha256Hex } from "../test/helpers/memory-storage.js";

const execute = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true }))); });

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "ovo-layout-"));
  roots.push(root);
  const local = (guestPath: string) => join(root, guestPath);
  await mkdir(local("/tmp"));
  const sandbox: SandboxInstance = {
    ...createFakeSandbox({ id: "fixture" }),
    async writeFile(path, data) { await writeFile(local(path), data); },
    async exec(command) {
      // Only the static guest program is executed. Translate its encoded mount
      // and staging paths into this fixture's disposable directory first.
      const args = command.split(" ").at(-1)!;
      const script = command.slice(0, -args.length);
      expect(script.startsWith("/usr/bin/python3 -IS -c '")).toBe(true);
      const parsed = JSON.parse(Buffer.from(args, "base64").toString()) as unknown[];
      if (script.includes("# ovo-folder-layout")) {
        for (const row of parsed as Array<[string, string, string | null]>) {
          row[0] = local(row[0]);
          if (row[2]) row[2] = local(row[2]);
        }
      } else {
        expect(script).toContain("# ovo-safe-reconcile");
        parsed[0] = local(String(parsed[0]));
        if (parsed[3]) parsed[3] = local(String(parsed[3]));
      }
      const data = Buffer.from(JSON.stringify(parsed)).toString("base64");
      try {
        const { stdout, stderr } = await execute("/bin/sh", ["-c", script + data], { cwd: root, env: { LANG: "C.UTF-8" } });
        return { stdout, stderr, exitCode: 0 };
      } catch (error) {
        if (!error || typeof error !== "object" || !("code" in error) || typeof error.code !== "number") throw error;
        return { stdout: "", stderr: "guest refused operation", exitCode: error.code };
      }
    },
  };
  return { sandbox, local };
}

const home = "/workspaces/default";
const target = "/workspaces/design";
const plans = [
  makeTestMountPlan({ id: "home", ownerUserId: "bob", storagePrefix: "users/bob/workspace" }),
  { ...makeTestMountPlan({ id: "fld_a", ownerUserId: "alice", storagePrefix: "users/alice/workspace/private/design" }),
    mountPath: target, isDefault: false, folder: { entryPath: "客户/素材", version: "v" } },
];
const entries = layoutEntries(plans, [
  { owner: "alice", prefix: "users/alice/workspace", path: "private/design/Drafts here" },
  { owner: "alice", prefix: "users/alice/workspace", path: "private/design-secret" },
  { owner: "bob", prefix: "users/bob/workspace", path: "My empty folder" },
]);

it("projects only a granted subtree and preserves the recipient's empty folders", async () => {
  const { sandbox, local } = await fixture();
  expect(JSON.stringify(entries)).not.toMatch(/private|secret/);
  await applyLayout(sandbox, entries);
  await applyLayout(sandbox, entries);
  expect(await realpath(local(home + "/客户/素材"))).toBe(local(target));
  expect((await lstat(local(home + "/My empty folder"))).isDirectory()).toBe(true);
  await writeFile(local(home + "/客户/素材/Drafts here/edited"), "hello");
  expect(await readFile(local(target + "/Drafts here/edited"), "utf8")).toBe("hello");
  expect((await execute("find", [local(home), "-type", "f"])).stdout).toBe("");
});

it("refuses to replace files and never descends through an intervening link", async () => {
  const { sandbox, local } = await fixture();
  await mkdir(local(home + "/客户"), { recursive: true });
  await writeFile(local(home + "/客户/素材"), "user data");
  await expect(applyLayout(sandbox, entries)).rejects.toThrow("conflicting");
  expect(await readFile(local(home + "/客户/素材"), "utf8")).toBe("user data");
  await rm(local(home + "/客户"), { recursive: true });
  await symlink(local("/tmp"), local(home + "/客户"));
  await expect(applyLayout(sandbox, entries)).rejects.toThrow("conflicting");
  expect(await readdir(local("/tmp"))).toEqual([]);
});

it("updates a warm file only against its original hash and rejects staged tampering and symlink parents", async () => {
  const { sandbox, local } = await fixture();
  await mkdir(local(home), { recursive: true });
  const file = local(home + "/file");
  const patch = (previous?: string, value?: string, mount = home) =>
    reconcileWarmFile(sandbox, mount, "file", previous, value !== undefined ? Buffer.from(value) : undefined);
  expect(await patch(undefined, "first")).toBe(true);
  expect(await patch(undefined, "other")).toBe(false);
  expect(await patch(sha256Hex("first"), "saved")).toBe(true);
  expect(await patch(sha256Hex("first"))).toBe(false);
  expect(await readFile(file, "utf8")).toBe("saved");
  const hijacked = { ...sandbox, writeFile: (path: string) => writeFile(local(path), "wrong data") };
  expect(await reconcileWarmFile(hijacked, home, "file", sha256Hex("saved"), Buffer.from("new"))).toBe(false);
  expect(await readFile(file, "utf8")).toBe("saved");
  expect(await patch(sha256Hex("saved"))).toBe(true);
  await symlink(local("/tmp"), local(home + "/link"));
  expect(await patch(undefined, "blocked", home + "/link")).toBe(false);
  expect(await readdir(local("/tmp"))).toEqual([]);
  await unlink(local(home + "/link"));
  expect(await readdir(local(home))).toEqual([]);
});
