import { describe, expect, it } from "vitest";
import { buildModelOptions, findPickerCredential, mergeCatalogModels } from "../src/lib/modelPicker";
import { addModels, credentialToDrafts, draftPrices, draftsToEndpoints } from "../src/lib/modelProvider";
import type { CatalogEntry, ProviderCredential } from "../src/lib/types";

const deepseek: ProviderCredential = {
  id: "company",
  label: "Work",
  provider: "openai_compatible",
  baseUrl: "https://api.deepseek.com/v1",
  capability: "chat",
};
const relay: ProviderCredential = {
  ...deepseek,
  id: "private",
  label: "Relay",
  baseUrl: "https://relay.test/v1",
  modelIds: ["deepseek-chat"],
};
const catalog: CatalogEntry[] = [
  { modelId: "other/deepseek-chat", litellmProvider: "other", contextWindow: 999 },
  { modelId: "deepseek/beta", litellmProvider: "deepseek", name: "Beta" },
  { modelId: "deepseek/deepseek-chat", litellmProvider: "deepseek", displayName: "Chat", contextWindow: 128000 },
  { modelId: "deepseek-chat", litellmProvider: "deepseek", displayName: "Duplicate" },
];

describe("model picker", () => {
  it("uses the first matching entry and ranks only auto-discovered models", () => {
    expect(mergeCatalogModels(deepseek, catalog)).toEqual([
      { modelId: "deepseek-chat", name: "Chat", contextWindow: 128000 },
      { modelId: "beta", name: "Beta" },
    ]);
    const explicit: ProviderCredential = {
      ...deepseek,
      modelIds: ["beta", "manual", "deepseek/deepseek-chat", "deepseek-chat"],
      endpoints: [{ modelId: "deepseek-chat", supportsVision: false, contextWindow: 42000, reasoningLevels: null }],
    };
    expect(mergeCatalogModels(explicit, catalog)).toEqual([
      { modelId: "beta", name: "Beta" },
      { modelId: "manual", name: "manual" },
      { modelId: "deepseek/deepseek-chat", name: "Chat", contextWindow: 128000 },
      { modelId: "deepseek-chat", name: "Chat", contextWindow: 42000 },
    ]);
  });

  it("keeps credential identity and metadata separate for equal IDs in search results", () => {
    const sources = [
      { id: "personal", name: "Personal", credentials: [relay] },
      { id: "org", name: "Research", credentials: [deepseek] },
    ];
    const results = buildModelOptions(sources, catalog);
    expect(results.map((item) => item.key)).toEqual([
      "private:deepseek-chat", "company:deepseek-chat", "company:beta",
    ]);
    expect(results[0]!.model).toEqual({ modelId: "deepseek-chat", name: "deepseek-chat" });
    expect(results[1]!.search).toBe("deepseek-chat chat work deepseek research");
    expect(buildModelOptions(sources, catalog, relay)).toEqual([results[0]]);
    expect(findPickerCredential(sources, "company")).toEqual({ source: sources[1], credential: deepseek });
    expect(findPickerCredential(sources, "removed")).toBeUndefined();
  });
});

describe("custom model editor", () => {
  it("deduplicates a discovery batch and keeps manual edits when adding overlapping results", () => {
    const first = addModels([], [{ id: " manual " }]);
    const next = addModels(first, [
      { id: "Manual", contextWindow: 1000 },
      { id: "new", supportsVision: true, contextWindow: 65536, reasoningLevels: ["high", "low", "high"] },
      { id: "NEW" },
      { id: " " },
    ]);
    expect(next[0]).toBe(first[0]);
    expect(next[0]!.fromModelsEndpoint).toBe(false);
    expect(next[1]!.fromModelsEndpoint).toBe(true);
    expect(draftsToEndpoints(next)).toEqual([
      { modelId: "manual", supportsVision: false, contextWindow: null, reasoningLevels: null },
      { modelId: "new", supportsVision: true, contextWindow: 65536, reasoningLevels: ["high", "low"] },
    ]);
    expect(addModels(next, [{ id: " new " }])).toBe(next);
  });

  it("round trips explicit prices including zero without substituting catalog prices", () => {
    const override = { id: "p", modelId: "deepseek-chat", inputCostPerMillion: 0, cacheWriteCostPerMillion: 3.5 };
    const prices = new Map([[override.modelId, override]]);
    const draft = credentialToDrafts({ ...relay, supportsVision: true }, prices)[0]!;
    expect(draft.pricingOverrideId).toBe("p");
    expect(draft.supportsVision).toBe(true);
    expect(draftPrices(draft)).toEqual({
      inputCostPerMillion: 0, outputCostPerMillion: null,
      cacheReadCostPerMillion: null, cacheWriteCostPerMillion: 3.5,
    });
    expect(draftPrices({ ...draft, inputCostRaw: "", cacheWriteRaw: "-0.5" })).toBeNull();
    expect(draftPrices(addModels([], [{ id: "unpriced" }], prices)[0]!)).toBeNull();
    expect(draftsToEndpoints([{ ...draft, contextWindowRaw: "12345678" }])[0]?.contextWindow).toBe(10000000);
  });
});
