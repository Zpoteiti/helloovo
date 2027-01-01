// Old folders, new keys and interrupted cutovers against real PostgreSQL, Redis and S3.
import assert from "node:assert/strict";
import { upgradeCloudHomes } from "../apps/server/src/workspaces/upgrade-home.ts";
import { warmRecordsKey } from "../apps/server/src/agent/compute-usage.ts";
import { defaultWorkspacePrefix } from "../apps/server/src/workspaces/default.ts";
import { deleteWorkspaceArchiveCache, getWorkspaceArchiveGen } from "../apps/server/src/agent/workspace-archive-cache.ts";

export async function checkCloudHome({ api, redis, send, personal, content, list, workspaceStorage: storage }) {
  const user = "home-upgrade", root = await personal(user), prefix = defaultWorkspacePrefix(user);
  const name = "skills/legacy", current = ".ovo/skills/legacy";
  const key = rel => prefix + "/" + rel;
  const save = (rel, data) => storage.write(key(rel), data, "application/octet-stream");
  const read = async rel => (await storage.read(key(rel)))?.toString();
  const skills = ["SKILL.md", "templates/report.txt", "scripts/render.py", "assets/logo.png"];
  const data = ["---\nname: Legacy\ndescription: Keep me\n---\nbody", "Report {name}", "print(1)", Buffer.from([0,255,1])];
  for (const [i,file] of skills.entries()) await save(name + "/" + file, data[i]);
  await save("skills/.index.json", "stale");
  await save(".ovo/skills/legacy/SKILL.md", "pre-existing, do not activate");
  await save(".config/settings.ini", "old cloud file");
  await save("Projects/skills/a.txt", "not a skill");
  const [{ id }] = await api.db.insert(api.schema.sharedFolders).values({ workspaceId: root, path: name }).returning();
  await api.db.insert(api.schema.folderEntries).values({ folderId: id, userId: "viewer", path: "my files/project" });
  const query = "SELECT * FROM drizzle.pending_cloud_homes WHERE workspace_id=$1";
  await api.pool.query("INSERT INTO drizzle.pending_cloud_homes (workspace_id) VALUES ($1)", [root]);
  const original = (await api.pool.query(query, [root])).rows[0];
  const check = async () => {};
  await redis.hset(warmRecordsKey, "legacy-test", JSON.stringify({ userId:user }));
  await redis.hset("ovo:sandbox:leases:legacy-test", "live", String(Date.now() + 60000));
  await assert.rejects(upgradeCloudHomes(check), /active cloud sessions/);
  await redis.hdel(warmRecordsKey, "legacy-test");
  await redis.del("ovo:sandbox:leases:legacy-test");
  assert.equal(await read(name + "/SKILL.md"), data[0]);

  const gen = await getWorkspaceArchiveGen(prefix);
  const broken = Object.create(storage);
  broken.delete = async (path, etag) => {
    if (path === key(name + "/SKILL.md")) throw new Error("simulated interruption");
    return storage.delete(path, etag);
  };
  await assert.rejects(upgradeCloudHomes(check, broken), /simulated interruption/);
  assert.equal((await api.pool.query(query, [root])).rows[0].prepared, true);
  assert.equal(await read(name + "/SKILL.md"), data[0]);
  assert.equal(await read(current + "/SKILL.md"), data[0]);
  await save(current + "/SKILL.md", "independent change");
  await assert.rejects(upgradeCloudHomes(check), /collision/);
  assert.equal(await read(name + "/SKILL.md"), data[0]);
  assert.equal(await read(current + "/SKILL.md"), "independent change");
  await save(current + "/SKILL.md", data[0]);
  await upgradeCloudHomes(check);
  assert.equal((await api.pool.query(query, [root])).rows.length, 0);
  assert.ok(await getWorkspaceArchiveGen(prefix) > gen);
  assert.equal(await read(original.recovery + "/ovo/skills/legacy/SKILL.md"), "pre-existing, do not activate");
  assert.equal(await read(original.recovery + "/.config/settings.ini"), "old cloud file");
  assert.equal(await read("Projects/skills/a.txt"), "not a skill");
  assert.deepEqual(await storage.list(key("skills")), []);
  assert.equal(await read(".ovo/skills/.index.json"), undefined);
  for (const [i,file] of skills.entries()) assert.deepEqual(await storage.read(key(current + "/" + file)), Buffer.from(data[i]));
  assert.equal((await api.pool.query("SELECT path FROM shared_folders WHERE id=$1", [id])).rows[0].path, current);
  assert.equal((await api.pool.query("SELECT path FROM folder_entries WHERE folder_id=$1", [id])).rows[0].path, "my files/project");
  assert.deepEqual((await list(user, root, "~/.ovo")).map(e => e.path), [".ovo/skills"]);
  assert.deepEqual((await list(user, root, "/home/ovo/.ovo/skills")).map(e => e.path), [current]);
  for (const path of [".config/key", ".local/bin/tool", ".ovo/settings.json", ".ovo/skills/.index.json", ".ovo/skills/.builtin-manifest.json"]) {
    await send(user, "PUT", content(root, path), "blocked", 400);
    await send(user, "GET", content(root, path), undefined, 400);
  }
  await send(user, "PUT", content(root, "~/skills/notes.md"), "ordinary");
  await upgradeCloudHomes(check);
  assert.equal(await read("skills/notes.md"), "ordinary");
  assert.equal((await send(user, "GET", "skills/legacy")).body.trim(), "body");
  assert.deepEqual((await send(user, "GET", "skills")).custom.map(s => s.id), ["legacy"]);
  assert.equal((await send(user, "GET", content(root, "/home/ovo/skills/notes.md"))).content, "ordinary");
  await deleteWorkspaceArchiveCache(prefix, storage);
  console.log("Home migration, retry, conflict recovery, skill paths, reserved roots and stable folder IDs passed.");
}
