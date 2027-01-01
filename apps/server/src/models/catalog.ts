import type { ModelCapability, ProviderKind, ReasoningTier } from "@helloovo/shared";
import { safeFetch } from "../lib/safe-fetch.js";

export interface CatalogEntry {
  modelId: string;
  provider: ProviderKind;
  litellmProvider?: string;
  capabilities: ModelCapability[];
  contextWindow: number | null;
  maxOutputTokens: number | null;
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion: number | null;
  cacheWriteCostPerMillion: number | null;
  /** Optional LiteLLM tier pricing applied when total input tokens exceed 200k. */
  inputCostPerMillionAbove200k?: number;
  outputCostPerMillionAbove200k?: number;
  cacheReadCostPerMillionAbove200k?: number;
  cacheWriteCostPerMillionAbove200k?: number;
  supportsVision: boolean;
  supportsPdf?: boolean;
  supportsTools: boolean;
  supportsReasoning: boolean;
  reasoningLevels?: ReasoningTier[];
  defaultReasoningEffort?: string | null;
  source: "litellm" | "builtin";
}

const VALID_REASONING_TIERS = new Set<string>([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

/**
 * Derive exact supported thinking levels from LiteLLM catalog metadata so the
 * UI only offers levels the selected model actually supports.
 */
export function deriveReasoningLevels(
  info: Record<string, unknown>,
  supportsReasoning: boolean,
): ReasoningTier[] {
  if (!supportsReasoning) return [];
  const alwaysOn = info.thinking_always_on === true;
  const rawLevels = info.reasoning_effort_levels;
  if (Array.isArray(rawLevels) && rawLevels.length > 0) {
    const filtered = rawLevels
      .map((item) => (typeof item === "string" ? item.toLowerCase().trim() : ""))
      .filter(
        (level): level is Exclude<ReasoningTier, "provider-default"> =>
          VALID_REASONING_TIERS.has(level) && !(alwaysOn && level === "none"),
      );
    if (filtered.length > 0) {
      return ["provider-default", ...Array.from(new Set(filtered))];
    }
  }
  const levels: ReasoningTier[] = ["provider-default"];
  if (!alwaysOn && info.supports_none_reasoning_effort === true) levels.push("none");
  if (info.supports_minimal_reasoning_effort === true) levels.push("minimal");
  if (info.supports_low_reasoning_effort !== false) levels.push("low");
  levels.push("medium", "high");
  if (info.supports_xhigh_reasoning_effort === true) levels.push("xhigh");
  if (info.supports_max_reasoning_effort === true) levels.push("max");
  return levels;
}

const LITELLM_CATALOG_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";

const REALTIME_FALLBACK_RE =
  /(realtime|native-audio|(?:^|[-_/])live(?:[-_/]|$)|audio-preview)/;

function entry(
  input: Omit<CatalogEntry, "capabilities" | "source"> & { source?: CatalogEntry["source"] },
  hints: { mode?: string; supportedEndpoints?: string[] } = {},
): CatalogEntry {
  return {
    ...input,
    capabilities: inferCapabilities(input.modelId, {
      supportsVision: input.supportsVision,
      inputCostPerMillion: input.inputCostPerMillion,
      mode: hints.mode,
      supportedEndpoints: hints.supportedEndpoints,
    }),
    source: input.source ?? "builtin",
  };
}

const BUILTIN_SNAPSHOT: CatalogEntry[] = [
  entry({
    modelId: "gpt-4.1",
    provider: "openai",
    litellmProvider: "openai",
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    inputCostPerMillion: 2,
    outputCostPerMillion: 8,
    cacheReadCostPerMillion: 0.5,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: false,
  }),
  entry({
    modelId: "gpt-4.1-mini",
    provider: "openai",
    litellmProvider: "openai",
    contextWindow: 1_047_576,
    maxOutputTokens: 32_768,
    inputCostPerMillion: 0.4,
    outputCostPerMillion: 1.6,
    cacheReadCostPerMillion: 0.1,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: false,
  }),
  entry({
    modelId: "gpt-4o",
    provider: "openai",
    litellmProvider: "openai",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    inputCostPerMillion: 2.5,
    outputCostPerMillion: 10,
    cacheReadCostPerMillion: 1.25,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: false,
  }),
  entry({
    modelId: "gpt-4o-mini",
    provider: "openai",
    litellmProvider: "openai",
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    inputCostPerMillion: 0.15,
    outputCostPerMillion: 0.6,
    cacheReadCostPerMillion: 0.075,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: false,
  }),
  entry({
    modelId: "claude-sonnet-4-5",
    provider: "anthropic",
    litellmProvider: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    inputCostPerMillion: 3,
    outputCostPerMillion: 15,
    cacheReadCostPerMillion: 0.3,
    cacheWriteCostPerMillion: 3.75,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: true,
  }),
  entry({
    modelId: "claude-haiku-4-5",
    provider: "anthropic",
    litellmProvider: "anthropic",
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    inputCostPerMillion: 1,
    outputCostPerMillion: 5,
    cacheReadCostPerMillion: 0.1,
    cacheWriteCostPerMillion: 1.25,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: true,
  }),
  entry({
    modelId: "gemini-3.5-flash-lite",
    provider: "google",
    litellmProvider: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    inputCostPerMillion: 0.2,
    outputCostPerMillion: 1.5,
    cacheReadCostPerMillion: 0.05,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: true,
  }),
  entry({
    modelId: "gemini-2.5-flash",
    provider: "google",
    litellmProvider: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    inputCostPerMillion: 0.3,
    outputCostPerMillion: 2.5,
    cacheReadCostPerMillion: 0.075,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: true,
  }),
  entry({
    modelId: "gemini-2.5-pro",
    provider: "google",
    litellmProvider: "gemini",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    inputCostPerMillion: 1.25,
    outputCostPerMillion: 10,
    cacheReadCostPerMillion: 0.3125,
    cacheWriteCostPerMillion: null,
    supportsVision: true,
    supportsPdf: true,
    supportsTools: true,
    supportsReasoning: true,
  }),
  entry(
    {
      modelId: "gpt-realtime-2.1",
      provider: "openai",
      litellmProvider: "openai",
      contextWindow: 128_000,
      maxOutputTokens: 32_000,
      inputCostPerMillion: 4,
      outputCostPerMillion: 24,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: false,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gpt-realtime-2.1-mini",
      provider: "openai",
      litellmProvider: "openai",
      contextWindow: 128_000,
      maxOutputTokens: 32_000,
      inputCostPerMillion: 0.6,
      outputCostPerMillion: 2.4,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: false,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gpt-realtime",
      provider: "openai",
      litellmProvider: "openai",
      contextWindow: 32_000,
      maxOutputTokens: 4_096,
      inputCostPerMillion: 4,
      outputCostPerMillion: 16,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: false,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gpt-realtime-mini",
      provider: "openai",
      litellmProvider: "openai",
      contextWindow: 32_000,
      maxOutputTokens: 4_096,
      inputCostPerMillion: 0.6,
      outputCostPerMillion: 2.4,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: false,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gemini-2.5-flash-native-audio-latest",
      provider: "google",
      litellmProvider: "gemini",
      contextWindow: 131_072,
      maxOutputTokens: 8_192,
      inputCostPerMillion: 0.5,
      outputCostPerMillion: 2,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: true,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gemini-3.8-live",
      provider: "google",
      litellmProvider: "gemini",
      contextWindow: 131_072,
      maxOutputTokens: 65_536,
      inputCostPerMillion: 0.75,
      outputCostPerMillion: 4.5,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: true,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gemini-4-live",
      provider: "google",
      litellmProvider: "gemini",
      contextWindow: 131_072,
      maxOutputTokens: 65_536,
      inputCostPerMillion: 0.75,
      outputCostPerMillion: 4.5,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: true,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry(
    {
      modelId: "gemini-live-1",
      provider: "google",
      litellmProvider: "gemini",
      contextWindow: 131_072,
      maxOutputTokens: 65_536,
      inputCostPerMillion: 0.75,
      outputCostPerMillion: 4.5,
      cacheReadCostPerMillion: null,
      cacheWriteCostPerMillion: null,
      supportsVision: true,
      supportsPdf: false,
      supportsTools: true,
      supportsReasoning: false,
    },
    { mode: "realtime" },
  ),
  entry({
    modelId: "deepseek-chat",
    provider: "openai_compatible",
    litellmProvider: "deepseek",
    contextWindow: 128_000,
    maxOutputTokens: 8_192,
    inputCostPerMillion: 0.27,
    outputCostPerMillion: 1.1,
    cacheReadCostPerMillion: 0.07,
    cacheWriteCostPerMillion: null,
    supportsVision: false,
    supportsPdf: false,
    supportsTools: true,
    supportsReasoning: false,
  }),
  entry({
    modelId: "deepseek-reasoner",
    provider: "openai_compatible",
    litellmProvider: "deepseek",
    contextWindow: 128_000,
    maxOutputTokens: 64_000,
    inputCostPerMillion: 0.55,
    outputCostPerMillion: 2.19,
    cacheReadCostPerMillion: 0.14,
    cacheWriteCostPerMillion: null,
    supportsVision: false,
    supportsPdf: false,
    supportsTools: true,
    supportsReasoning: true,
  }),
];

/**
 * Check whether a model is a realtime/live bidirectional voice model.
 * Authoritative LiteLLM metadata (`mode`, `supported_endpoints`) wins over
 * name-based fallback heuristics.
 */
function isRealtimeModel(
  modelId: string,
  hints: { mode?: string; supportedEndpoints?: string[] } = {},
): boolean {
  const mode = hints.mode?.toLowerCase().trim();
  if (mode === "realtime") return true;
  if (
    hints.supportedEndpoints?.some((ep) =>
      ep.toLowerCase().trim().startsWith("/v1/realtime"),
    )
  ) {
    return true;
  }
  return REALTIME_FALLBACK_RE.test(modelId.toLowerCase());
}

/**
 * Capability inference strictly separates voice_realtime from chat so a
 * realtime voice credential can never instantiate expensive chat models.
 */
export function inferCapabilities(
  modelId: string,
  hints: {
    supportsVision?: boolean;
    inputCostPerMillion?: number;
    mode?: string;
    supportedEndpoints?: string[];
  } = {},
): ModelCapability[] {
  if (isRealtimeModel(modelId, hints)) return ["voice_realtime"];
  return ["chat"];
}

export function mapLitellmProvider(provider: string | undefined): ProviderKind {
  const lower = (provider ?? "").toLowerCase();
  if (lower.includes("anthropic")) return "anthropic";
  if (lower.includes("gemini") || lower.includes("vertex") || lower.includes("google")) {
    return "google";
  }
  if (lower === "openai" || lower.startsWith("openai/")) return "openai";
  return "openai_compatible";
}

export function parseLitellmCatalog(
  raw: Record<string, unknown>,
): CatalogEntry[] {
  const entries: CatalogEntry[] = [];
  for (const [modelId, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const info = value as Record<string, unknown>;
    const mode = typeof info.mode === "string" ? info.mode.toLowerCase().trim() : "chat";
    const supportedEndpoints = Array.isArray(info.supported_endpoints)
      ? info.supported_endpoints.filter((ep): ep is string => typeof ep === "string")
      : undefined;
    if (mode === "audio_transcription" || mode === "audio_speech") continue;
    const realtime = isRealtimeModel(modelId, { mode, supportedEndpoints });
    if (!realtime && !["chat", "responses"].includes(mode)) continue;
    const inputPerToken = numberOrUndefined(info.input_cost_per_token);
    const outputPerToken = numberOrUndefined(info.output_cost_per_token);
    const cacheRead = numberOrUndefined(info.cache_read_input_token_cost);
    const cacheWrite = numberOrUndefined(info.cache_creation_input_token_cost);
    const inputAbove200k = numberOrUndefined(
      info.input_cost_per_token_above_200k_tokens,
    );
    const outputAbove200k = numberOrUndefined(
      info.output_cost_per_token_above_200k_tokens,
    );
    const cacheReadAbove200k = numberOrUndefined(
      info.cache_read_input_token_cost_above_200k_tokens,
    );
    const cacheWriteAbove200k = numberOrUndefined(
      info.cache_creation_input_token_cost_above_200k_tokens,
    );
    const rawLitellmProvider =
      typeof info.litellm_provider === "string"
        ? info.litellm_provider.toLowerCase()
        : undefined;
    const provider = mapLitellmProvider(rawLitellmProvider);
    const supportsReasoning = Boolean(info.supports_reasoning);
    const defaultReasoningEffort =
      typeof info.default_reasoning_effort === "string"
        ? info.default_reasoning_effort.toLowerCase().trim()
        : null;
    entries.push(
      entry(
        {
          modelId,
          provider,
          litellmProvider: rawLitellmProvider,
          contextWindow: numberOrUndefined(info.max_input_tokens) ?? numberOrUndefined(info.max_tokens) ?? null,
          maxOutputTokens: numberOrUndefined(info.max_output_tokens) ?? null,
          inputCostPerMillion: (inputPerToken ?? 0) * 1_000_000,
          outputCostPerMillion: (outputPerToken ?? 0) * 1_000_000,
          cacheReadCostPerMillion:
            cacheRead !== undefined ? cacheRead * 1_000_000 : null,
          cacheWriteCostPerMillion:
            cacheWrite !== undefined ? cacheWrite * 1_000_000 : null,
          ...(inputAbove200k !== undefined
            ? { inputCostPerMillionAbove200k: inputAbove200k * 1_000_000 }
            : {}),
          ...(outputAbove200k !== undefined
            ? { outputCostPerMillionAbove200k: outputAbove200k * 1_000_000 }
            : {}),
          ...(cacheReadAbove200k !== undefined
            ? { cacheReadCostPerMillionAbove200k: cacheReadAbove200k * 1_000_000 }
            : {}),
          ...(cacheWriteAbove200k !== undefined
            ? { cacheWriteCostPerMillionAbove200k: cacheWriteAbove200k * 1_000_000 }
            : {}),
          supportsVision: Boolean(info.supports_vision),
          supportsPdf:
            typeof info.supports_pdf_input === "boolean"
              ? info.supports_pdf_input
              : undefined,
          supportsTools: Boolean(info.supports_function_calling ?? true),
          supportsReasoning,
          reasoningLevels: deriveReasoningLevels(info, supportsReasoning),
          defaultReasoningEffort,
          source: "litellm",
        },
        { mode, supportedEndpoints },
      ),
    );
  }
  return entries;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

let catalogCache: CatalogEntry[] = BUILTIN_SNAPSHOT;
let catalogUpdatedAt = 0;
let refreshTimer: NodeJS.Timeout | null = null;
let refreshInFlight: Promise<boolean> | null = null;

export function getModelCatalog(capability?: ModelCapability): CatalogEntry[] {
  if (!capability) return catalogCache.slice();
  return catalogCache.filter((item) => item.capabilities.includes(capability));
}

export function getCatalogUpdatedAt(): number {
  return catalogUpdatedAt;
}

export function findCatalogEntry(modelId: string): CatalogEntry | undefined {
  const lower = modelId.toLowerCase();
  return (
    catalogCache.find((item) => item.modelId.toLowerCase() === lower) ??
    catalogCache.find((item) => item.modelId.toLowerCase().endsWith(`/${lower}`))
  );
}

export async function refreshModelCatalog(
  options: { timeoutMs?: number } = {},
): Promise<boolean> {
  if (refreshInFlight) return refreshInFlight;
  refreshInFlight = (async () => {
    try {
      const response = await safeFetch(LITELLM_CATALOG_URL, {
        timeoutMs: options.timeoutMs ?? 15_000,
        headers: { accept: "application/json" },
      });
      if (!response.ok) return false;
      const raw = (await response.json()) as Record<string, unknown>;
      const entries = parseLitellmCatalog(raw);
      if (entries.length > 0) {
        catalogCache = entries;
        catalogUpdatedAt = Date.now();
        return true;
      }
      return false;
    } catch {
      return false;
    } finally {
      refreshInFlight = null;
    }
  })();
  return refreshInFlight;
}

export function startCatalogRefreshTimer(intervalMs = 24 * 60 * 60 * 1000): void {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    void refreshModelCatalog();
  }, intervalMs);
  refreshTimer.unref?.();
  void refreshModelCatalog();
}

export function stopCatalogRefreshTimer(): void {
  if (refreshTimer) clearInterval(refreshTimer);
  refreshTimer = null;
}

export interface UsageCostOverride {
  inputCostPerMillion?: number | null;
  outputCostPerMillion?: number | null;
  cacheReadCostPerMillion?: number | null;
  cacheWriteCostPerMillion?: number | null;
}

export interface ResolvedUsageRates {
  inputCostPerMillion: number;
  outputCostPerMillion: number;
  cacheReadCostPerMillion: number;
  cacheWriteCostPerMillion: number;
}

/**
 * Resolve per-million-token rates, applying LiteLLM's >200k tier when total
 * input tokens exceed the threshold and the tier fields are present.
 */
export function resolveUsageRates(input: {
  pricing?: CatalogEntry | null;
  override?: UsageCostOverride | null;
  inputTokens: number;
}): ResolvedUsageRates {
  const pricing = input.pricing ?? undefined;
  const override = input.override ?? undefined;
  const baseInput = override?.inputCostPerMillion ?? pricing?.inputCostPerMillion ?? 0;
  const baseOutput = override?.outputCostPerMillion ?? pricing?.outputCostPerMillion ?? 0;
  const baseCacheRead = override?.cacheReadCostPerMillion ?? pricing?.cacheReadCostPerMillion ?? baseInput;
  const baseCacheWrite = override?.cacheWriteCostPerMillion ?? pricing?.cacheWriteCostPerMillion ?? baseInput;
  if (input.inputTokens > 200_000 && pricing) {
    return {
      inputCostPerMillion: pricing.inputCostPerMillionAbove200k ?? baseInput,
      outputCostPerMillion: pricing.outputCostPerMillionAbove200k ?? baseOutput,
      cacheReadCostPerMillion:
        pricing.cacheReadCostPerMillionAbove200k ?? baseCacheRead,
      cacheWriteCostPerMillion:
        pricing.cacheWriteCostPerMillionAbove200k ?? baseCacheWrite,
    };
  }
  return {
    inputCostPerMillion: baseInput,
    outputCostPerMillion: baseOutput,
    cacheReadCostPerMillion: baseCacheRead,
    cacheWriteCostPerMillion: baseCacheWrite,
  };
}

export function computeUsageCost(input: {
  modelId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  override?: UsageCostOverride | null;
  pricing?: CatalogEntry | null;
}): number {
  const pricing =
    input.pricing === undefined ? findCatalogEntry(input.modelId) : input.pricing;
  const rates = resolveUsageRates({
    pricing,
    override: input.override,
    inputTokens: input.inputTokens,
  });
  const cacheRead = input.cacheReadTokens ?? 0;
  const cacheWrite = input.cacheWriteTokens ?? 0;
  const uncachedInput = Math.max(0, input.inputTokens - cacheRead - cacheWrite);
  return (
    (uncachedInput * rates.inputCostPerMillion +
      cacheRead * rates.cacheReadCostPerMillion +
      cacheWrite * rates.cacheWriteCostPerMillion +
      input.outputTokens * rates.outputCostPerMillion) /
    1_000_000
  );
}
