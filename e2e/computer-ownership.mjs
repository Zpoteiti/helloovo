import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export async function checkComputerOwnership({ db, schema, send, personal, content }) {
  const userId = "outsider", other = "viewer";
  const get = (path, who = userId) => send(who, "GET", path);
  const { main } = await get("conversations");
  const sub = randomUUID(), run = randomUUID(), thread = randomUUID(), task = randomUUID(), delegated = randomUUID();
  await db.insert(schema.conversations).values([
    { id: sub, kind: "subagent", title: "Inspect figures", parentConversationId: main.id, ownerUserId: userId },
    { id: thread, kind: "automation", title: "Weekly summary", ownerUserId: userId },
  ]);
  await db.insert(schema.agentRuns).values([
    { id: run, userId, conversationId: thread, triggerSource: "cron", status: "completed" },
    { userId: other, conversationId: thread, triggerSource: "webhook", status: "failed" },
  ]);
  await db.insert(schema.backgroundTasks).values([
    { id: task, conversationId: main.id, userId, kind: "exec", label: "Print totals", status: "completed", resultSummary: "1234" },
    { id: delegated, conversationId: main.id, userId, kind: "subagent", label: "Check", status: "completed", subagentConversationId: sub },
  ]);
  const { subagents } = await get("conversations");
  const child = subagents.find(item => item.id === sub);
  assert.equal(child.parentConversationId, main.id);
  assert.equal(child.taskId, delegated);
  assert.equal(child.status, "completed");
  assert.ok(!(await get("conversations", other)).subagents.some(row => row.id === sub));
  assert.equal((await get("conversations/" + sub + "/messages")).kind, "subagent");
  await send(userId, "POST", "conversations/" + sub + "/messages", { content: "Blocked" }, 403);
  await send(other, "GET", "conversations/" + sub + "/messages", undefined, 404);

  const { tasks } = await get("computer");
  assert.deepEqual(tasks.map(row => row.id), [task]);
  assert.ok(!("resultSummary" in tasks[0]));
  assert.equal((await get("computer/commands/" + task)).output, "1234");
  await send(other, "GET", "computer/commands/" + task, undefined, 404);
  await send(userId, "GET", "computer/commands/" + delegated, undefined, 404);
  const runs = (await get("automations")).runs;
  assert.deepEqual(runs.map(row => [row.id, row.title, row.triggerSource]), [[run, "Weekly summary", "cron"]]);
  assert.ok(!("leaseOwner" in runs[0]));
  assert.ok(!(await get("automations", other)).runs.some(row => row.conversationId === thread));
  console.log("Scoped task output, read-only subagent conversations and automation history passed.");

  const disk = async () => (await get("computer?usage=1")).storage;
  const root = await personal(userId);
  await send(userId, "POST", "skills/builtin/initialize", {});
  assert.deepEqual(await send(userId, "POST", "skills/builtin/initialize", {}), { changed: false });
  // An edited official skill takes almost no space. Restoring its full text must honor the same limit.
  await send(userId, "PATCH", "skills/documents", { content: "Edited." });
  const before = await disk(), spare = 8;
  assert.equal(before.limitBytes, 1024 * 1024);
  assert.ok(before.limitBytes > before.usedBytes + spare);
  await db.insert(schema.computerHomes).values({
    userId, revision: randomUUID(), platform: "test-only", sizeBytes: before.limitBytes - before.usedBytes - spare,
    manifest: { digest: "fixture", blocks: [] },
  });
  const path = content(root, "remaining.txt");
  await send(userId, "PUT", path, Buffer.alloc(spare));
  const full = await disk();
  assert.equal(full.usedBytes, full.limitBytes);
  assert.deepEqual(Object.keys(full).sort(), ["environmentPersistent", "limitBytes", "savedAt", "usedBytes"]);
  await send(userId, "PUT", content(root, "overflow.txt"), "a", 413);
  await send(userId, "POST", "skills", { name: "Example", content: "a" }, 413);
  await send(userId, "POST", "skills/builtin/documents/reset", {}, 413);
  await send(userId, "POST", "skills/builtin/reset-all", {}, 413);
  assert.equal((await disk()).usedBytes, full.limitBytes);
  assert.ok((await get("skills/documents")).content.includes("Edited."));
  await send(userId, "PUT", path, "abcd");
  assert.equal((await disk()).usedBytes, full.limitBytes - 4);
  assert.ok((await get("computer?usage=1", other)).storage.usedBytes < full.usedBytes);
  console.log("Published environment, direct file writes and custom skill installation share one disk quota.");
}
