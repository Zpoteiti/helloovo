// Opt-in local integration. See docs/FOLDER_SHARING.md for dependencies and fixture input.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Redis } from "ioredis";
import pg from "pg";
import { CreateBucketCommand, DeleteBucketCommand, DeleteObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";

const file = process.argv[2];
assert(file, "Pass the local fixture JSON as the only argument");
const cfg = JSON.parse(await readFile(file, "utf8"));
const pgUrl = new URL(cfg.DATABASE_URL);
assert(["postgres:", "postgresql:"].includes(pgUrl.protocol) && pgUrl.hostname === "127.0.0.1" && !pgUrl.search);
const endpoint = new URL(cfg.S3_ENDPOINT);
assert(endpoint.hostname === "127.0.0.1" && endpoint.protocol === "http:" && !endpoint.search);
const suffix = randomUUID().replaceAll("-", "");
const database = "ovo_folder_" + suffix;
const Bucket = "ovo-folder-" + suffix;
const admin = new pg.Client({ connectionString: pgUrl.href });
pgUrl.pathname = "/" + database;
Object.assign(process.env, {
  NODE_ENV: "test", OVO_ENCRYPTION_KEY: randomUUID().replaceAll("-", "").repeat(2),
  OVO_OPENSANDBOX_NODES: "", OVO_FREE_MODELS: "", LANGFUSE_PUBLIC_KEY: "", LANGFUSE_SECRET_KEY: "",
  DATABASE_URL: pgUrl.href, BETTER_AUTH_SECRET: randomUUID(), OVO_COMPUTER_DISK_MB: "1",
  S3_BUCKET: Bucket, S3_FORCE_PATH_STYLE: "true", S3_ENDPOINT: endpoint.origin,
  S3_ACCESS_KEY_ID: cfg.S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY: cfg.S3_SECRET_ACCESS_KEY,
  S3_REGION: cfg.S3_REGION ?? "us-east-1",
});
const s3 = new S3Client({
  region: process.env.S3_REGION, endpoint: endpoint.origin, forcePathStyle: true,
  credentials: { accessKeyId: cfg.S3_ACCESS_KEY_ID, secretAccessKey: cfg.S3_SECRET_ACCESS_KEY },
});
const dir = await mkdtemp(join(tmpdir(), "ovo-folders-"));
const path = join(dir, "redis.sock");
const redisServer = spawn("redis-server", [
  "--dir", dir, "--save", "", "--appendonly", "no", "--port", "0", "--unixsocket", path, "--unixsocketperm", "700",
], { stdio: "ignore" });
const redis = new Redis({ path, lazyConnect: true, retryStrategy: () => null });
let hasDatabase = false, hasBucket = false, closeDb;
try {
  const failed = new Promise((_, reject) => redisServer.once("error", reject));
  for (let i = 0; i < 100 && !await stat(path).catch(() => null); i++) await Promise.race([failed, delay(25)]);
  await redis.connect();
  await admin.connect();
  await admin.query("CREATE DATABASE " + database);
  hasDatabase = true;
  await s3.send(new CreateBucketCommand({ Bucket }));
  hasBucket = true;
  const api = await import("../apps/server/src/db/index.ts");
  closeDb = api.closeDb;
  const { db, schema } = api;
  const { runMigrations } = await import("../apps/server/src/db/migrate.ts");
  await runMigrations();
  const { setRedisClientsForTests } = await import("../apps/server/src/infra/redis.ts");
  setRedisClientsForTests(redis, null);
  const { app } = await import("../apps/server/src/app.ts");
  const { callSelfConfigTool } = await import("../apps/server/src/agent/self-tools.ts");
  const { listAccessibleFoldersForUser } = await import("../apps/server/src/security/access.ts");
  const { assertFolderAccess, assertFolderWrite } = await import("../apps/server/src/workspaces/folder-access.ts");
  const { workspaceStorage } = await import("../apps/server/src/storage/index.ts");
  const { getUserWorkspaceUsage } = await import("../apps/server/src/storage/quota.ts");

  const users = ["owner", "editor", "viewer", "outsider", "home-upgrade"];
  const keys = new Map(users.map((id) => [id, randomUUID()]));
  await db.insert(schema.users).values(users.map((id) => ({ id, name: id, email: id + "@example.invalid" })));
  await db.insert(schema.apiKeys).values([...keys].map(([userId, token]) => ({
    userId, name: "fixture", keyPrefix: token.slice(0, 6), keyHash: createHash("sha256").update(token).digest("hex"),
  })));
  await db.insert(schema.organizations).values({ id: "team", name: "Team", slug: "team" });
  await db.insert(schema.members).values(users.slice(0, 3).map((userId) =>
    ({ organizationId: "team", userId, role: userId === "owner" ? "owner" : "member" })));
  await db.insert(schema.orgGroups).values({ id: "design", orgId: "team", name: "Design" });
  await db.insert(schema.orgGroupMembers).values({ groupId: "design", userId: "editor" });

  const send = async (user, method, url, body, expected = 200, extra = {}) => {
    const json = body && typeof body === "object" && !Buffer.isBuffer(body);
    const res = await app.request("/api/" + url, {
      method, headers: { authorization: "Bearer " + keys.get(user), ...(json && { "content-type": "application/json" }), ...extra },
      body: json ? JSON.stringify(body) : body,
    });
    if (expected === null) return res.status;
    const text = await res.text();
    assert.equal(res.status, expected, user + " " + method + " " + url + ": " + res.status + " " + text.slice(0, 170));
    return res.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : text;
  };
  const memory = (method = "GET", suffix = "", body, code = 200) => send("owner", method, "me/memory" + suffix, body, code);
  const original = await memory();
  const soul = await memory("PUT", "/soul", { content: "Custom voice" });
  const first = await memory("PUT", "/memory", { content: "Original notes" });
  assert.equal(first.version, soul.version);
  await memory("PUT", "/memory", { content: "Changed notes" });
  await memory("POST", "/rollback", { doc: "soul", version: first.version }, 400);
  await memory("POST", "/rollback", { version: first.version }, 400);
  const saved = await memory();
  assert.equal(saved.memory.content, "Changed notes");
  assert(saved.versions.every(v => v.docKey === "MEMORY.md"));
  assert(saved.versions.some(v => v.version === original.memory.version));
  await memory("POST", "/rollback", { doc: "memory", version: first.version });
  const restored = await memory();
  assert.equal(restored.memory.content, "Original notes");
  assert.equal(restored.soul.content, "Custom voice");
  assert.equal(restored.soul.version, soul.version);
  assert.equal(restored.memory.version, saved.memory.version + 1);
  console.log("Memory-only rollback preserved the independent Soul document.");
  const workspaces = async (user) => (await send(user, "GET", "workspaces")).workspaces;
  const personal = async (user) => (await workspaces(user)).find((w) => w.isDefault).id;
  const list = async (user, id, path = "") => (await send(user, "GET", "workspaces/" + id + "/files?path=" + encodeURIComponent(path))).entries;
  const content = (id, path) => "workspaces/" + id + "/files/content?path=" + encodeURIComponent(path);
  const root = await personal("owner"), recipient = await personal("editor");
  const ensure = (user, id, path, code = 200) => send(user, "POST", "workspaces/" + id + "/folders", { path }, code);
  const emptyHome = "users/editor/workspace/.ovo/skills";
  assert.equal((await workspaceStorage.list(emptyHome)).length, 0);
  assert.deepEqual(await send("editor", "GET", "skills"), { builtin: [], custom: [], skills: [] });
  assert.equal((await workspaceStorage.list(emptyHome)).length, 0);
  const source = "private-parent/设计 稿";
  const child = "含 空格/100%2F +é#?.txt";
  const { id } = await ensure("owner", root, source);
  assert.equal((await ensure("owner", root, source)).id, id);
  assert.deepEqual((await list("owner", root)).map(item => item.name), [".ovo", "private-parent"]);
  const share = (shares, code = 200) => send("owner", "PUT", "shares/folder/" + id, { shares }, code);
  const grant = (targetType, targetId, role) => ({ targetType, targetId, role });
  const direct = grant("user", "editor", "editor");
  const org = grant("org", "team", "viewer");
  const group = grant("org_group", "design", "editor");
  await share([grant("user", "outsider", "viewer")], 403);
  await share([{ ...direct, role: "admin" }], 400);
  await send("owner", "PUT", "shares/workspace/" + root, { shares: [direct] }, 400);
  await send("owner", "PUT", content(root, "private-parent/other.txt"), "keep private");
  await send("owner", "PUT", content(root, source + "/" + child), "source");
  await share([org, direct, group]);
  await send("owner", "PUT", "shares/folder/" + id, { shares: [] }, 412, { "If-None-Match": "*" });
  const incoming = (await workspaces("editor")).find((w) => w.id === id);
  assert(incoming.folder && !incoming.readOnly && !incoming.shareable);
  assert(!JSON.stringify(incoming).includes("private-parent"));
  assert.equal((await workspaces("viewer")).find((w) => w.id === id).readOnly, true);
  assert.equal((await workspaces("outsider")).some((w) => w.id === id), false);
  assert.equal((await list("editor", id))[0].name, "含 空格");
  assert(!JSON.stringify(await list("editor", id)).includes("private-parent"));
  await send("editor", "GET", content(id, "../other.txt"), undefined, 400);
  await send("viewer", "PUT", content(id, child), "denied", 403);
  await send("editor", "POST", "workspaces/" + id + "/files/presign", { path: child, confirmed: true }, 403);
  await send("editor", "PUT", "shares/folder/" + id, { shares: [] }, 403);
  const entry = (path, code = 200) => send("editor", "PUT", "folders/" + id + "/entry", { path }, code);
  await entry("客户/素材");
  assert.deepEqual((await list("editor", recipient)).map(item => item.name), [".ovo", "客户"]);
  assert.equal((await list("editor", recipient, "客户"))[0].folderId, id);
  const linked = await send("editor", "GET", content(recipient, "客户/素材/" + child));
  assert.equal(linked.content, "source");
  assert.ok(linked.etag);
  const result = await send("editor", "PUT", content(recipient, "客户/素材/" + child), "edit", 200, { "If-Match": linked.etag });
  assert(!JSON.stringify(result).includes("private-parent"));
  await send("editor", "DELETE", "workspaces/" + id + "/files?path=" + encodeURIComponent(child),
    undefined, 412, { "If-Match": '"' + linked.etag + '"' });
  await send("owner", "PUT", content(root, source + "/" + child), "stale", 412, { "If-Match": linked.etag });
  assert.equal((await send("owner", "GET", content(root, source + "/" + child))).content, "edit");
  assert.equal((await getUserWorkspaceUsage("editor", workspaceStorage)).usedBytes, 0);
  assert.equal((await getUserWorkspaceUsage("owner", workspaceStorage)).usedBytes, 16);
  await ensure("editor", recipient, "客户/素材/illegal", 409);
  await ensure("viewer", id, "Blocked", 403);
  const created = await ensure("editor", id, "Empty");
  assert.equal(created.path, "Empty");
  assert(!JSON.stringify(created).includes("private-parent"));
  assert((await list("owner", root, source)).some(row => row.name === "Empty"));
  assert((await list("viewer", id)).some(row => row.name === "Empty"));
  await send("editor", "PUT", "shares/folder/" + created.id, { shares: [] }, 403);
  const outer = await ensure("editor", recipient, "客户");
  await send("editor", "PUT", "shares/folder/" + outer.id, { shares: [grant("user", "viewer", "editor")] });
  assert.deepEqual(await list("viewer", outer.id), []);
  await send("viewer", "PUT", content(outer.id, "素材/a.txt"), "forbidden", 409);
  await send("editor", "PUT", content(recipient, "客户"), "overwrite", 409);
  await send("editor", "PUT", content(recipient, "taken/path.txt"), "busy");
  await entry("taken", 409);
  await entry("taken/path.txt/link", 409);
  await entry("new/name");
  await entry(null);
  assert.equal((await send("editor", "GET", content(id, child))).content, "edit");
  await entry("客户/素材");
  const renamed = "other parent/草稿%2F";
  assert.equal((await send("owner", "PATCH", "workspaces/" + root + "/folders", { path: source, to: renamed })).id, id);
  assert.equal((await send("editor", "GET", content(id, child))).content, "edit");
  assert.equal((await send("editor", "GET", "attachments/raw?key=" + encodeURIComponent("folders/" + id + "/" + child))), "edit");
  await send("owner", "GET", content(root, source + "/" + child), undefined, 404);
  console.log("Sharing, scope, alias routing, hidden ancestors, ETags, quota ownership and Unicode rename passed.");

  const [before] = await listAccessibleFoldersForUser("editor");
  const stale = { ...before, workspaceId: before.id };
  await share([org, group]);
  await assertFolderWrite("editor", stale, child);
  await send("owner", "DELETE", "organizations/team/groups/design/members/editor");
  await assert.rejects(assertFolderWrite("editor", stale, child), /access changed/);
  await send("editor", "PUT", content(id, child), "forbidden", 403);
  await share([direct, org]);
  await assert.rejects(assertFolderWrite("editor", stale, child), /access changed/);
  const [fresh] = await listAccessibleFoldersForUser("editor");
  await assertFolderWrite("editor", { ...fresh, workspaceId: fresh.id }, child);
  await share([]);
  assert.equal((await workspaces("editor")).some((w) => w.id === id), false);
  assert.deepEqual(await list("editor", recipient, "客户"), []);
  await send("editor", "GET", content(id, child), undefined, 404);
  await share([direct]);
  await assert.rejects(assertFolderWrite("editor", { ...fresh, workspaceId: fresh.id }, child), /access changed/);
  const started = Promise.withResolvers(), resume = Promise.withResolvers();
  const pending = app.request(new Request("http://localhost/api/" + content(id, "delayed.txt"), {
    method: "PUT", headers: { authorization: "Bearer " + keys.get("editor") }, duplex: "half",
    body: new ReadableStream({
      async pull(controller) {
        started.resolve();
        await resume.promise;
        controller.enqueue(new TextEncoder().encode("unpublished"));
        controller.close();
      },
    }, { highWaterMark: 0 }),
  }));
  await Promise.race([started.promise, delay(15_000, "timeout", { ref: false }).then(() => assert.fail("Upload did not start"))]);
  try {
    await share([]);
    await share([direct]);
  } finally { resume.resolve(); }
  assert.equal((await pending).status, 403);
  await send("owner", "GET", content(root, renamed + "/delayed.txt"), undefined, 404);
  const big = Buffer.alloc(700 * 1024, 0x33);
  const race = await Promise.all([
    send("owner", "PUT", content(root, "a.bin"), big, null),
    send("editor", "PUT", content(id, "b.bin"), big, null),
  ]);
  assert.deepEqual(race.sort(), [200, 413]);
  const raceFile = await Promise.all(["A", "B"].map((value) =>
    send("editor", "PUT", content(id, "new.txt"), value, null, { "If-None-Match": "*" })));
  assert.deepEqual(raceFile.sort(), [200, 412]);
  console.log("Overlapping grants, in-flight revoke/regrant fencing, competing writes and owner quota race passed.");

  const tool = async (userId, name, args) => {
    const result = await callSelfConfigTool(userId, name, args);
    assert.equal(result.ok, true, name + ": " + result.error?.message);
    return result;
  };
  const execFolder = (args) => tool("owner", "ovo_folder", { workspaceId: root, ...args });
  const registry = await import("../apps/server/src/agent/sandbox-registry.ts");
  const evicted = [];
  const register = (runId, userId, mount) => registry.registerActiveSandbox({
    runId, userId, mountedWorkspaceIds: new Set([mount]), evict: async () => { evicted.push(runId); },
  });
  register("personal-shell", "owner", root);
  const privateDir = await execFolder({ action: "create", path: "Projects" });
  assert.equal((await execFolder({ action: "move", path: "Projects", to: "Renamed projects" })).folderId, privateDir.folderId);
  assert.deepEqual(evicted, []);
  const { executeFileTransfer } = await import("../apps/server/src/agent/file-transfer.ts");
  const move = (from, to) => executeFileTransfer({
    userId: "owner", workspaceId: root, workspacePrefix: "users/owner/workspace", storage: workspaceStorage, runId: randomUUID(),
  }, { mode: "move", src_device: "cloud", src_path: from, dst_device: "cloud", dst_path: to });
  assert.equal((await move("~/Renamed projects", "/home/ovo/Empty")).transferredFiles, 0);
  assert.equal((await ensure("owner", root, "~/Empty")).id, privateDir.folderId);
  assert.equal((await execFolder({ action: "create", path: "/home/ovo/Empty" })).folderId, privateDir.folderId);
  await send("owner", "PUT", content(root, "~/Empty/.ovo/notes..md"), "canary");
  const moved = await move("Empty", "~/Projects");
  assert.equal(moved.transferredFiles, 1);
  assert.equal(moved.transferredBytes, 6);
  const readMoved = await send("owner", "GET", content(root, "/home/ovo/Projects/.ovo/notes..md"));
  assert.equal(readMoved.content, "canary");
  assert.equal(readMoved.path, "Projects/.ovo/notes..md");
  assert.equal((await ensure("owner", root, "Projects")).id, privateDir.folderId);
  await send("owner", "GET", content(root, "/tmp/a"), undefined, 400);
  assert.deepEqual(evicted, []);
  const newly = await execFolder({ action: "create", path: "new folder" });
  const items = await tool("owner", "ovo_workspace_list", {});
  assert(items.ownedFolders.some((r) => r.id === newly.folderId));
  const editGrant = (args) => tool("owner", "ovo_workspace_share", { workspaceId: newly.folderId, ...args });
  await Promise.all([
    editGrant({ action: "upsert", targetType: "user", targetEmail: "editor@example.invalid", role: "editor" }),
    editGrant({ action: "upsert", ...org }),
  ]);
  const grants = async () => (await tool("owner", "ovo_workspace_shares_list", { workspaceId: newly.folderId })).shares;
  assert.equal((await grants()).length, 2);
  await tool("editor", "ovo_folder", { action: "place", folderId: newly.folderId, path: "Client/Design" });
  assert.equal((await list("editor", recipient, "Client"))[0].folderId, newly.folderId);
  register("shared-shell", "editor", newly.folderId);
  assert.equal((await execFolder({ action: "move", path: "new folder", to: "renamed" })).folderId, newly.folderId);
  assert.deepEqual(evicted, ["shared-shell"]);
  registry.unregisterActiveSandbox("personal-shell");
  await tool("editor", "ovo_folder", { action: "unmount", folderId: newly.folderId });
  await editGrant({ action: "revoke", targetType: "user", targetId: "editor" });
  assert.deepEqual((await grants()).map((r) => r.targetId), ["team"]);
  const forbidden = await callSelfConfigTool("editor", "ovo_workspace_share", {
    workspaceId: newly.folderId, action: "upsert", ...direct,
  });
  assert.equal(forbidden.error.code, "forbidden");
  await execFolder({ action: "delete_empty", path: "renamed" });
  assert.equal((await workspaces("editor")).some((w) => w.id === newly.folderId), false);
  assert.notEqual((await ensure("owner", root, "renamed")).id, newly.folderId);
  console.log("Private tool discovery, concurrent point edits, stable moves, unmount and empty folder deletion passed.");
  const packagePath = ".ovo/skills/周报";
  const item = await ensure("owner", root, "~/" + packagePath);
  await send("owner", "PUT", content(root, packagePath + "/SKILL.md"), "---\nname: Weekly\nlicense: MIT\n---\n\nTest");
  await send("owner", "PUT", "shares/folder/" + item.id, { shares: [direct] });
  const findSkill = async () => (await send("owner", "GET", "skills")).custom.find(s => s.id === "周报");
  const beforeEdit = await findSkill();
  assert.ok(beforeEdit.etag);
  const [activeMount] = await listAccessibleFoldersForUser("editor", db, item.id);
  const { changeTextFile } = await import("../apps/server/src/agent/computer-files.ts");
  const edit = await changeTextFile({
    userId: "editor", storage: workspaceStorage, runId: randomUUID(), workspacePrefix: "users/editor/workspace",
    mountedWorkspaces: [{ ...activeMount, workspaceId: item.id, mountPath: "/workspaces/周报-1" }],
  }, "/workspaces/周报-1/SKILL.md", { content: "---\nname: Updated\nlicense: MIT\n---\n\nTest" });
  assert.equal(edit.ok, true);
  assert.equal((await findSkill()).name, "Updated");
  const route = "skills/" + encodeURIComponent("周报");
  await send("owner", "PATCH", route, { content: "Stale" }, 412, { "If-Match": beforeEdit.etag });
  await send("owner", "DELETE", route, undefined, 412, { "If-Match": beforeEdit.etag });
  await send("owner", "PUT", "shares/folder/" + item.id, { shares: [] });
  await send("owner", "DELETE", route, undefined, 200, { "If-Match": (await findSkill()).etag });
  await send("owner", "DELETE", "workspaces/" + root + "/folders?path=" + encodeURIComponent(packagePath));
  await (await import("./credential-pricing.mjs")).checkPricing(send);
  await (await import("./atomic-schedules.mjs")).checkSchedules(send);
  await (await import("./pending-delivery.mjs")).checkQueueRecovery();
  await (await import("./agent-settings.mjs")).checkAgentSettings({ api, send });

  // A deep directory preceding a sibling must consume just one slot. Paginate
  // a received directory with punctuation around the slash and an empty source.
  const largeShared = await ensure("owner", root, "hidden-parent/Many");
  await send("owner", "PUT", "shares/folder/" + largeShared.id, { shares: [direct] });
  await ensure("owner", root, "hidden-parent/Many/empty");
  const remote = (await listAccessibleFoldersForUser("editor")).find(f => f.id === largeShared.id);
  assert.ok(remote);
  const names = Array.from({ length: 1005 }, (_, i) => String(i).padStart(4, "0") + ".txt");
  const paths = [...names, "0498.txt-sibling", "0498.txt-dir/leaf", "0498.txt.csv", "Ω/leaf", "汉字.txt"];
  for (let i = 0; i < paths.length; i += 16) {
    await Promise.all(paths.slice(i, i + 16).map(name => workspaceStorage.write(remote.storagePrefix + "/" + name, "x")));
  }
  await send("owner", "PUT", content(root, "hidden-parent/zzzz.txt"), "sibling");
  assert.deepEqual((await list("owner", root, "hidden-parent")).map(item => item.name), ["Many", "zzzz.txt"]);
  const pageUrl = "workspaces/" + largeShared.id + "/files?";
  await send("editor", "GET", pageUrl + "after=../secret", undefined, 400);
  assert.deepEqual((await send("editor", "GET", pageUrl + "q=hidden-parent")).entries, []);
  assert.deepEqual((await send("editor", "GET", pageUrl + "q=leaf")).entries.map(e => e.name), ["0498.txt-dir", "Ω"]);
  const { DirectoryPageSchema } = await import("@helloovo/shared");
  for (const compact of [false, true]) {
    const found = [];
    let cursor;
    do {
      const params = new URLSearchParams({ compact: compact ? "1" : "0" });
      if (cursor) params.set("after", cursor);
      const page = await send("editor", "GET", pageUrl + params);
      assert(!JSON.stringify(page).includes("hidden-parent"));
      DirectoryPageSchema.parse(page);
      if (compact) assert(!("files" in page));
      else assert.deepEqual(page.entries, page.files);
      if (page.nextAfter) assert.equal(page.entries.length, compact ? 999 : 500);
      assert.notEqual(page.nextAfter, cursor);
      cursor = page.nextAfter;
      found.push(...page.entries.map(e => e.name));
      assert(found.length <= paths.length + 1);
    } while (cursor);
    assert.deepEqual(found.toSorted(), [...paths.map(n => n.split("/")[0]), "empty"].toSorted());
  }
  console.log("Directory cursors, nested listings, empty folders and private search prefixes passed.");

  const { relaySharedArchive } = await import("../apps/server/src/agent/shared-archive.ts");
  const relay = (deliver) => relaySharedArchive(workspaceStorage, remote.storagePrefix, {
    remaining: 1_000_000, limit: 2000, partBytes: 256, allowed: () => true,
    authorize: () => assertFolderAccess("editor", { ...remote, workspaceId: remote.id }),
  }, deliver);
  const received = [];
  const hashes = [];
  assert.equal(await relay(async ({ manifest }) => {
    received.push(...Object.keys(manifest.files));
    hashes.push(manifest.trustedDigest);
  }), true);
  assert.deepEqual(received.toSorted(), paths.toSorted());
  assert.equal(hashes.length, 4);
  const second = [];
  assert.equal(await relay(async ({ manifest }) => { second.push(manifest.trustedDigest); }), true);
  assert.deepEqual(second, hashes);
  let sent = 0;
  await assert.rejects(relay(async () => {
    if (++sent === 1) await send("owner", "PUT", "shares/folder/" + largeShared.id, { shares: [] });
  }), /access changed/);
  assert.equal(sent, 1);
  assert.equal(await send("editor", "GET", pageUrl + "after=0001.txt", undefined, null), 404);
  console.log("Multi-part folder restore, repeat reads and revocation during delivery passed.");
  await (await import("./skill-package.mjs")).checkSkillPackage({ dir, send, personal, content, workspaceStorage });
  await (await import("./computer-ownership.mjs")).checkComputerOwnership({ db, schema, send, personal, content });
  await (await import("./cloud-home.mjs")).checkCloudHome({ api, redis, send, personal, content, list, workspaceStorage });
} finally {
  redis.disconnect();
  redisServer.kill("SIGTERM");
  await rm(dir, { recursive: true, force: true });
  await closeDb?.();
  if (hasDatabase) await admin.query("DROP DATABASE " + database + " WITH (FORCE)");
  await admin.end();
  if (hasBucket) {
    for (;;) {
      const { Contents } = await s3.send(new ListObjectsV2Command({ Bucket }));
      if (!Contents?.length) break;
      await Promise.all(Contents.map(({ Key }) => s3.send(new DeleteObjectCommand({ Bucket, Key }))));
    }
    await s3.send(new DeleteBucketCommand({ Bucket }));
  }
  s3.destroy();
}
