// A failpoint in a disposable PostgreSQL database. No model or real user is involved.
import assert from "node:assert/strict";
import { pool } from "../apps/server/src/db/index.ts";
import { REPLICA_ID } from "../apps/server/src/infra/redis.ts";
import { claimQueuedRun } from "../apps/server/src/agent/run-lease.ts";
import { handoffPending } from "../apps/server/src/agent/pending-delivery.ts";

export async function checkQueueRecovery() {
  const id = "qa-queue";
  const query = (sql, values) => pool.query(sql, values).then(r => r.rows);
  assert.match((await query("SELECT current_database() AS db"))[0].db, /^ovo_folder_[0-9a-f]+$/);
  await query("INSERT INTO conversations (id, owner_user_id, kind) VALUES ($1, 'owner', 'side_quest')", [id]);
  const counts = async () => (await query(`SELECT
    (SELECT count(*)::int FROM messages WHERE conversation_id=$1) AS messages,
    (SELECT count(*)::int FROM agent_runs WHERE conversation_id=$1) AS runs,
    (SELECT count(*)::int FROM pending_messages WHERE conversation_id=$1 AND status='pending') AS pending`, [id]))[0];
  try {
    await query(`INSERT INTO pending_messages (id, user_id, conversation_id, content, created_at) VALUES
      ('q1', 'owner', $1, 'first', now()-interval '1 second'), ('q2', 'owner', $1, 'second', now())`, [id]);
    await query(`CREATE FUNCTION reject_delivery() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'delivery interrupted'; END; $$;
      CREATE TRIGGER fail_before_commit BEFORE UPDATE OF status ON pending_messages
        FOR EACH ROW WHEN (NEW.id='q2') EXECUTE FUNCTION reject_delivery()`);
    try {
      await assert.rejects(handoffPending(id), err => (err.cause ?? err).message.includes("delivery interrupted"));
      assert.deepEqual(await counts(), { messages: 0, runs: 0, pending: 2 });
    } finally {
      await query("DROP TRIGGER fail_before_commit ON pending_messages; DROP FUNCTION reject_delivery()");
    }
    const deliveries = (await Promise.all([handoffPending(id), handoffPending(id)])).filter(Boolean);
    assert.equal(deliveries.length, 1);
    assert.deepEqual(deliveries[0].messages.map(m => m.partsJson[0].text), ["first", "second"]);
    assert.deepEqual(await counts(), { messages: 2, runs: 1, pending: 0 });

    // Simulate a restart after commit and race two workers to take the lease.
    const run = deliveries[0].runId;
    const claims = (await Promise.all([claimQueuedRun(run), claimQueuedRun(run)])).filter(Boolean);
    assert.equal(claims.length, 1);
    assert.equal(claims[0].leaseOwner, REPLICA_ID);
    await query(`INSERT INTO pending_messages (id, user_id, conversation_id, content, steer)
      VALUES ('q3','owner',$1,'steer',true), ('q4','owner',$1,'wait',false)`, [id]);
    assert.equal(await handoffPending(id), null);
    assert.equal(await handoffPending(id, "other-run"), null);
    assert.equal((await handoffPending(id, run)).messages[0].partsJson[0].text, "steer");
    assert.deepEqual(await counts(), { messages: 3, runs: 1, pending: 1 });
    console.log("Interrupted transaction, two-worker delivery, restart claim and owned steering passed.");
  } finally {
    await query("DELETE FROM conversations WHERE id=$1", [id]);
  }
}
