import { describe, expect, it } from "vitest";
import {
  PROVIDER_PRESETS,
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
} from "@helloovo/shared";
import { deriveReasoningLevels, parseLitellmCatalog } from "../src/models/catalog.js";
import { buildSystemInstructions } from "../src/agent/message-mapping.js";
import { pickDefaultModelIdForCredential } from "../src/agent/run-resources.js";

describe("provider presets & litellm catalog metadata", () => {
  it("resolves built-in presets by provider or baseUrl and strips provider prefixes", () => {
    expect(PROVIDER_PRESETS.length).toBeGreaterThanOrEqual(15);
    expect(findProviderPresetForCredential("google", null)?.id).toBe("google");
    expect(
      findProviderPresetForCredential(
        "openai_compatible",
        "https://api.deepseek.com/v1",
      )?.id,
    ).toBe("deepseek");
    expect(
      findProviderPresetForCredential(
        "openai_compatible",
        "https://openrouter.ai/api/v1/",
      )?.id,
    ).toBe("openrouter");
    expect(stripLitellmProviderPrefix("deepseek/deepseek-chat", "deepseek")).toBe(
      "deepseek-chat",
    );
    expect(
      stripLitellmProviderPrefix("openrouter/openai/gpt-4.1", "openrouter"),
    ).toBe("openai/gpt-4.1");
  });

  it("preserves raw litellmProvider on parsed catalog entries", () => {
    const entries = parseLitellmCatalog({
      "deepseek/deepseek-chat": {
        litellm_provider: "deepseek",
        mode: "chat",
        max_input_tokens: 128000,
        input_cost_per_token: 0.00000027,
        output_cost_per_token: 0.0000011,
      },
      "gemini/gemini-2.5-flash": {
        litellm_provider: "gemini",
        mode: "chat",
        max_input_tokens: 1000000,
      },
    });
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      modelId: "deepseek/deepseek-chat",
      provider: "openai_compatible",
      litellmProvider: "deepseek",
    });
    expect(entries[1]).toMatchObject({
      modelId: "gemini/gemini-2.5-flash",
      provider: "google",
      litellmProvider: "gemini",
    });
  });

  it("injects user profile, soul, and memory into system instructions", () => {
    const instructions = buildSystemInstructions(
      { kind: "main" } as Parameters<typeof buildSystemInstructions>[0],
      {
        userName: "Yucheng",
        timezone: "Asia/Shanghai",
        language: "zh",
        soul: "Name: Mimi\nBe direct.",
        memory: "# OvO Onboarding Notes\n- Cloud workspace ready.",
      },
    );
    expect(instructions).toContain("User name: Yucheng");
    expect(instructions).toContain("User timezone: Asia/Shanghai");
    expect(instructions).toContain("<soul>\nName: Mimi\nBe direct.\n</soul>");
    expect(instructions).toContain("<memory>\n# OvO Onboarding Notes\n- Cloud workspace ready.\n</memory>");
  });

  it("picks provider-appropriate default models and never falls back to gpt-4o-mini for Google", () => {
    expect(
      pickDefaultModelIdForCredential({ provider: "google", modelIdsJson: [] }),
    ).toBe("gemini-3.5-flash-lite");
    expect(
      pickDefaultModelIdForCredential({ provider: "anthropic", modelIdsJson: [] }),
    ).toBe("claude-sonnet-4-5");
    expect(
      pickDefaultModelIdForCredential({
        provider: "openai_compatible",
        baseUrl: "https://api.deepseek.com/v1",
        modelIdsJson: [],
      }),
    ).toBe("deepseek-chat");
    expect(
      pickDefaultModelIdForCredential({
        provider: "google",
        modelIdsJson: ["gemini-2.5-pro"],
      }),
    ).toBe("gemini-2.5-pro");
    expect(() =>
      pickDefaultModelIdForCredential({
        provider: "openai_compatible",
        baseUrl: "https://custom.example/v1",
        modelIdsJson: [],
      }),
    ).toThrow(/No model selected/);
  });

  it("derives exact per-model reasoningLevels from LiteLLM flags", () => {
    // Matches live gemini/gemini-helium flags in LiteLLM JSON
    expect(
      deriveReasoningLevels(
        {
          supports_reasoning: true,
          supports_minimal_reasoning_effort: true,
          supports_xhigh_reasoning_effort: true,
        },
        true,
      ),
    ).toEqual(["provider-default", "minimal", "low", "medium", "high", "xhigh"]);

    // Non-reasoning model exposes no levels
    expect(deriveReasoningLevels({ supports_reasoning: false }, false)).toEqual([]);

    // Explicit reasoning_effort_levels overrides flag heuristics
    expect(
      deriveReasoningLevels(
        {
          supports_reasoning: true,
          reasoning_effort_levels: ["none", "low", "high"],
          thinking_always_on: true,
        },
        true,
      ),
    ).toEqual(["provider-default", "low", "high"]);
  });
});
