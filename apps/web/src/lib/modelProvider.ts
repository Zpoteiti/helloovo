import { CONCRETE_REASONING_TIERS } from "./models";
import type {
  DiscoveredModel,
  ModelEndpointConfig,
  PricingOverride,
  ProviderCredential,
} from "./types";

function priceText(value: number | null | undefined) {
  return value != null && Number.isFinite(value) ? String(value) : "";
}

function priceOrNull(value: string) {
  const parsed = Number(value);
  return value.trim() && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function endpointDraft(model: DiscoveredModel, price?: PricingOverride, discovered = false) {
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

export function credentialToDrafts(cred: ProviderCredential, overrides: ReadonlyMap<string, PricingOverride>) {
  const models = cred.endpoints?.length
    ? cred.endpoints.map((ep) => ({ ...ep, id: ep.modelId }))
    : (cred.modelIds ?? []).filter(Boolean).map((id) => ({ id, supportsVision: cred.supportsVision }));
  return models.map((model) => endpointDraft(model, overrides.get(model.id.toLowerCase())));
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

export function draftsToEndpoints(drafts: CustomEndpointDraft[]): ModelEndpointConfig[] {
  return drafts.map(({ modelId, supportsVision, contextWindowRaw, reasoningLevels }) => {
    const context = Number.parseInt(contextWindowRaw, 10);
    return {
      modelId: modelId.trim(),
      supportsVision,
      contextWindow: Number.isFinite(context) && context > 0 ? Math.min(10_000_000, context) : null,
      reasoningLevels: reasoningLevels.length ? [...new Set(reasoningLevels)] : null,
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
