import type { ModelCapability, ProviderKind } from "./types";
import type { TranslationKey } from "./i18n-en";

export const CAPABILITIES: ModelCapability[] = ["chat", "fast_decision", "voice_realtime"];

export const PROVIDER_OPTIONS: Array<{
  value: ProviderKind;
  label: string;
  baseUrl: string;
  modelPlaceholder: string;
}> = [
  {
    value: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    modelPlaceholder: "gpt-4.1, gpt-4.1-mini, o3",
  },
  {
    value: "anthropic",
    label: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    modelPlaceholder: "claude-sonnet-4-5, claude-haiku-4-5",
  },
  {
    value: "google",
    label: "Google",
    baseUrl: "https://generativelanguage.googleapis.com",
    modelPlaceholder: "gemini-2.5-pro, gemini-2.5-flash",
  },
  {
    value: "openai_compatible",
    label: "OpenAI-compatible",
    baseUrl: "https://your-provider.example/v1",
    modelPlaceholder: "my-model, my-fast-model",
  },
];

export function providerLabel(provider: string | null | undefined): string {
  const found = PROVIDER_OPTIONS.find((item) => item.value === provider);
  if (found) return found.label;
  if (!provider) return "OpenAI";
  return provider
    .split(/[_-]/)
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : part))
    .join(" ");
}

export function providerDefaultBaseUrl(provider: string | null | undefined): string {
  return PROVIDER_OPTIONS.find((item) => item.value === provider)?.baseUrl ?? "";
}

export function providerModelPlaceholder(provider: string | null | undefined): string {
  return (
    PROVIDER_OPTIONS.find((item) => item.value === provider)?.modelPlaceholder ?? "model-id"
  );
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
