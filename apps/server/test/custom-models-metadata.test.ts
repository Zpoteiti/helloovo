import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CreateProviderCredentialSchema,
  ModelEndpointConfigSchema,
  UpdateProviderCredentialSchema,
} from "@helloovo/shared";

let mockEndpointRows: Array<{
  credentialId: string;
  modelId: string;
  supportsVision: boolean;
  contextWindow: number | null;
  reasoningLevelsJson: string | null;
}> = [];

vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => [],
    then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
      Promise.resolve(mockEndpointRows).then(resolve, reject),
  };
  return {
    ...actual,
    db: {
      ...actual.db,
      select: () => chain,
    },
  };
});

import {
  parseDiscoveredModels,
  parseReasoningLevelsJson,
  serializeReasoningLevelsJson,
} from "../src/models/connection-test.js";
import {
  resolveChatModelCapabilities,
  resolveVisionSupport,
} from "../src/agent/execution-helpers.js";
import { validateReasoningForModel } from "../src/agent/run-resources.js";

describe("custom model endpoint metadata & /models discovery", () => {
  beforeEach(() => {
    mockEndpointRows = [];
  });

  it("parses OpenRouter-style and minimal /models payloads safely", () => {
    const models = parseDiscoveredModels(
      {
        data: [
          {
            id: "acme/custom-gpt-4o",
            context_length: 131072,
            architecture: { input_modalities: ["text", "image"] },
            supported_parameters: ["tools", "reasoning"],
            reasoning_effort_levels: ["low", "high", "invalid", "high", "provider-default"],
          },
          {
            id: "acme/text-only",
            max_model_len: 32768,
            modalities: { input: ["text"] },
          },
          { id: "acme/bare-model" },
          null,
          { id: "" },
        ],
      },
      "openai_compatible",
    );
    expect(models).toEqual([
      {
        id: "acme/custom-gpt-4o",
        supportsVision: true,
        contextWindow: 131072,
        reasoningLevels: ["low", "high"],
        supportsReasoning: true,
      },
      {
        id: "acme/text-only",
        supportsVision: false,
        contextWindow: 32768,
      },
      { id: "acme/bare-model" },
    ]);

    const googleModels = parseDiscoveredModels(
      {
        models: [
          {
            name: "models/gemini-2.5-flash",
            input_token_limit: 1048576,
          },
        ],
      },
      "google",
    );
    expect(googleModels).toEqual([
      { id: "gemini-2.5-flash", contextWindow: 1048576 },
    ]);

    expect(parseDiscoveredModels("not-json", "openai_compatible")).toEqual([]);
  });

  it("validates endpoint configs and strips provider-default/duplicates", () => {
    expect(
      ModelEndpointConfigSchema.parse({
        modelId: "my-model",
        supportsVision: true,
        contextWindow: 65536,
        reasoningLevels: ["low", "high", "low"],
      }),
    ).toEqual({
      modelId: "my-model",
      supportsVision: true,
      contextWindow: 65536,
      reasoningLevels: ["low", "high"],
    });
    expect(
      ModelEndpointConfigSchema.safeParse({
        modelId: "my-model",
        reasoningLevels: ["provider-default"],
      }).success,
    ).toBe(false);
    expect(
      CreateProviderCredentialSchema.safeParse({
        label: "Custom Relay",
        provider: "openai_compatible",
        baseUrl: "https://relay.example/v1",
        apiKey: "sk-test",
        capability: "chat",
        endpoints: [
          { modelId: "gpt-4o", supportsVision: false, contextWindow: 32000 },
        ],
      }).success,
    ).toBe(true);
    expect(
      UpdateProviderCredentialSchema.safeParse({
        endpoints: [{ modelId: "m1", reasoningLevels: ["medium", "max"] }],
      }).success,
    ).toBe(true);
    expect(parseReasoningLevelsJson(serializeReasoningLevelsJson(["low", "high", "low"]))).toEqual([
      "low",
      "high",
    ]);
    expect(parseReasoningLevelsJson("{bad")).toBeNull();
  });

  it("never falls back to LiteLLM catalog on custom providers for vision, pdf, context, or reasoning", async () => {
    expect(
      resolveVisionSupport({
        isCustom: true,
        catalogSupportsVision: true,
        endpointSupportsVision: undefined,
      }),
    ).toBe(false);

    // Custom provider hosting "gpt-4o" with NO endpoint row -> strictly conservative defaults
    const customNoRow = await resolveChatModelCapabilities({
      credential: {
        id: "cred-custom",
        provider: "openai_compatible",
        baseUrl: "https://relay.example/v1",
      },
      modelId: "gpt-4o",
      userId: "u1",
    });
    expect(customNoRow.isCustom).toBe(true);
    expect(customNoRow.catalogEntry).toBeUndefined();
    expect(customNoRow.supportsVision).toBe(false);
    expect(customNoRow.supportsPdf).toBe(false);
    expect(customNoRow.contextWindow).toBeNull();
    expect(customNoRow.reasoningLevels).toBeNull();

    // Custom provider WITH explicit endpoint row -> uses only explicit row values
    mockEndpointRows = [
      {
        credentialId: "cred-custom",
        modelId: "gpt-4o",
        supportsVision: true,
        contextWindow: 65536,
        reasoningLevelsJson: JSON.stringify(["low", "high"]),
      },
    ];
    const customWithRow = await resolveChatModelCapabilities({
      credential: {
        id: "cred-custom",
        provider: "openai_compatible",
        baseUrl: "https://relay.example/v1",
      },
      modelId: "gpt-4o",
      userId: "u1",
    });
    expect(customWithRow.supportsVision).toBe(true);
    expect(customWithRow.supportsPdf).toBe(false);
    expect(customWithRow.contextWindow).toBe(65536);
    expect(customWithRow.reasoningLevels).toEqual(["low", "high"]);

    // Official preset still resolves LiteLLM catalog metadata
    mockEndpointRows = [];
    const official = await resolveChatModelCapabilities({
      credential: {
        id: "cred-openai",
        provider: "openai",
        baseUrl: null,
      },
      modelId: "gpt-4o",
      userId: "u1",
    });
    expect(official.isCustom).toBe(false);
    expect(official.catalogEntry).toBeDefined();
    expect(official.supportsVision).toBe(true);
    expect(official.contextWindow).toBe(official.catalogEntry?.contextWindow ?? null);

    // Reasoning validator blocks tiers on custom models without configured reasoningLevels
    expect(validateReasoningForModel("gpt-4o", "high", { isCustom: true })).toBeUndefined();
    expect(
      validateReasoningForModel("gpt-4o", "high", {
        isCustom: true,
        endpointReasoningLevels: ["low", "high"],
      }),
    ).toBe("high");
    expect(
      validateReasoningForModel("gpt-4o", "max", {
        isCustom: true,
        endpointReasoningLevels: ["low", "high"],
      }),
    ).toBeUndefined();
  });
});
