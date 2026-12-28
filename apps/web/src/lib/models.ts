import {
  PROVIDER_PRESETS,
  findProviderPreset,
  findProviderPresetForCredential,
  type ProviderPreset,
} from "@helloovo/shared";
import type { ModelCapability, PermissionMode } from "./types";
import type { TranslationKey } from "./i18n-en";

export { PROVIDER_PRESETS, findProviderPreset, findProviderPresetForCredential };
export type { ProviderPreset };

export const CAPABILITIES: ModelCapability[] = ["chat", "voice_realtime"];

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
