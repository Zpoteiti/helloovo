// Run after npm run build:packages with: node --import tsx e2e/channel-inbox.mjs
// Requires local Docker with pgvector/pgvector:1.0.0-pg19 already present and redis-server.
// Only synthetic messages and private, disposable services. No live IM connections.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Redis } from "ioredis";
import { postgresFixture, until } from "./local-services.mjs";

const randomKey = () => randomBytes(32).toString("hex");
const dir = await mkdtemp(join(tmpdir(), "ovo-inbox-"));
const socket = join(dir, "redis.sock");
const redis = spawn("redis-server", [
  "--dir", dir, "--save", "", "--appendonly", "no", "--port", "0",
  "--unixsocket", socket, "--unixsocketperm", "700",
], { stdio: "ignore" });
const redisReady = new Promise((_, reject) => redis.once("error", reject));
let postgres, closeDb, closeRedis;

try {
  await Promise.race([redisReady, until(() => stat(socket).catch(() => false), "Redis did not start")]);
  postgres = await postgresFixture();
  Object.assign(process.env, {
    NODE_ENV: "test", DATABASE_URL: postgres.url,
    OVO_ENCRYPTION_KEY: randomKey(), BETTER_AUTH_SECRET: randomKey(), OVO_COMPUTER_DISK_MB: "1",
    OVO_OPENSANDBOX_NODES: "", OVO_OPENSANDBOX_API_KEY: "", REDIS_URL: "", OVO_FREE_MODELS: "",
  });
  const database = await import("../apps/server/src/db/index.ts");
  const cluster = await import("../apps/server/src/infra/redis.ts");
  closeDb = database.closeDb;
  closeRedis = cluster.closeRedis;
  const client = () => new Redis({ path: socket, retryStrategy: () => null });
  cluster.setRedisClientsForTests(client(), client());
  await (await import("../apps/server/src/db/migrate.ts")).runMigrations();
  await leadership(cluster.getRedisClient());
  await exercise(database);
  console.log("Channel delivery, isolation and recovery passed with PostgreSQL and Redis.");
} finally {
  await closeRedis?.();
  await closeDb?.();
  postgres?.close();
  if (redis.pid && redis.exitCode === null) {
    const exit = once(redis, "exit");
    redis.kill();
    await exit;
  }
  await rm(dir, { recursive: true, force: true });
}

async function exercise({ db, pool, schema }) {
  const { ChannelInbox, isChannelMemberAuthorized, isChannelRunAuthorized, receiveChannelEvent, receiptKey, recordChannelResult } =
    await import("../apps/server/src/channels/inbox.ts");
  const { ChannelIngressService } = await import("../apps/server/src/channels/ingress.ts");
  const { encryptAtRest, decryptAtRest } = await import("../apps/server/src/lib/crypto.ts");
  const query = async (statement, ...values) => (await pool.query(statement, values)).rows;
  const credentials = { bot_token: randomKey() };
  await db.insert(schema.users).values(["admin", "alice", "bob"].map(id => ({ id, name: id, email: id + "@example.invalid" })));
  await db.insert(schema.organizations).values({ id: "team", name: "Team", slug: "team" });
  await db.insert(schema.members).values(["admin", "alice", "bob"].map(userId => ({
    userId, organizationId: "team", role: userId === "admin" ? "owner" : "member",
  })));
  const [connection] = await db.insert(schema.channelConnections).values({
    id: "channel", channelType: "telegram", name: "Fixture", orgId: "team", userId: "admin",
    encryptedCredentials: encryptAtRest(JSON.stringify(credentials)),
  }).returning();
  await db.insert(schema.channelIdentities).values(["alice", "bob"].map(userId => ({
    userId, channelConnectionId: connection.id, platformUserId: userId + "-id",
  })));
  const event = (platformMessageId, text, who = "alice", group = false) => ({
    kind: connection.channelType, externalChatId: group ? "group" : who + "-id",
    isGroup: group, externalUserId: who + "-id", displayName: who, text,
    mentionedBot: true, platformMessageId, attachments: [], raw: { token: "private-transport" },
  });
  const accept = data => receiveChannelEvent(connection, credentials, data);
  const key = data => receiptKey(connection.id, data).id;
  const state = async data => (await query("SELECT * FROM channel_inbox WHERE id=$1", key(data)))[0];
  const sent = [];
  const ingress = new ChannelIngressService({
    send: async ({ outbound }) => { sent.push(outbound); return { ok: true }; },
  });
  const dispatch = ({ connection, event, credentials, origin }) => ingress.handle(connection, event, credentials, origin);
  const command = event("m1", "/status");
  const inserted = await Promise.all(Array.from({ length: 12 }, () => accept(command)));
  assert.equal(inserted.filter(Boolean).length, 1);
  const received = await state(command);
  assert.equal(received.status, "queued");
  assert(!JSON.stringify(received).includes("/status"));
  assert(!decryptAtRest(received.encrypted_event).includes("private-transport"));
  const handled = await Promise.all([new ChannelInbox(dispatch).dispatchNext(), new ChannelInbox(dispatch).dispatchNext()]);
  assert.equal(handled.filter(Boolean).length, 1);
  assert.equal(sent.length, 1);
  const dm = await state(command);
  assert.equal(dm.status, "done");
  assert.equal(dm.encrypted_event, null);
  assert.equal(await isChannelMemberAuthorized(dm.conversation_id, "alice"), true);
  assert.equal(await isChannelMemberAuthorized(dm.conversation_id, "admin"), false);
  assert.equal((await query("SELECT owner_user_id FROM conversations WHERE id=$1", dm.conversation_id))[0].owner_user_id, "alice");

  const group = event("m1", "/models", "bob", true);
  const unlinked = event("m2", "/status", "unknown", true);
  const leader = new ChannelInbox(dispatch);
  await accept(group);
  await leader.dispatchNext();
  assert.equal(sent.at(-1).chatId, "group");
  assert.match(sent.at(-1).text, /DM me/);
  const groupConv = (await state(group)).conversation_id;
  assert.equal(await isChannelMemberAuthorized(groupConv, "bob"), true);
  assert.equal(await isChannelMemberAuthorized(groupConv, "alice"), false);
  assert.equal(await isChannelMemberAuthorized(groupConv, "bob", { connectionId: connection.id, chatId: "other" }), false);
  assert.equal(await isChannelMemberAuthorized(groupConv, "bob", { connectionId: connection.id, chatId: "group" }), true);
  await accept(unlinked);
  await leader.dispatchNext();
  assert.match(sent.at(-1).text, /link your/i);
  assert.equal((await state(unlinked)).user_id, null);

  // A corrupt envelope must never block a later message in the same conversation.
  const broken = event("broken", "do not deliver");
  const afterBroken = event("after-corrupt", "/help");
  await accept(broken);
  await accept(afterBroken);
  await query("UPDATE channel_inbox SET encrypted_event='invalid' WHERE id=$1", key(broken));
  assert.equal(await leader.dispatchNext(), true);
  assert.equal((await state(broken)).outcome, "invalid_envelope");
  assert.equal((await state(broken)).encrypted_event, null);
  assert.equal(await leader.dispatchNext(), true);
  assert.equal((await state(afterBroken)).status, "done");

  // Same-chat messages wait, other chats make progress. A successor after
  // approval can deliver the exact result even when its run ID has changed.
  const one = event("m2", "first");
  const two = event("m3", "second");
  const parallel = event("m3", "/help", "bob");
  for (const data of [one, two, parallel]) await accept(data);
  const runs = [];
  const worker = new ChannelInbox(async ({ origin, event, reply }) => {
    if (reply) { sent.push({ text: reply }); return { reason: "replied" }; }
    runs.push(event.text);
    if (event.text !== "first") return { reason: "ok" };
    await origin.bind(dm.conversation_id);
    return { reason: "run_started", runId: "r1" };
  });
  await Promise.all([worker.dispatchNext(), worker.dispatchNext(), worker.dispatchNext()]);
  assert.deepEqual(runs.sort(), ["/help", "first"]);
  assert.equal((await state(two)).status, "queued");
  const run = { id: "r2", userId: "alice", conversationId: dm.conversation_id, sourceRef: "channel:" + key(one) };
  assert.equal(await isChannelRunAuthorized(run), true);
  assert.equal(await isChannelRunAuthorized({ ...run, userId: "bob" }), false);
  await recordChannelResult({ ...run, userId: "bob" }, "completed", "not allowed");
  assert.equal((await state(one)).status, "running");
  await recordChannelResult(run, "completed", "<think>hidden</think>real answer");
  assert.equal((await state(one)).status, "reply");
  const replacement = new ChannelInbox(async ({ reply }) => {
    assert.equal(reply, "real answer");
    return { reason: "replied" };
  });
  await replacement.dispatchNext();
  await recordChannelResult(run, "completed", "late duplicate");
  assert.equal((await state(one)).status, "done");
  assert.equal((await state(one)).encrypted_reply, null);
  assert.equal(await accept(one), false);
  await worker.dispatchNext();
  assert.equal(runs.at(-1), "second");

  const stale = event("m4", "never execute");
  await accept(stale);
  await query("DELETE FROM members WHERE user_id = 'alice'");
  await db.insert(schema.members).values({ userId: "alice", organizationId: "team" });
  await worker.dispatchNext();
  assert.equal((await state(stale)).status, "cancelled");
  const changed = event("m5", "rotated");
  await accept(changed);
  await query("UPDATE channel_connections SET encrypted_credentials=$1", encryptAtRest(JSON.stringify({ bot_token: randomKey() })));
  await worker.dispatchNext();
  assert.equal((await state(changed)).outcome, "authority_changed");
  await query("UPDATE channel_connections SET encrypted_credentials=$1", connection.encryptedCredentials);

  const interrupted = event("m6", "potential side effect");
  await accept(interrupted);
  await query("UPDATE channel_inbox SET status='dispatching', updated_at=now()-interval '1 hour' WHERE id=$1", key(interrupted));
  const next = event("m7", "new message");
  await accept(next);
  worker.start();
  try {
    await until(async () => (await state(next)).status === "done", "Leader did not recover queued events");
    const old = await state(interrupted);
    assert.equal(old.status, "uncertain");
    assert.equal(old.encrypted_event, null);
    assert.deepEqual(runs, ["/help", "first", "second", "new message"]);
  } finally { worker.stop(); }
}

async function leadership(redis) {
  const { ChannelLeaderLease } = await import("../apps/server/src/channels/leader-lease.ts");
  const terms = new Set();
  const replicas = Array.from({ length: 8 }, () => {
    let active;
    return new ChannelLeaderLease(async token => {
      active = token;
      terms.add(token);
    }, async () => { terms.delete(active); });
  });
  const key = "ovo:channel-leader";
  try {
    await Promise.all(replicas.map(replica => replica.start()));
    const first = replicas.find(replica => replica.current);
    assert.ok(first);
    const old = first.current;
    assert.deepEqual([...terms], [old]);
    await first.verify(old);
    await redis.set(key, "replacement", "EX", 1);
    await assert.rejects(first.verify(old), { code: "not_leader" });
    assert.equal(terms.size, 0);
    await first.stop();
    assert.equal(await redis.get(key), "replacement");
    await until(() => terms.size === 1, "Standby did not acquire leadership");
    const next = replicas.find(replica => replica.current);
    assert.ok(next && next !== first && next.current !== old);
    await next.verify();
    await assert.rejects(first.verify(old), { code: "not_leader" });
    assert.equal(await redis.get(key), next.current);
  } finally {
    await Promise.all(replicas.map(replica => replica.stop()));
  }
  assert.equal(await redis.get(key), null);
  console.log("Single channel leader, stale token rejection, handoff and cleanup passed.");
}
