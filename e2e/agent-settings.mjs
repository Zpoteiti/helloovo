// Called by folder-sharing.mjs with its temporary database, Redis socket and bucket.
// Only the model HTTP response is simulated. All task and approval logic runs normally.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { text } from "node:stream/consumers";
import { mock } from "node:test";
import { MockAgent } from "undici";

export async function checkAgentSettings({ api, send }) {
  assert.equal(process.env.NODE_ENV, "test");
  const { llmPinnedIpAgent } = await import("../apps/server/src/lib/safe-fetch.ts");
  const { encryptAtRest, decryptAtRest } = await import("../apps/server/src/lib/crypto.ts");
  const { db, pool, schema } = api;
  const endpoint = "https://model.example.invalid";
  const model = { credentialId: randomUUID(), modelId: "fixture", reasoning: "provider-default" };
  const firstKey = randomUUID(), secret = randomUUID();
  await db.insert(schema.providerCredentials).values({
    id: model.credentialId, label: "Fixture", provider: "openai_compatible", capability: "chat",
    userId: "owner", baseUrl: endpoint + "/v1", encryptedApiKey: encryptAtRest(firstKey), modelIdsJson: [model.modelId],
  });
  await db.insert(schema.modelEndpoints).values({ credentialId: model.credentialId, modelId: model.modelId,
    capability: "chat", contextWindow: 64000, supportsTools: true });
  const configPath = "~/.ovo/settings.json";
  const addition = { orgId: "team", label: "Team fixture", provider: "openai", apiKey: "{prompt}" };
  const edits = {
    ovo_target_device: "cloud", path: configPath, old_text: '"providers": [',
    new_text: '"providers": [' + JSON.stringify(addition) + ",",
  };
  const answers = [
    ["read_file", { path: configPath, ovo_target_device: "cloud" }],
    ["edit_file", edits],
    [null, "Settings saved."],
  ];
  const prompts = [];
  const agent = new MockAgent();
  agent.disableNetConnect();
  agent.get(endpoint).intercept({ path: "/v1/chat/completions", method: "POST" }).reply(async options => {
    const raw = options.body;
    const request = typeof raw === "string" ? raw : raw instanceof Uint8Array ? Buffer.from(raw).toString() : await text(raw);
    const messages = JSON.parse(request).messages;
    assert.ok(Array.isArray(messages));
    prompts.push(JSON.stringify(messages));
    const [name, input] = answers.shift() ?? [null, "Unexpected call"];
    const part = (delta, finish_reason = null) => "data: " + JSON.stringify({
      id: "response-" + prompts.length, object: "chat.completion.chunk", model: model.modelId, created: 1,
      choices: [{ index: 0, delta, finish_reason }],
    }) + "\n\n";
    const message = name ? { tool_calls: [{ index: 0, id: "call-" + prompts.length, type: "function",
      function: { name, arguments: JSON.stringify(input) } }] } : { content: input };
    return { statusCode: 200, responseOptions: { headers: { "content-type": "text/event-stream" } },
      data: part({ role: "assistant", ...message }) + part({}, name ? "tool_calls" : "stop") + "data: [DONE]\n\n" };
  }).persist();
  mock.method(llmPinnedIpAgent, "dispatch", agent.dispatch.bind(agent));
  try {
    const { main } = await send("owner", "GET", "conversations");
    const path = "conversations/" + main.id + "/messages";
    const { runId } = await send("owner", "POST", path, {
      content: "Use the settings document to add the team provider.", model, permissionMode: "unrestricted",
    });
    async function until(condition) {
      for (let n = 0; n < 240; n++) {
        const value = await condition();
        if (value) return value;
        await delay(50);
      }
      const { rows } = await pool.query("SELECT status,error_code FROM agent_runs WHERE id=$1", [runId]);
      throw new Error("Unexpected agent state " + JSON.stringify({ rows, calls: prompts.length }));
    }
    const approval = await until(async () => (await send("owner", "GET", "approvals")).approvals.find(a => a.runId === runId));
    assert.equal(approval.toolName, "edit_file");
    assert.equal(approval.targetDevice, "cloud");
    const change = approval.argumentsJson.providerChanges[0];
    assert.equal(change.orgId, "team");
    assert.equal(change.orgName, "Team");
    assert.equal(change.keyInput, "apiKey_0");
    const decision = "approvals/" + approval.id + "/decision";
    const accepted = { decision: "approved", secretValues: { apiKey_0: secret } };
    await send("viewer", "POST", decision, accepted, 403);
    await send("owner", "POST", decision, { decision: "approved" }, 400);
    await send("owner", "POST", decision, accepted);
    await until(async () => (await pool.query("select status from agent_runs where id=$1", [runId])).rows[0].status === "completed");
    const docs = await send("owner", "GET", "me/settings");
    const entries = docs.providers.filter(p => p.orgId === "team" && p.label === addition.label);
    assert.equal(entries.length, 1);
    assert.ok(entries[0].canManage);
    const member = await send("editor", "GET", "me/settings");
    assert.equal(member.providers.find(p => p.id === entries[0].id)?.canManage, false);
    const { rows } = await pool.query("select encrypted_api_key from provider_credentials where id=$1", [entries[0].id]);
    assert.ok(decryptAtRest(rows[0].encrypted_api_key) === secret);
    const history = await send("owner", "GET", path);
    const visible = JSON.stringify([history, prompts, docs, member, approval]);
    for (const value of [secret, firstKey]) assert.ok(!visible.includes(value), "A credential escaped secure storage");
    assert.ok(JSON.stringify(history.messages).includes("Settings saved."));
    assert.equal(prompts.length, 3);
    assert.ok(prompts[1].includes("Fixture"));
    assert.equal(await send("owner", "POST", decision, accepted, null), 409);
    console.log("Streamed agent settings edit, secure approval, team ownership and duplicate decision checks passed.");
  } finally {
    mock.restoreAll();
    await agent.close();
  }
}
