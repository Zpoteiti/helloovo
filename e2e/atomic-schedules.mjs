// Local ephemeral database only. No schedule is due while this test runs.
import assert from "node:assert/strict";
import { db, pool } from "../apps/server/src/db/index.ts";
import { startScheduler, stopScheduler, cronScheduleKey, syncCronSchedule, unscheduleCron } from "../apps/server/src/scheduler/boss.ts";
import { getOrCreateAutomationConversation } from "../apps/server/src/scheduler/tasks.ts";
import { cronAutomationKey, cronConversationTitle } from "../apps/server/src/scheduler/automation-helpers.ts";
import { cancelCronJobsOnTaskEvent } from "../apps/server/src/scheduler/cron-service.ts";

export async function checkSchedules(send) {
  const userId = "owner", path = "automations/crons";
  const month = (new Date().getUTCMonth() + 2) % 12 + 1;
  const expression = "0 0 7 " + month + " *";
  const body = { name: "Dream", prompt: "Test registration", timezone: "UTC", cronExpression: expression };
  const query = async sql => (await pool.query(sql)).rows;
  const jobs = () => query("SELECT * FROM automation_jobs WHERE kind = 'cron'");
  const initial = (await jobs()).length;
  await send(userId, "POST", path, body, 503);
  assert.equal((await jobs()).length, initial);
  const dreamPath = "automations/dream", dream = { enabled: true, timeOfDay: "04:22" };
  await send(userId, "PUT", dreamPath, dream, 503);
  assert.equal((await query("SELECT count(*) AS n FROM user_preferences WHERE dream_json IS NOT NULL"))[0].n, "0");
  const ready = await startScheduler();
  assert.equal(ready.started, true, ready.reason);
  const schedule = async id => (await pool.query(
    "SELECT cron, timezone FROM pgboss.schedule WHERE name = 'ovo.cron' AND key = $1", [cronScheduleKey(id)],
  )).rows;
  try {
    await send(userId, "PUT", dreamPath, { ...dream, enabled: false });
    await send(userId, "PUT", "automations/heartbeat", { interval: "off", prompt: "" });
    const create = (data) => send(userId, "POST", path, { ...body, ...data }, 201);
    const [one, two] = await Promise.all([create({ cancelOnTaskId: "ref-one" }), create({})]);
    assert.ok(one.id && one.id !== two.id);
    assert.deepEqual(await schedule(one.id), [{ cron: expression, timezone: "UTC" }]);
    const thread = (job) => getOrCreateAutomationConversation({
      userId, automationKey: cronAutomationKey(job.id), triggerSource: "cron",
      sourceRef: job.id, title: cronConversationTitle(job.id, job.name),
    });
    const [first, again, other] = await Promise.all([thread(one), thread(one), thread(two)]);
    assert.equal(first, again);
    assert.notEqual(first, other);
    const name = "Renamed";
    await send(userId, "PATCH", path + "/" + one.id, { name });
    assert.equal(await thread({ ...one, name }), first);

    // Roll back the actual pg-boss writes, not merely application rows.
    await assert.rejects(db.transaction(async tx => {
      assert.equal(await unscheduleCron(one.id, tx), true);
      assert.equal(await syncCronSchedule({ jobId: two.id, cronExpression: "0 5 1 2 *", timezone: "Europe/Paris" }, tx), true);
      throw new Error("simulated interruption");
    }), /simulated interruption/);
    for (const row of [one, two]) assert.deepEqual(await schedule(row.id), [{ cron: expression, timezone: "UTC" }]);

    await cancelCronJobsOnTaskEvent("editor", { taskId: "ref-one", eventType: "completed" });
    assert.equal((await schedule(one.id)).length, 1);
    const cancelled = await cancelCronJobsOnTaskEvent(userId, { taskId: "ref-one", eventType: "completed" });
    assert.deepEqual(cancelled.cancelledIds, [one.id]);
    assert.deepEqual(cancelled.unscheduleFailedIds, []);
    assert.equal((await schedule(one.id)).length, 0);
    assert.equal((await jobs()).find(row => row.id === one.id).enabled, false);
    for (const row of [one, two]) {
      await send(userId, "DELETE", path + "/" + row.id);
      assert.equal((await schedule(row.id)).length, 0);
    }
    assert.equal((await jobs()).length, initial);
    console.log("Atomic pg-boss writes, outages, task cancellation, identity races and rename history passed.");
  } finally {
    await stopScheduler();
  }
}
