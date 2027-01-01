import { describe, expect, it } from "vitest";
import {
  computeUsageCost,
  inferCapabilities,
  parseLitellmCatalog,
  resolveUsageRates,
} from "../src/models/catalog.js";

describe("litellm catalog parsing", () => {
  it("strictly separates realtime/live models into voice_realtime and excludes them from chat", () => {
    const entries = parseLitellmCatalog({
      "vendor/gemini-2.0-flash-live": {
        litellm_provider: "gemini",
        mode: "chat",
      },
      "vendor/gemini-2.5-audio-preview": {
        litellm_provider: "gemini",
        mode: "chat",
      },
      "vendor/unnamed-duplex-voice-v1": {
        litellm_provider: "gemini",
        mode: "realtime",
      },
      "vendor/endpoint-only-voice-v2": {
        litellm_provider: "openai",
        mode: "chat",
        supported_endpoints: ["/v1/realtime"],
      },
      "openai/gpt-realtime-whisper": {
        litellm_provider: "openai",
        mode: "audio_transcription",
        supported_endpoints: ["/v1/realtime", "/v1/realtime/transcription_sessions"],
      },
      "vendor/gpt-4o-mini": {
        litellm_provider: "openai",
        mode: "chat",
      },
    });
    const chatEntries = entries.filter((entry) => entry.capabilities.includes("chat"));
    const voiceEntries = entries.filter((entry) => entry.capabilities.includes("voice_realtime"));
    expect(chatEntries.map((entry) => entry.modelId)).toEqual(["vendor/gpt-4o-mini"]);
    expect(voiceEntries.map((entry) => entry.modelId)).toEqual([
      "vendor/gemini-2.0-flash-live",
      "vendor/gemini-2.5-audio-preview",
      "vendor/unnamed-duplex-voice-v1",
      "vendor/endpoint-only-voice-v2",
    ]);
    expect(
      entries.some((entry) => entry.modelId === "openai/gpt-realtime-whisper"),
    ).toBe(false);
    for (const modelId of [
      "gemini-2.0-flash-live",
      "gemini-2.5-audio-preview",
      "gemini-3.1-flash-live-preview",
      "gemini-3.5-live-translate-preview",
      "gemini-live-1",
      "gpt-realtime-2.1",
      "gemini-4-live",
    ]) {
      expect(inferCapabilities(modelId)).toEqual(["voice_realtime"]);
      const [parsed] = parseLitellmCatalog({
        [modelId]: { litellm_provider: modelId.startsWith("gpt") ? "openai" : "gemini", mode: "chat" },
      });
      expect(parsed?.capabilities).toEqual(["voice_realtime"]);
    }
  });

  it("parses optional >200k tier pricing fields per million", () => {
    const [entry] = parseLitellmCatalog({
      "gemini-2.5-pro": {
        litellm_provider: "gemini",
        mode: "chat",
        max_input_tokens: 1_000_000,
        input_cost_per_token: 0.00000125,
        output_cost_per_token: 0.00001,
        cache_read_input_token_cost: 0.0000003125,
        input_cost_per_token_above_200k_tokens: 0.0000025,
        output_cost_per_token_above_200k_tokens: 0.000015,
        cache_read_input_token_cost_above_200k_tokens: 0.000000625,
        cache_creation_input_token_cost_above_200k_tokens: 0.000003125,
      },
    });
    expect(entry).toMatchObject({
      inputCostPerMillion: 1.25,
      outputCostPerMillion: 10,
      cacheReadCostPerMillion: 0.3125,
      inputCostPerMillionAbove200k: 2.5,
      outputCostPerMillionAbove200k: 15,
      cacheReadCostPerMillionAbove200k: 0.625,
      cacheWriteCostPerMillionAbove200k: 3.125,
    });
  });
});

describe("usage cost tiering", () => {
  it("uses base rates at or below 200k input tokens", () => {
    const rates = resolveUsageRates({
      pricing: {
        modelId: "tiered",
        provider: "google",
        capabilities: ["chat"],
        contextWindow: 1_000_000,
        maxOutputTokens: 64_000,
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
        cacheReadCostPerMillion: 0.5,
        cacheWriteCostPerMillion: null,
        inputCostPerMillionAbove200k: 4,
        outputCostPerMillionAbove200k: 8,
        supportsVision: false,
        supportsTools: true,
        supportsReasoning: false,
        source: "litellm",
      },
      inputTokens: 200_000,
    });
    expect(rates).toEqual({
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      cacheReadCostPerMillion: 0.5,
      cacheWriteCostPerMillion: 1,
    });
  });

  it("applies >200k rates when input tokens exceed 200k", () => {
    const pricing = {
      modelId: "tiered",
      provider: "google" as const,
      capabilities: ["chat"] as const,
      contextWindow: 1_000_000,
      maxOutputTokens: 64_000,
      inputCostPerMillion: 1,
      outputCostPerMillion: 2,
      cacheReadCostPerMillion: 0.5,
      cacheWriteCostPerMillion: null,
      inputCostPerMillionAbove200k: 4,
      outputCostPerMillionAbove200k: 8,
      cacheReadCostPerMillionAbove200k: 2,
      supportsVision: false,
      supportsTools: true,
      supportsReasoning: false,
      source: "litellm" as const,
    };
    const rates = resolveUsageRates({
      pricing: { ...pricing, capabilities: ["chat"] },
      inputTokens: 200_001,
    });
    expect(rates.inputCostPerMillion).toBe(4);
    expect(rates.outputCostPerMillion).toBe(8);
    expect(rates.cacheReadCostPerMillion).toBe(2);
    // Missing cache-write tier falls back to the base cache-write rate (input rate).
    expect(rates.cacheWriteCostPerMillion).toBe(1);

    // computeUsageCost reads from the built-in catalog, where no >200k fields
    // are present yet: confirm it still prices the base snapshot consistently.
    const cost = computeUsageCost({
      modelId: "gpt-4.1",
      inputTokens: 1_000_000,
      outputTokens: 100_000,
    });
    expect(cost).toBeCloseTo(2 * 1_000_000 / 1_000_000 + 8 * 100_000 / 1_000_000, 6);
  });

  it("honors pricing overrides before tier fallback", () => {
    const rates = resolveUsageRates({
      override: { inputCostPerMillion: 3, outputCostPerMillion: 6 },
      inputTokens: 10_000,
    });
    expect(rates.inputCostPerMillion).toBe(3);
    expect(rates.outputCostPerMillion).toBe(6);
    expect(rates.cacheReadCostPerMillion).toBe(3);
  });

  it("never falls back to LiteLLM when pricing is explicitly null", () => {
    expect(
      computeUsageCost({
        modelId: "gpt-4.1",
        pricing: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
      }),
    ).toBe(0);
    expect(
      computeUsageCost({
        modelId: "gpt-4.1",
        pricing: null,
        override: {
          inputCostPerMillion: null,
          outputCostPerMillion: null,
          cacheReadCostPerMillion: null,
          cacheWriteCostPerMillion: null,
        },
        inputTokens: 1_000_000,
        outputTokens: 100_000,
      }),
    ).toBe(0);
    expect(
      computeUsageCost({
        modelId: "gpt-4.1",
        pricing: null,
        override: { inputCostPerMillion: 5, outputCostPerMillion: 10 },
        inputTokens: 300_000,
        outputTokens: 100_000,
        cacheReadTokens: 100_000,
      }),
    ).toBeCloseTo((200_000 * 5 + 100_000 * 5 + 100_000 * 10) / 1_000_000, 6);
  });
});
