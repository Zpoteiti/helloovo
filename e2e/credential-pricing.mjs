import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveChatModelCapabilities, computeStepUsageCost } from "../apps/server/src/agent/execution-helpers.ts";

// No provider requests. The local fixture has an owner, two members and an outsider.
export async function checkPricing(send) {
  const route = "models/credentials", modelId = "gpt-4.1";
  const endpoint = price => ({ modelId, supportsVision: true, contextWindow: 32_000, inputCostPerMillion: price });
  const create = (user, price, orgId, status = 201) => send(user, "POST", route, {
    label: "Shared name", provider: "openai_compatible", capability: "chat", apiKey: randomUUID(),
    modelIds: [modelId], endpoints: [endpoint(price)], orgId, baseUrl: "https://provider.example/v1",
  }, status);
  const [personal, org, noPrice] = await Promise.all([
    create("owner", 2, null), create("owner", 7, "team"), create("owner", null, null),
  ]);
  const cost = async row => {
    const caps = await resolveChatModelCapabilities({ credential: row, modelId, userId: "editor" });
    return computeStepUsageCost({ ...caps, modelId, inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
  };
  assert.deepEqual(await Promise.all([personal, org, noPrice].map(cost)), [2, 7, 0]);
  const path = route + "/" + org.id;
  const patch = { endpoints: [endpoint(4)] };
  await send("editor", "PATCH", path, patch, 403);
  await send("outsider", "PATCH", path, patch, 403);
  await send("owner", "PATCH", path, patch);
  assert.equal(await cost(org), 4);
  await send("owner", "PATCH", path, { endpoints: [{ modelId, supportsVision: false }] });
  assert.equal(await cost(org), 4);
  await send("owner", "PATCH", path, { endpoints: [endpoint(null)] });
  assert.equal(await cost(org), 0);
  assert.equal(await cost(personal), 2);
  for (const row of [personal, org, noPrice]) await send("owner", "DELETE", route + "/" + row.id);
  console.log("Credential-bound personal and organization rates, explicit clears, edits and authorization passed.");
}
