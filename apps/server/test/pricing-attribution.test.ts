import { beforeEach, describe, expect, it, vi } from "vitest";
import { modelEndpoints, modelPricingOverrides, providerCredentials } from "../src/db/schema.js";

const state = vi.hoisted(() => ({
  credentials: [] as Array<Record<string, unknown>>,
  endpoints: [] as Array<Record<string, unknown>>,
  overrides: [] as Array<Record<string, unknown>>,
}));

vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  const mockDb = createPgMockDb({
    rowsForTable: (table) => {
      if (table === providerCredentials) return state.credentials;
      if (table === modelEndpoints) return state.endpoints;
      if (table === modelPricingOverrides) return state.overrides;
      throw new Error("Unexpected table in pricing attribution test");
    },
  });
  return { ...actual, db: { ...actual.db, ...mockDb } };
});

import {
  computeStepUsageCost,
  prepareCompletedStep,
  resolveChatModelCapabilities,
} from "../src/agent/execution-helpers.js";
import {
  fetchPricingOverride,
  fetchPricingOverrideForCredential,
  resolvePricingOverrideKeys,
} from "../src/agent/run-resources.js";
import { findCatalogEntry } from "../src/models/catalog.js";

const baseStep = {
  stepNumber: 0,
  model: { provider: "openai-compatible.chat", modelId: "gpt-4.1" },
  usage: {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    inputTokenDetails: { cacheReadTokens: 0, cacheWriteTokens: 0 },
    outputTokenDetails: { reasoningTokens: 0 },
  },
};

function makeOverride(row: Partial<Record<string, unknown>> & {
  id: string;
  userId: string;
  modelId: string;
  provider: string | null;
}) {
  return {
    inputCostPerMillion: null,
    outputCostPerMillion: null,
    cacheReadCostPerMillion: null,
    cacheWriteCostPerMillion: null,
    contextWindow: null,
    updatedByUserId: row.userId,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...row,
  };
}

describe("pricing attribution & override scoping (audit 31)", () => {
  beforeEach(() => {
    state.endpoints = [];
    state.credentials = [];
    state.overrides = [];
  });

  it("distinguishes a custom origin speaking a native protocol and refuses ambiguous old labels", async () => {
    const cred = { id: "first", userId: "alice", orgId: null, label: "duplicate", provider: "openai" as const,
      baseUrl: "https://custom.example/v1" };
    state.credentials = [cred, { ...cred, id: "second" }];
    state.overrides = [makeOverride({ id: "old", userId: "alice", modelId: "gpt-4.1", provider: cred.label, inputCostPerMillion: 5 })];
    const caps = await resolveChatModelCapabilities({ credential: cred, modelId: "gpt-4.1" });
    expect(caps).toMatchObject({ isCustom: true, pricingOverride: null, endpointPricing: null });
    expect(caps.catalogEntry).toBeUndefined();
    expect((await resolveChatModelCapabilities({ credential: { ...cred, baseUrl: "https://api.openai.com/v1" },
      modelId: "gpt-4.1" })).isCustom).toBe(false);
  });

  it("never falls back to public LiteLLM pricing for custom models or null/omitted catalog", () => {
    const gpt41 = findCatalogEntry("gpt-4.1");
    expect(gpt41).toBeDefined();

    // Custom model named gpt-4.1 with no override and no endpoint price -> 0 (not $2.80)
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: true,
        catalogEntry: undefined,
        pricingOverride: null,
        endpointPricing: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBe(0);

    // Custom flag overrides even a mistakenly passed catalog entry
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: true,
        catalogEntry: gpt41,
        pricingOverride: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBe(0);

    // Explicit null catalog blocks LiteLLM fallback
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        catalogEntry: null,
        pricingOverride: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBe(0);

    // Omitted isCustom with undefined catalog fails closed
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        catalogEntry: undefined,
        pricingOverride: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBe(0);

    // Non-configured override (all null prices) stays 0 for custom model
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: true,
        catalogEntry: undefined,
        pricingOverride: makeOverride({
          id: "ov-empty",
          userId: "alice",
          modelId: "gpt-4.1",
          provider: "Relay A",
        }) as Awaited<ReturnType<typeof fetchPricingOverrideForCredential>>,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBe(0);

    // Non-custom built-in fallback works with catalogEntry or explicit isCustom: false
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: false,
        catalogEntry: undefined,
        pricingOverride: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBeCloseTo(2.8, 6);
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: false,
        catalogEntry: gpt41,
        pricingOverride: null,
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBeCloseTo(2.8, 6);
  });

  it("uses configured endpoint pricing on custom models and prioritizes pricingOverride cleanly", () => {
    // Endpoint pricing used when override is absent or has no cost fields
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: true,
        catalogEntry: undefined,
        pricingOverride: makeOverride({
          id: "ov-ctx",
          userId: "alice",
          modelId: "gpt-4.1",
          provider: "Relay A",
          contextWindow: 128_000,
        }) as Awaited<ReturnType<typeof fetchPricingOverrideForCredential>>,
        endpointPricing: { inputCostPerMillion: 3, outputCostPerMillion: 12 },
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }),
    ).toBeCloseTo(4.2, 6);

    // Configured pricingOverride replaces endpointPricing wholesale (cacheRead uses override input=5, not endpoint 0)
    expect(
      computeStepUsageCost({
        modelId: "gpt-4.1",
        isCustom: true,
        catalogEntry: undefined,
        pricingOverride: makeOverride({
          id: "ov-priced",
          userId: "alice",
          modelId: "gpt-4.1",
          provider: "Relay A",
          inputCostPerMillion: 5,
          outputCostPerMillion: 15,
        }) as Awaited<ReturnType<typeof fetchPricingOverrideForCredential>>,
        endpointPricing: {
          inputCostPerMillion: 0,
          outputCostPerMillion: 0,
          cacheReadCostPerMillion: 0,
          cacheWriteCostPerMillion: 0,
        },
        inputTokens: 1_000_000,
        outputTokens: 100_000,
        cacheReadTokens: 200_000,
        cacheWriteTokens: 0,
      }),
    ).toBeCloseTo((800_000 * 5 + 200_000 * 5 + 100_000 * 15) / 1_000_000, 6);
  });

  it("isolates overrides across providers, shared users, orgs, and global credentials", async () => {
    state.overrides = [
      makeOverride({
        id: "ov-alice-a",
        userId: "alice",
        modelId: "gpt-4.1",
        provider: "Relay A",
        inputCostPerMillion: 5,
        outputCostPerMillion: 10,
      }),
      makeOverride({
        id: "ov-alice-compat",
        userId: "alice",
        modelId: "gpt-4.1",
        provider: "openai_compatible",
        inputCostPerMillion: 77,
        outputCostPerMillion: 77,
      }),
      makeOverride({
        id: "ov-alice-null",
        userId: "alice",
        modelId: "gpt-4.1",
        provider: null,
        inputCostPerMillion: 88,
        outputCostPerMillion: 88,
      }),
      makeOverride({
        id: "ov-bob-a",
        userId: "bob",
        modelId: "gpt-4.1",
        provider: "Relay A",
        inputCostPerMillion: 99,
        outputCostPerMillion: 99,
      }),
      makeOverride({
        id: "ov-alice-openai",
        userId: "alice",
        modelId: "gpt-4.1",
        provider: "openai",
        inputCostPerMillion: 4,
        outputCostPerMillion: 12,
      }),
      makeOverride({
        id: "ov-alice-work-openai",
        userId: "alice",
        modelId: "gpt-4.1",
        provider: "Work OpenAI",
        inputCostPerMillion: 1,
        outputCostPerMillion: 2,
      }),
    ];

    const relayA = {
      id: "cred-a",
      userId: "alice",
      orgId: null,
      provider: "openai_compatible" as const,
      baseUrl: "https://a.example/v1",
      label: "Relay A",
    };
    const relayB = {
      id: "cred-b",
      userId: "alice",
      orgId: null,
      provider: "openai_compatible" as const,
      baseUrl: "https://b.example/v1",
      label: "Relay B",
    };
    const orgRelay = {
      id: "cred-org",
      userId: null,
      orgId: "org-1",
      provider: "openai_compatible" as const,
      baseUrl: "https://org.example/v1",
      label: "Relay A",
    };
    const globalCred = {
      id: "cred-global",
      userId: null,
      orgId: null,
      provider: "openai" as const,
      baseUrl: null,
      label: "OpenAI",
    };
    const freeCred = {
      id: "system:ovo-free:promo",
      userId: "alice",
      orgId: null,
      provider: "openai" as const,
      baseUrl: null,
      label: "OpenAI",
    };
    const workOpenai = {
      id: "cred-work-openai",
      userId: "alice",
      orgId: null,
      provider: "openai" as const,
      baseUrl: null,
      label: "Work OpenAI",
    };
    const defaultOpenai = {
      id: "cred-default-openai",
      userId: "alice",
      orgId: null,
      provider: "openai" as const,
      baseUrl: null,
      label: "OpenAI",
    };

    // Relay A matches Alice's Relay A override, even when invoked by Bob
    const capsRelayAByBob = await resolveChatModelCapabilities({
      credential: relayA,
      modelId: "gpt-4.1",
      userId: "bob",
    });
    expect(capsRelayAByBob.pricingOverride?.id).toBe("ov-alice-a");
    expect(
      prepareCompletedStep({
        step: baseStep,
        modelId: "gpt-4.1",
        isCustom: capsRelayAByBob.isCustom,
        catalogEntry: capsRelayAByBob.catalogEntry,
        pricingOverride: capsRelayAByBob.pricingOverride,
        endpointPricing: capsRelayAByBob.endpointPricing,
        sourceProvider: relayA.provider,
        userId: "bob",
      }).metrics.costUsd,
    ).toBeCloseTo(6, 6);

    // Relay B does NOT collide with Relay A, openai_compatible, null provider, or LiteLLM
    const capsRelayB = await resolveChatModelCapabilities({
      credential: relayB,
      modelId: "gpt-4.1",
      userId: "alice",
    });
    expect(capsRelayB.isCustom).toBe(true);
    expect(capsRelayB.pricingOverride).toBeNull();
    expect(capsRelayB.endpointPricing).toBeNull();
    expect(
      prepareCompletedStep({
        step: baseStep,
        modelId: "gpt-4.1",
        isCustom: capsRelayB.isCustom,
        catalogEntry: capsRelayB.catalogEntry,
        pricingOverride: capsRelayB.pricingOverride,
        endpointPricing: capsRelayB.endpointPricing,
        sourceProvider: relayB.provider,
        userId: "alice",
      }).metrics.costUsd,
    ).toBe(0);

    // Shared personal credential with no owner override ignores Bob's personal override
    const aliceRelayBShared = { ...relayB, label: "Relay A", userId: "carol" };
    const capsSharedNoOwnerOverride = await resolveChatModelCapabilities({
      credential: aliceRelayBShared,
      modelId: "gpt-4.1",
      userId: "bob",
    });
    expect(capsSharedNoOwnerOverride.pricingOverride).toBeNull();

    // Org-owned credential never leaks Alice's or Bob's personal override
    const capsOrgNoEndpointPrice = await resolveChatModelCapabilities({
      credential: orgRelay,
      modelId: "gpt-4.1",
      userId: "alice",
    });
    expect(capsOrgNoEndpointPrice.pricingOverride).toBeNull();
    expect(capsOrgNoEndpointPrice.endpointPricing).toBeNull();
    expect(
      prepareCompletedStep({
        step: baseStep,
        modelId: "gpt-4.1",
        isCustom: capsOrgNoEndpointPrice.isCustom,
        catalogEntry: capsOrgNoEndpointPrice.catalogEntry,
        pricingOverride: capsOrgNoEndpointPrice.pricingOverride,
        endpointPricing: capsOrgNoEndpointPrice.endpointPricing,
        sourceProvider: orgRelay.provider,
        userId: "alice",
      }).metrics.costUsd,
    ).toBe(0);

    // Org-owned custom credential DOES honor endpoint pricing on its own credentialId
    state.endpoints = [
      {
        credentialId: "cred-org",
        modelId: "gpt-4.1",
        supportsVision: false,
        contextWindow: 128_000,
        reasoningLevelsJson: null,
        inputCostPerMillion: 3,
        outputCostPerMillion: 9,
        cacheReadCostPerMillion: null,
        cacheWriteCostPerMillion: null,
      },
    ];
    const capsOrgWithEndpointPrice = await resolveChatModelCapabilities({
      credential: orgRelay,
      modelId: "gpt-4.1",
      userId: "bob",
    });
    expect(capsOrgWithEndpointPrice.pricingOverride).toBeNull();
    expect(capsOrgWithEndpointPrice.endpointPricing).toEqual({
      inputCostPerMillion: 3,
      outputCostPerMillion: 9,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
    });
    expect(
      prepareCompletedStep({
        step: baseStep,
        modelId: "gpt-4.1",
        isCustom: capsOrgWithEndpointPrice.isCustom,
        catalogEntry: capsOrgWithEndpointPrice.catalogEntry,
        pricingOverride: capsOrgWithEndpointPrice.pricingOverride,
        endpointPricing: capsOrgWithEndpointPrice.endpointPricing,
        sourceProvider: orgRelay.provider,
        userId: "bob",
      }).metrics.costUsd,
    ).toBeCloseTo(3.9, 6);

    // Global & system-free credentials never use personal overrides
    expect(resolvePricingOverrideKeys(globalCred)).toBeNull();
    expect(resolvePricingOverrideKeys(freeCred)).toBeNull();
    expect(await fetchPricingOverrideForCredential(globalCred, "gpt-4.1")).toBeNull();
    expect(await fetchPricingOverrideForCredential(freeCred, "gpt-4.1")).toBeNull();

    // Non-custom label override beats preset provider override deterministically
    const capsWorkOpenai = await resolveChatModelCapabilities({
      credential: workOpenai,
      modelId: "gpt-4.1",
      userId: "alice",
    });
    expect(capsWorkOpenai.pricingOverride?.id).toBe("ov-alice-work-openai");

    // Non-custom credential without label override falls back to preset provider override
    const capsDefaultOpenai = await resolveChatModelCapabilities({
      credential: defaultOpenai,
      modelId: "gpt-4.1",
      userId: "alice",
    });
    expect(capsDefaultOpenai.pricingOverride?.id).toBe("ov-alice-openai");

    // Non-custom credential ignores stale model_endpoints snapshot pricing when catalog exists
    state.endpoints = [
      {
        credentialId: "cred-org-openai",
        modelId: "gpt-4.1",
        supportsVision: true,
        contextWindow: 1_047_576,
        reasoningLevelsJson: null,
        inputCostPerMillion: 50,
        outputCostPerMillion: 50,
        cacheReadCostPerMillion: null,
        cacheWriteCostPerMillion: null,
      },
    ];
    const capsOrgOpenai = await resolveChatModelCapabilities({
      credential: {
        id: "cred-org-openai",
        userId: null,
        orgId: "org-1",
        provider: "openai",
        baseUrl: null,
        label: "OpenAI",
      },
      modelId: "gpt-4.1",
      userId: "alice",
    });
    expect(capsOrgOpenai.isCustom).toBe(false);
    expect(capsOrgOpenai.pricingOverride).toBeNull();
    expect(capsOrgOpenai.endpointPricing).toBeNull();
    expect(
      prepareCompletedStep({
        step: baseStep,
        modelId: "gpt-4.1",
        isCustom: capsOrgOpenai.isCustom,
        catalogEntry: capsOrgOpenai.catalogEntry,
        pricingOverride: capsOrgOpenai.pricingOverride,
        endpointPricing: capsOrgOpenai.endpointPricing,
        sourceProvider: "openai",
        userId: "alice",
      }).metrics.costUsd,
    ).toBeCloseTo(2.8, 6);

    // Direct fetchPricingOverride refuses incomplete or org-scoped lookups
    expect(await fetchPricingOverride({ modelId: "gpt-4.1", userId: null, provider: "Relay A" })).toBeNull();
    expect(await fetchPricingOverride({ modelId: "gpt-4.1", userId: "alice", provider: null })).toBeNull();
    expect(
      await fetchPricingOverride({ modelId: "gpt-4.1", userId: "alice", orgId: "org-1", provider: "Relay A" }),
    ).toBeNull();
    expect(
      (await fetchPricingOverride({ modelId: "gpt-4.1", userId: "alice", orgId: null, provider: "Relay A" }))?.id,
    ).toBe("ov-alice-a");
  });

  it("prefers credential-scoped endpoint pricing and explicit clears over stale personal overrides", async () => {
    state.overrides = [
      makeOverride({
        id: "ov-alice-relay",
        userId: "alice",
        modelId: "gpt-4.1",
        provider: "Relay",
        inputCostPerMillion: 99,
        outputCostPerMillion: 99,
      }),
    ];
    const credA = {
      id: "cred-a",
      userId: "alice",
      orgId: null,
      provider: "openai_compatible" as const,
      baseUrl: "https://a.example/v1",
      label: "Relay",
    };
    const credB = { ...credA, id: "cred-b", baseUrl: "https://b.example/v1" };
    const credCleared = { ...credA, id: "cred-cleared", baseUrl: "https://c.example/v1" };
    const credZero = { ...credA, id: "cred-zero", baseUrl: "https://z.example/v1" };
    const orgCleared = { ...credA, id: "cred-org-cleared", userId: null, orgId: "org-1" };
    const clearedAt = new Date("2027-01-01T00:00:00.000Z");

    state.endpoints = [
      {
        credentialId: "cred-a", modelId: "gpt-4.1", supportsVision: false, contextWindow: null, reasoningLevelsJson: null,
        inputCostPerMillion: 2, outputCostPerMillion: 8, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null, customPricingUpdatedAt: clearedAt,
      },
      {
        credentialId: "cred-b", modelId: "gpt-4.1", supportsVision: false, contextWindow: null, reasoningLevelsJson: null,
        inputCostPerMillion: 5, outputCostPerMillion: 15, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null, customPricingUpdatedAt: clearedAt,
      },
      {
        credentialId: "cred-cleared", modelId: "gpt-4.1", supportsVision: false, contextWindow: null, reasoningLevelsJson: null,
        inputCostPerMillion: null, outputCostPerMillion: null, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null, customPricingUpdatedAt: clearedAt,
      },
      {
        credentialId: "cred-zero", modelId: "gpt-4.1", supportsVision: false, contextWindow: null, reasoningLevelsJson: null,
        inputCostPerMillion: 0, outputCostPerMillion: 0, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null, customPricingUpdatedAt: clearedAt,
      },
      {
        credentialId: "cred-org-cleared", modelId: "gpt-4.1", supportsVision: false, contextWindow: null, reasoningLevelsJson: null,
        inputCostPerMillion: null, outputCostPerMillion: null, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null, customPricingUpdatedAt: clearedAt,
      },
    ];

    const costFor = async (credential: typeof credA | typeof orgCleared) => {
      const caps = await resolveChatModelCapabilities({ credential, modelId: "gpt-4.1", userId: "alice" });
      expect(caps.pricingOverride).toBeNull();
      return prepareCompletedStep({
        step: baseStep, modelId: "gpt-4.1", isCustom: caps.isCustom, catalogEntry: caps.catalogEntry,
        pricingOverride: caps.pricingOverride, endpointPricing: caps.endpointPricing, sourceProvider: credential.provider, userId: "alice",
      }).metrics.costUsd;
    };

    expect(await costFor(credA)).toBeCloseTo(2.8, 6);
    expect(await costFor(credB)).toBeCloseTo(6.5, 6);
    expect(await costFor(credCleared)).toBe(0);
    expect(await costFor(credZero)).toBe(0);
    expect(await costFor(orgCleared)).toBe(0);
  });
});
