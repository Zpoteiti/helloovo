import type { ProviderKind } from "./enums.js";

export interface ProviderPreset {
  id: string;
  label: string;
  provider: ProviderKind;
  /** Default API base URL sent when saving an openai_compatible preset; null uses SDK default. */
  baseUrl: string | null;
  /** Display-only default URL shown as a placeholder hint in the UI. */
  displayBaseUrl: string;
  /** Matching `litellm_provider` values in LiteLLM's model_prices_and_context_window.json. */
  litellmProviders: readonly string[];
  modelPlaceholder: string;
  isCustom?: boolean;
}

export const PROVIDER_PRESETS: readonly ProviderPreset[] = [
  {
    id: "openai",
    label: "OpenAI",
    provider: "openai",
    baseUrl: null,
    displayBaseUrl: "https://api.openai.com/v1",
    litellmProviders: ["openai"],
    modelPlaceholder: "gpt-4.1, gpt-4.1-mini, o3",
  },
  {
    id: "anthropic",
    label: "Anthropic",
    provider: "anthropic",
    baseUrl: null,
    displayBaseUrl: "https://api.anthropic.com",
    litellmProviders: ["anthropic"],
    modelPlaceholder: "claude-sonnet-4-5, claude-haiku-4-5",
  },
  {
    id: "google",
    label: "Google",
    provider: "google",
    baseUrl: null,
    displayBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    litellmProviders: ["gemini", "google", "google_ai_studio"],
    modelPlaceholder: "gemini-3.5-flash-lite, gemini-3.5-flash",
  },
  {
    id: "deepseek",
    label: "DeepSeek",
    provider: "openai_compatible",
    baseUrl: "https://api.deepseek.com/v1",
    displayBaseUrl: "https://api.deepseek.com/v1",
    litellmProviders: ["deepseek"],
    modelPlaceholder: "deepseek-chat, deepseek-reasoner",
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    provider: "openai_compatible",
    baseUrl: "https://openrouter.ai/api/v1",
    displayBaseUrl: "https://openrouter.ai/api/v1",
    litellmProviders: ["openrouter"],
    modelPlaceholder: "anthropic/claude-sonnet-4.5, openai/gpt-4.1",
  },
  {
    id: "vercel_ai_gateway",
    label: "Vercel AI Gateway",
    provider: "openai_compatible",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    displayBaseUrl: "https://ai-gateway.vercel.sh/v1",
    litellmProviders: ["vercel_ai_gateway"],
    modelPlaceholder: "openai/gpt-4o, anthropic/claude-sonnet-4-5, google/gemini-3.5-flash-lite",
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    provider: "openai_compatible",
    baseUrl: "https://api.x.ai/v1",
    displayBaseUrl: "https://api.x.ai/v1",
    litellmProviders: ["xai"],
    modelPlaceholder: "grok-3, grok-3-mini",
  },
  {
    id: "groq",
    label: "Groq",
    provider: "openai_compatible",
    baseUrl: "https://api.groq.com/openai/v1",
    displayBaseUrl: "https://api.groq.com/openai/v1",
    litellmProviders: ["groq"],
    modelPlaceholder: "llama-3.3-70b-versatile",
  },
  {
    id: "mistral",
    label: "Mistral",
    provider: "openai_compatible",
    baseUrl: "https://api.mistral.ai/v1",
    displayBaseUrl: "https://api.mistral.ai/v1",
    litellmProviders: ["mistral"],
    modelPlaceholder: "mistral-large-latest",
  },
  {
    id: "moonshot",
    label: "Moonshot (Kimi)",
    provider: "openai_compatible",
    baseUrl: "https://api.moonshot.cn/v1",
    displayBaseUrl: "https://api.moonshot.cn/v1",
    litellmProviders: ["moonshot"],
    modelPlaceholder: "kimi-k2, moonshot-v1-auto",
  },
  {
    id: "zhipu",
    label: "Zhipu (GLM)",
    provider: "openai_compatible",
    baseUrl: "https://open.bigmodel.cn/api/paas/v4",
    displayBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    litellmProviders: ["zhipu", "zai"],
    modelPlaceholder: "glm-4.5, glm-4.5-air",
  },
  {
    id: "minimax",
    label: "MiniMax",
    provider: "openai_compatible",
    baseUrl: "https://api.minimax.io/v1",
    displayBaseUrl: "https://api.minimax.io/v1",
    litellmProviders: ["minimax"],
    modelPlaceholder: "MiniMax-M1",
  },
  {
    id: "dashscope",
    label: "Qwen (DashScope)",
    provider: "openai_compatible",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    displayBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    litellmProviders: ["dashscope"],
    modelPlaceholder: "qwen-max, qwen-plus",
  },
  {
    id: "siliconflow",
    label: "SiliconFlow",
    provider: "openai_compatible",
    baseUrl: "https://api.siliconflow.cn/v1",
    displayBaseUrl: "https://api.siliconflow.cn/v1",
    litellmProviders: ["siliconflow"],
    modelPlaceholder: "deepseek-ai/DeepSeek-V3",
  },
  {
    id: "together",
    label: "Together AI",
    provider: "openai_compatible",
    baseUrl: "https://api.together.xyz/v1",
    displayBaseUrl: "https://api.together.xyz/v1",
    litellmProviders: ["together_ai"],
    modelPlaceholder: "meta-llama/Llama-3.3-70B-Instruct-Turbo",
  },
  {
    id: "fireworks",
    label: "Fireworks AI",
    provider: "openai_compatible",
    baseUrl: "https://api.fireworks.ai/inference/v1",
    displayBaseUrl: "https://api.fireworks.ai/inference/v1",
    litellmProviders: ["fireworks_ai"],
    modelPlaceholder: "accounts/fireworks/models/deepseek-v3",
  },
  {
    id: "openai_compatible",
    label: "Custom OpenAI-compatible",
    provider: "openai_compatible",
    baseUrl: null,
    displayBaseUrl: "https://your-provider.example/v1",
    litellmProviders: [],
    modelPlaceholder: "my-model, my-fast-model",
    isCustom: true,
  },
];

export function findProviderPreset(id: string | null | undefined): ProviderPreset {
  return (
    PROVIDER_PRESETS.find((preset) => preset.id === id) ??
    PROVIDER_PRESETS[0]!
  );
}

function normalizeUrlForMatch(url: string | null | undefined): string {
  return (url ?? "").trim().toLowerCase().replace(/\/+$/, "");
}

export function findProviderPresetForCredential(
  provider: ProviderKind | string | null | undefined,
  baseUrl?: string | null,
): ProviderPreset | undefined {
  const normalizedUrl = normalizeUrlForMatch(baseUrl);
  if (normalizedUrl) {
    const byUrl = PROVIDER_PRESETS.find(
      (preset) =>
        preset.baseUrl &&
        normalizeUrlForMatch(preset.baseUrl) === normalizedUrl,
    );
    if (byUrl) return byUrl;
    try {
      const host = new URL(normalizedUrl).hostname.toLowerCase();
      const byHost = PROVIDER_PRESETS.find((preset) => {
        if (!preset.baseUrl) return false;
        try {
          return new URL(preset.baseUrl).hostname.toLowerCase() === host;
        } catch {
          return false;
        }
      });
      if (byHost) return byHost;
    } catch {
      // Ignore malformed URL.
    }
  }
  return PROVIDER_PRESETS.find((preset) => preset.id === provider);
}

/** A wire protocol alone does not identify who sets prices. */
export function isCustomModelEndpoint(provider: string, baseUrl?: string | null) {
  const preset = findProviderPresetForCredential(provider, baseUrl);
  if (!preset || preset.isCustom) return true;
  if (!baseUrl?.trim()) return false;
  try {
    const native: Record<string, string> = {
      openai: "https://api.openai.com", anthropic: "https://api.anthropic.com",
      google: "https://generativelanguage.googleapis.com",
    };
    const origin = preset.baseUrl ? new URL(preset.baseUrl).origin : native[preset.id];
    return new URL(baseUrl).origin !== origin;
  } catch {
    return true;
  }
}

/**
 * Normalize a LiteLLM catalog model key into the ID expected by that provider's API.
 * Example: `deepseek/deepseek-chat` -> `deepseek-chat`, `openrouter/openai/gpt-4.1` -> `openai/gpt-4.1`.
 */
export function stripLitellmProviderPrefix(
  modelId: string,
  litellmProvider?: string | null,
): string {
  if (!litellmProvider) return modelId;
  const prefix = `${litellmProvider.toLowerCase()}/`;
  if (modelId.toLowerCase().startsWith(prefix)) {
    return modelId.slice(prefix.length);
  }
  return modelId;
}
