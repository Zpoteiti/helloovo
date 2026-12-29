import {
  PROVIDER_PRESETS,
  findProviderPreset,
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
  type ProviderPreset,
} from "@helloovo/shared";
import type {
  CatalogEntry,
  ConcreteReasoningTier,
  ModelCapability,
  PermissionMode,
  ProviderCredential,
  ReasoningTier,
} from "./types";
import type { TranslationKey } from "./i18n-en";

export { PROVIDER_PRESETS, findProviderPreset, findProviderPresetForCredential };
export type { ProviderPreset };

export const CAPABILITIES: ModelCapability[] = ["chat", "voice_realtime"];

export const CONCRETE_REASONING_TIERS: readonly ConcreteReasoningTier[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export const REASONING_TIERS: ReadonlyArray<{
  value: ReasoningTier;
  labelKey:
    | "chat.reasoningDefault"
    | "chat.reasoningNone"
    | "chat.reasoningMinimal"
    | "chat.reasoningLow"
    | "chat.reasoningMedium"
    | "chat.reasoningHigh"
    | "chat.reasoningXhigh"
    | "chat.reasoningMax";
}> = [
  { value: "provider-default", labelKey: "chat.reasoningDefault" },
  { value: "none", labelKey: "chat.reasoningNone" },
  { value: "minimal", labelKey: "chat.reasoningMinimal" },
  { value: "low", labelKey: "chat.reasoningLow" },
  { value: "medium", labelKey: "chat.reasoningMedium" },
  { value: "high", labelKey: "chat.reasoningHigh" },
  { value: "xhigh", labelKey: "chat.reasoningXhigh" },
  { value: "max", labelKey: "chat.reasoningMax" },
];

export function reasoningTierLabelKey(tier: ReasoningTier) {
  return (
    REASONING_TIERS.find((item) => item.value === tier)?.labelKey ??
    "chat.reasoningDefault"
  );
}

export function isCustomProviderCredential(
  credential: Pick<ProviderCredential, "provider" | "baseUrl"> | null | undefined,
): boolean {
  if (!credential) return false;
  return Boolean(
    findProviderPresetForCredential(credential.provider, credential.baseUrl)?.isCustom,
  );
}

/**
 * Resolve concrete reasoning tiers available in the Composer for a selected model.
 * Custom/third-party providers NEVER fall back to LiteLLM catalog entries.
 */
export function resolveReasoningTiersForModel(
  modelId: string,
  credential:
    | Pick<ProviderCredential, "provider" | "baseUrl" | "endpoints" | "capability">
    | null
    | undefined,
  catalog: readonly CatalogEntry[],
): ReasoningTier[] {
  const isCustom = isCustomProviderCredential(credential);
  const isVoice = credential?.capability === "voice_realtime";
  const endpoint = credential?.endpoints?.find(
    (item) => item.modelId.toLowerCase() === modelId.toLowerCase(),
  );

  if (endpoint?.reasoningLevels && endpoint.reasoningLevels.length > 0) {
    const valid = endpoint.reasoningLevels.filter((tier) =>
      (CONCRETE_REASONING_TIERS as readonly string[]).includes(tier),
    );
    return ["provider-default", ...Array.from(new Set(valid))];
  }

  if (isCustom) {
    return ["provider-default"];
  }

  const targetLower = modelId.toLowerCase();
  const matched = catalog.find((entry) => {
    const bare = stripLitellmProviderPrefix(entry.modelId, entry.litellmProvider);
    return (
      entry.modelId.toLowerCase() === targetLower ||
      bare.toLowerCase() === targetLower
    );
  });
  if (!matched) {
    return isVoice ? ["provider-default"] : ["provider-default", "low", "medium", "high"];
  }
  if (matched.supportsReasoning === false) return [];
  if (matched.reasoningLevels && matched.reasoningLevels.length > 0) {
    return matched.reasoningLevels;
  }
  return isVoice ? ["provider-default"] : ["provider-default", "low", "medium", "high"];
}

export const PERMISSION_MODES: readonly PermissionMode[] = [
  "plan",
  "build",
  "unrestricted",
];

export const PERMISSION_RANK: Record<PermissionMode, number> = {
  plan: 0,
  build: 1,
  unrestricted: 2,
};

export function clampPermissionMode(
  requested: PermissionMode,
  cap: PermissionMode,
): PermissionMode {
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[cap] ? requested : cap;
}

export function permissionLabelKey(
  mode: PermissionMode,
): "chat.permissionReadOnly" | "chat.permissionAsk" | "chat.permissionTurbo" {
  if (mode === "plan") return "chat.permissionReadOnly";
  if (mode === "unrestricted") return "chat.permissionTurbo";
  return "chat.permissionAsk";
}

export function providerLabel(
  provider: string | null | undefined,
  baseUrl?: string | null,
): string {
  const found = findProviderPresetForCredential(provider, baseUrl);
  if (found && !found.isCustom) return found.label;
  if (!provider) return "OpenAI";
  return provider
    .split(/[_-]/)
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

export function capabilityTitleKey(capability: ModelCapability): TranslationKey {
  return capability === "voice_realtime" ? "settings.voiceModels" : "settings.chatModels";
}

export function capabilityDescKey(capability: ModelCapability): TranslationKey {
  return capability === "voice_realtime"
    ? "settings.voiceModelsDesc"
    : "settings.chatModelsDesc";
}
