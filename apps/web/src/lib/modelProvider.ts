import { CONCRETE_REASONING_TIERS } from "./models";
import type {
  DiscoveredModel,
  ModelEndpointConfig,
  PricingOverride,
  ProviderCredential,
  ProviderCredentialEndpoint,
} from "./types";

type EndpointPriceLike = {
  id?: string;
  inputCostPerMillion?: number | null;
  outputCostPerMillion?: number | null;
  cacheReadCostPerMillion?: number | null;
  cacheWriteCostPerMillion?: number | null;
};

const EMPTY_PRICES = {
  inputCostPerMillion: null,
  outputCostPerMillion: null,
  cacheReadCostPerMillion: null,
  cacheWriteCostPerMillion: null,
};

function hasEndpointPricing(ep?: ProviderCredentialEndpoint): boolean {
  return Boolean(
    ep && (
      ep.customPricingUpdatedAt != null ||
      ep.inputCostPerMillion != null ||
      ep.outputCostPerMillion != null ||
      ep.cacheReadCostPerMillion != null ||
      ep.cacheWriteCostPerMillion != null
    ),
  );
}

function priceText(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? String(value) : "";
}

function priceOrNull(value: string) {
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function endpointDraft(model: DiscoveredModel, price?: EndpointPriceLike, discovered = false) {
  const contextWindowRaw = model.contextWindow && model.contextWindow > 0 ? String(model.contextWindow) : "";
  const reasoningLevels = Array.isArray(model.reasoningLevels)
    ? [...new Set(model.reasoningLevels.filter((tier) => CONCRETE_REASONING_TIERS.includes(tier)))]
    : [];
  return {
    modelId: model.id,
    supportsVision: model.supportsVision === true,
    contextWindowRaw,
    reasoningLevels,
    fromModelsEndpoint: discovered && Boolean(
      model.supportsVision !== undefined || contextWindowRaw || reasoningLevels.length,
    ),
    inputCostRaw: priceText(price?.inputCostPerMillion),
    outputCostRaw: priceText(price?.outputCostPerMillion),
    cacheReadRaw: priceText(price?.cacheReadCostPerMillion),
    cacheWriteRaw: priceText(price?.cacheWriteCostPerMillion),
    pricingOverrideId: price?.id,
  };
}

export type CustomEndpointDraft = ReturnType<typeof endpointDraft>;

export function legacyOverridesForCredential(
  cred: ProviderCredential,
  credentials: readonly ProviderCredential[],
  overrides: readonly PricingOverride[],
): Map<string, PricingOverride> {
  const map = new Map<string, PricingOverride>();
  const label = cred.label.trim();
  if (!label || cred.orgId || cred.isShared || cred.isGlobal) return map;
  const labelCount = credentials.filter(
    (item) => !item.orgId && !item.isShared && !item.isGlobal && item.label.trim() === label,
  ).length;
  if (labelCount > 1) return map;
  for (const row of overrides) {
    if (row.provider?.trim() === label) {
      map.set(row.modelId, row);
    }
  }
  return map;
}

export function credentialToDrafts(
  cred: ProviderCredential,
  overrides?: ReadonlyMap<string, PricingOverride>,
) {
  const canUseLegacy = Boolean(overrides && !cred.orgId && !cred.isShared && !cred.isGlobal);
  const label = cred.label.trim();
  const models: Array<{ model: DiscoveredModel; ep?: ProviderCredentialEndpoint }> = cred.endpoints?.length
    ? cred.endpoints.map((ep) => ({ model: { ...ep, id: ep.modelId }, ep }))
    : (cred.modelIds ?? []).filter(Boolean).map((id) => ({ model: { id, supportsVision: cred.supportsVision } }));
  return models.map(({ model, ep }) => {
    if (hasEndpointPricing(ep)) return endpointDraft(model, ep);
    const candidate = canUseLegacy
      ? overrides!.get(model.id) ?? overrides!.get(model.id.toLowerCase())
      : undefined;
    const legacy = candidate && (
      candidate.provider === undefined ||
      (candidate.provider?.trim() === label && candidate.modelId === model.id)
    )
      ? candidate
      : undefined;
    return endpointDraft(model, legacy);
  });
}

export function addModels(
  drafts: CustomEndpointDraft[],
  models: readonly DiscoveredModel[],
  overrides?: ReadonlyMap<string, PricingOverride>,
) {
  const ids = new Set(drafts.map((item) => item.modelId.toLowerCase()));
  const next = [...drafts];
  for (const model of models) {
    const id = model.id.trim();
    const key = id.toLowerCase();
    if (!id || ids.has(key)) continue;
    ids.add(key);
    next.push(endpointDraft({ ...model, id }, overrides?.get(key), true));
  }
  return next.length === drafts.length ? drafts : next;
}

export function draftsToEndpoints(
  drafts: CustomEndpointDraft[],
  includePricing = false,
): ModelEndpointConfig[] {
  return drafts.map((draft) => {
    const context = Number.parseInt(draft.contextWindowRaw, 10);
    return {
      modelId: draft.modelId.trim(),
      supportsVision: draft.supportsVision,
      contextWindow: Number.isFinite(context) && context > 0 ? Math.min(10_000_000, context) : null,
      reasoningLevels: draft.reasoningLevels.length ? [...new Set(draft.reasoningLevels)] : null,
      ...(includePricing ? (draftPrices(draft) ?? EMPTY_PRICES) : {}),
    };
  }).filter((endpoint) => endpoint.modelId);
}

export function draftPrices(draft: CustomEndpointDraft) {
  const prices = {
    inputCostPerMillion: priceOrNull(draft.inputCostRaw),
    outputCostPerMillion: priceOrNull(draft.outputCostRaw),
    cacheReadCostPerMillion: priceOrNull(draft.cacheReadRaw),
    cacheWriteCostPerMillion: priceOrNull(draft.cacheWriteRaw),
  };
  return Object.values(prices).some((price) => price !== null) ? prices : null;
}
