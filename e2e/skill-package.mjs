// Runs against the isolated folder fixture with cloud compute disabled.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { relaySharedArchive } from "../apps/server/src/agent/shared-archive.ts";
import { clearSkillsCacheForTests } from "../apps/server/src/skills/registry.ts";
import { defaultWorkspacePrefix } from "../apps/server/src/workspaces/default.ts";

export async function checkSkillPackage({ dir, send, personal, content, workspaceStorage }) {
  const user = "outsider", workspace = await personal(user), prefix = defaultWorkspacePrefix(user);
  const repo = join(dir, "source"), checkout = join(dir, "checkout"), cold = join(dir, "restored");
  const skill = ".ovo/skills/report", endpoint = "skills/report";
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args) => execFileSync("git", args, { cwd: dir, env });
  git("init", "-q", repo);
  const files = new Map([
    ["scripts/render.mjs", 'import { readFileSync } from "node:fs";\n' +
      'const file = path => readFileSync(new URL("../" + path, import.meta.url));\n' +
      'console.log(file("templates/report.txt").toString().replace("{data}", file("assets/logo.bin").toString("hex")));'],
    ["templates/report.txt", "Result {data}"],
    ["assets/logo.bin", Buffer.from([0, 0xff, 0x80, 7])],
    ["references/usage.md", "Use the bundled template."],
    ["SKILL.md", "---\nname: Report\ndescription: Prepare a report\n---\nRun scripts/render.mjs."],
  ]);
  for (const [path, data] of files) {
    const target = join(repo, skill, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, data);
  }
  await writeFile(join(repo, "README.md"), "Unrelated repository content");
  git("-C", repo, "add", ".");
  git("-C", repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@users.noreply.github.com", "commit", "-qm", "fixture");
  git("clone", "-q", "--depth=1", pathToFileURL(repo).href, checkout);
  const custom = async () => (await send(user, "GET", "skills")).custom;
  assert.deepEqual(await custom(), []);
  for (const path of files.keys()) {
    await send(user, "PUT", content(workspace, skill + "/" + path), await readFile(join(checkout, skill, path)));
  }
  clearSkillsCacheForTests();
  const [report] = await custom();
  assert.equal(report.path, ".ovo/skills/report/SKILL.md");
  assert.equal(report.supportingFileCount, 4);
  assert.deepEqual(report.supportingFiles, [...files.keys()].slice(0, -1).sort());
  await send("viewer", "GET", endpoint, undefined, 404);
  await send(user, "PATCH", endpoint, { description: "New description" });
  assert.equal((await custom())[0].description, "New description");

  // Reconstruct the cold mount only from object storage. Run the fixture's
  // known script after verifying every restored byte of its code and data.
  await mkdir(cold);
  assert.ok(await relaySharedArchive(workspaceStorage, prefix, {
    remaining: 1024 * 1024, limit: 10000, allowed: path => path !== ".ovo/skills/.index.json",
  }, async ({ data }) => {
    execFileSync("tar", ["-xzf", "-", "-C", cold, "--no-same-owner"], { input: data, env });
  }));
  for (const [path, data] of files) {
    if (path !== "SKILL.md") assert.deepEqual(await readFile(join(cold, skill, path)), Buffer.from(data));
  }
  assert.equal(execFileSync(process.execPath, [join(cold, skill, "scripts/render.mjs")],
    { cwd: cold, env, encoding: "utf8" }).trim(), "Result 00ff8007");
  await send(user, "DELETE", endpoint);
  assert.deepEqual(await custom(), []);
  assert.deepEqual(await workspaceStorage.list(prefix + "/" + skill), []);
  console.log("Local Git skill, offline discovery, binary assets, cold restore and uninstall passed.");
}
