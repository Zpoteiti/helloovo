// Run after building packages and server. Only a new, private Unix socket is used.
import assert from "node:assert/strict";
import { spawn, fork } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Redis } from "ioredis";

process.env.NODE_ENV = "test";
const registry = await import("../apps/server/dist/agent/sandbox-registry.js");
const { setRedisClientsForTests } = await import("../apps/server/dist/infra/redis.js");
const [,, socket, role] = process.argv;

async function connect(path) {
  const client = new Redis({ path, lazyConnect: true, retryStrategy: () => null });
  await client.connect();
  setRedisClientsForTests(client, null);
  return client;
}

const binding = (i) => "pc:test-" + i;
if (role && process.send) {
  const redis = await connect(socket);
  process.on("message", async (i) => {
    const id = role + i;
    const record = {
      sandboxId: id, conversationId: binding(i), userId: "same", nodeId: "node",
      createdAt: Date.now(), lastUsedAt: Date.now(), mountedWorkspaceIds: ["home"],
    };
    assert(await registry.tryReserveSandboxNodeSlot("node", 4, id));
    const won = await registry.registerWarmSandbox(record, id, 300, id);
    if (!won) await registry.releaseSandboxNodeReservation("node", id);
    process.send({ id, won });
  });
  process.on("disconnect", () => redis.disconnect());
  process.send("ready");
} else {
  const dir = await mkdtemp(join(tmpdir(), "ovo-computer-"));
  const path = join(dir, "redis.sock");
  const server = spawn("redis-server", [
    "--dir", dir, "--save", "", "--appendonly", "no", "--port", "0",
    "--unixsocket", path, "--unixsocketperm", "700",
  ], { stdio: "ignore" });
  const workers = [];
  let redis;
  try {
    const failure = new Promise((_, reject) => server.once("error", reject));
    for (let i = 0; i < 100 && !await stat(path).catch(() => null); i++) {
      await Promise.race([failure, delay(25)]);
    }
    redis = await connect(path);
    for (const key of ["a", "b"]) {
      workers.push(fork(fileURLToPath(import.meta.url), [path, key]));
    }
    const replies = () => Promise.all(workers.map((worker) =>
      once(worker, "message", { signal: AbortSignal.timeout(15000) }).then(([message]) => message)));
    await replies();
    for (let i = 0; i < 100; i++) {
      const waiting = replies();
      for (const worker of workers) worker.send(i);
      const winners = (await waiting).filter((r) => r.won);
      assert.equal(winners.length, 1);
      const id = winners[0].id;
      const record = await registry.getWarmSandboxForConversation(binding(i));
      assert.equal(record.sandboxId, id);
      assert.equal(await redis.hlen("ovo:sandbox:reserve:node"), 0);
      assert.equal((await registry.getSandboxNodeLoads(["node"])).get("node"), 1);
      assert(await registry.acquireWarmSandboxLock(id, "other", record));
      await registry.parkWarmSandbox(record, id, 300);
      assert.equal(await registry.getActiveWarmLeaseCount(id), 1);
      assert.equal(await registry.acquireWarmSandboxTeardownGuard(id, "too-early"), false);
      await registry.parkWarmSandbox(record, "other", 300);
      const idle = await registry.getWarmSandboxForConversation(binding(i));
      let kills = 0;
      assert(await registry.teardownIdleRecord(idle, "sweeper", async () => { kills++; }));
      assert.equal(kills, 1);
      assert.equal(await registry.acquireWarmSandboxLock(id, "too-late", record), false);
      assert.equal(await registry.getWarmSandboxForConversation(binding(i)), null);
    }
    console.log("100 real Redis races passed with one computer and no leaked reservations or stale joins.");
    const trial = {
      sandboxId: "pause-case", nodeId: "node", conversationId: "pc:pause-case", permissionMode: "build",
      userId: "same", createdAt: Date.now(), lastUsedAt: Date.now() - 300_000, mountedWorkspaceIds: ["home"],
    };
    const events = [];
    registry.setBeforeIdleKillHook(async () => { events.push("commit"); });
    registry.setSandboxSleep(async action => { events.push(action); }, 3_600);
    const sweep = () => registry.sweepIdleWarmSandboxes({
      skipThrottle: true, warmTtlSeconds: 60, killById: async () => { events.push("kill"); },
    });
    assert(await registry.registerWarmSandbox(trial, "owner", 300));
    await registry.releaseWarmSandboxLock(trial.sandboxId, "owner");
    const checkpoint = "ovo:sandbox:baseline:" + trial.sandboxId;
    await redis.set(checkpoint, "saved", "EX", 3);
    await Promise.all([sweep(), sweep()]);
    assert.deepEqual(events, ["commit", "pause"]);
    const sleeping = await registry.getWarmSandboxForConversation(trial.conversationId);
    assert.ok(sleeping.sleep);
    assert.equal(await redis.get(checkpoint), "saved");
    assert.ok(await redis.ttl(checkpoint) >= 4190, "retain the baseline through sleep and wake");
    assert.equal(await registry.computerActivity("same"), "sleeping");
    assert(await registry.acquireWarmSandboxLock(trial.sandboxId, "new", sleeping));
    const awake = await registry.markAwake(sleeping, "new");
    assert.equal(awake.sleep, undefined);
    await registry.parkWarmSandbox(awake, "new", 60);
    assert.equal(await registry.computerActivity("same"), "warm");
    console.log("Real Redis concurrent idle checks, sleep and wake passed.");
    const { computeUsage, warmRecordsKey } = await import("../apps/server/dist/agent/compute-usage.js");
    const start = Date.UTC(2026, 1, 1, 7);
    const sample = (seconds, sandboxId = "A") => computeUsage("meter", sandboxId, 600, start + seconds * 1000);
    const current = { userId: "meter", sandboxId: "A", createdAt: start };
    await redis.hset(warmRecordsKey, "A", JSON.stringify(current));
    const parallel = await Promise.all(Array.from({ length: 50 }, () => sample(40)));
    assert(parallel.every(row => row.usedMs === 40000 && row.remainingMs === 560000 && row.active));
    assert.equal((await sample(39)).usedMs, 40000);
    assert.equal((await computeUsage("other", "A", 600, start + 41000)).active, false);
    await redis.hset(warmRecordsKey, "A", JSON.stringify({ ...current, sleep: { since: start + 40000 } }));
    assert.equal((await sample(300)).usedMs, 40000);
    await redis.hset(warmRecordsKey, "A", JSON.stringify({ ...current, awakeSince: start + 300000 }));
    assert.equal((await sample(310)).usedMs, 50000);
    await redis.hset(warmRecordsKey, "B", JSON.stringify({ ...current, sandboxId: "B", createdAt: start + 300000 }));
    assert.equal((await sample(310, "B")).usedMs, 60000);
    assert.equal((await sample(850, "B")).remainingMs, 0);
    const nextDay = await sample(17 * 3600 + 15);
    assert.equal(nextDay.usedMs, 15000);
    assert.equal(nextDay.remainingMs, 585000);
    console.log("Daily time deduplication, concurrent instances, paused intervals and UTC rollover passed.");
  } finally {
    for (const worker of workers) worker.kill();
    redis?.disconnect();
    if (server.pid && server.exitCode === null) {
      const exit = once(server, "exit");
      server.kill();
      await exit;
    }
    await rm(dir, { recursive: true, force: true });
  }
}
