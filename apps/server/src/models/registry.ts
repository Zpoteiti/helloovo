import type { LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import type { ModelCapability, ProviderKind } from "@helloovo/shared";
import { decryptAtRest } from "../lib/crypto.js";
import { safeFetch } from "../lib/safe-fetch.js";

export class CapabilityMismatchError extends Error {
  readonly code = "capability_mismatch";
  readonly status = 400;
  constructor(
    public readonly credentialCapability: ModelCapability,
    public readonly requestedCapability: ModelCapability,
  ) {
    super(
      `Credential capability "${credentialCapability}" cannot be used for "${requestedCapability}"`,
    );
    this.name = "CapabilityMismatchError";
  }
}

export class ProviderConfigError extends Error {
  readonly code = "invalid_provider_config";
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "ProviderConfigError";
  }
}

export interface CredentialMaterial {
  id: string;
  provider: ProviderKind;
  capability: ModelCapability;
  baseUrl?: string | null;
  encryptedApiKey?: string | null;
  /** Plaintext key when already decrypted in memory. */
  apiKey?: string;
  label?: string;
}

export interface CreateModelOptions {
  capability?: Extract<ModelCapability, "chat" | "fast_decision">;
  apiKey?: string;
  fetch?: typeof fetch;
}

export function resolveCredentialApiKey(
  credential: CredentialMaterial,
  explicitApiKey?: string,
): string {
  if (explicitApiKey) return explicitApiKey;
  if (credential.apiKey) return credential.apiKey;
  if (credential.encryptedApiKey) return decryptAtRest(credential.encryptedApiKey);
  throw new ProviderConfigError("Provider credential has no API key");
}

/**
 * Explicit AI SDK provider factory. There is no hidden gateway, and capability
 * isolation is enforced before any provider object is constructed:
 * a `voice_realtime` credential can NEVER instantiate a chat model.
 */
export function createLanguageModel(
  credential: CredentialMaterial,
  modelId: string,
  options: CreateModelOptions = {},
): LanguageModel {
  const requestedCapability = options.capability ?? "chat";
  if (credential.capability !== requestedCapability) {
    throw new CapabilityMismatchError(
      credential.capability,
      requestedCapability,
    );
  }
  const apiKey = resolveCredentialApiKey(credential, options.apiKey);
  const providerFetch = (options.fetch ?? safeFetch) as never;
  const baseURL = credential.baseUrl?.trim() || undefined;

  switch (credential.provider) {
    case "openai": {
      const provider = createOpenAI({ apiKey, baseURL, fetch: providerFetch });
      return provider(modelId);
    }
    case "anthropic": {
      const provider = createAnthropic({ apiKey, baseURL, fetch: providerFetch });
      return provider(modelId);
    }
    case "google": {
      const provider = createGoogle({ apiKey, baseURL, fetch: providerFetch });
      return provider(modelId);
    }
    case "openai_compatible": {
      if (!baseURL) {
        throw new ProviderConfigError(
          "openai_compatible credentials require a baseUrl",
        );
      }
      const provider = createOpenAICompatible({
        name: "openai-compatible",
        baseURL,
        apiKey,
        fetch: providerFetch,
      });
      return provider(modelId);
    }
  }
}
