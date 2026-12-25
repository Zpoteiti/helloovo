import {
  PROVIDER_PRESETS,
  findProviderPreset,
  findProviderPresetForCredential,
  type ProviderPreset,
} from "@helloovo/shared";
import type { ModelCapability } from "./types";
import type { TranslationKey } from "./i18n-en";

export { PROVIDER_PRESETS, findProviderPreset, findProviderPresetForCredential };
export type { ProviderPreset };

export const CAPABILITIES: ModelCapability[] = ["chat", "fast_decision", "voice_realtime"];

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

export function providerDefaultBaseUrl(presetOrProvider: string | null | undefined): string {
  return findProviderPreset(presetOrProvider).displayBaseUrl;
}

export function providerModelPlaceholder(presetOrProvider: string | null | undefined): string {
  return findProviderPreset(presetOrProvider).modelPlaceholder;
}

export function capabilityTitleKey(capability: ModelCapability): TranslationKey {
  if (capability === "fast_decision") return "settings.fastDecisionModels";
  if (capability === "voice_realtime") return "settings.realtimeVoiceModels";
  return "settings.chatModels";
}

export function capabilityDescKey(capability: ModelCapability): TranslationKey {
  if (capability === "fast_decision") return "settings.fastDecisionModelsDesc";
  if (capability === "voice_realtime") return "settings.realtimeVoiceModelsDesc";
  return "settings.chatModelsDesc";
}

export function shortCapabilityLabel(capability: ModelCapability): string {
  if (capability === "fast_decision") return "Fast decision";
  if (capability === "voice_realtime") return "Voice realtime";
  return "Chat";
}
