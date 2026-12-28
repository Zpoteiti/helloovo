import {
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
} from "@helloovo/shared";
import type { CatalogEntry, ProviderCredential } from "./types";

export const FAV_KEY = "ovo:fav-models";

export interface ModelOption {
  modelId: string;
  name: string;
  contextWindow?: number;
}

export interface Source {
  id: string;
  name: string;
  credentials: ProviderCredential[];
}

export function readFavorites(): Set<string> {
  try {
    const raw = localStorage.getItem(FAV_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    return new Set(Array.isArray(parsed) ? parsed.map(String) : []);
  } catch {
    return new Set();
  }
}

export function writeFavorites(favorites: Set<string>): void {
  try {
    localStorage.setItem(FAV_KEY, JSON.stringify(Array.from(favorites)));
  } catch {
    // Ignore storage failures.
  }
}

function entryId(entry: CatalogEntry): string {
  return entry.modelId || (entry as unknown as { id?: string }).id || "";
}

function matchesCredentialPreset(
  entry: CatalogEntry,
  credential: ProviderCredential,
): boolean {
  const preset = findProviderPresetForCredential(
    credential.provider,
    credential.baseUrl,
  );
  if (preset && !preset.isCustom && preset.litellmProviders.length > 0) {
    if (entry.litellmProvider) {
      return preset.litellmProviders.includes(entry.litellmProvider.toLowerCase());
    }
    return entry.provider === preset.provider;
  }
  const normalizedProvider = (credential.provider || "").toLowerCase().replace(/[^a-z]/g, "");
  const entryProvider = (entry.provider || "").toLowerCase().replace(/[^a-z]/g, "");
  return !entryProvider || !normalizedProvider || entryProvider === normalizedProvider;
}

export function mergeCatalogModels(
  credential: ProviderCredential,
  catalog: CatalogEntry[],
): ModelOption[] {
  const preset = findProviderPresetForCredential(
    credential.provider,
    credential.baseUrl,
  );
  if (preset?.isCustom) {
    const endpointById = new Map(
      (credential.endpoints ?? []).map((ep) => [ep.modelId, ep]),
    );
    const ids = Array.from(
      new Set([
        ...(credential.endpoints ?? []).map((ep) => ep.modelId),
        ...(credential.modelIds ?? []),
      ]),
    ).filter(Boolean);
    return ids.map((modelId) => {
      const ep = endpointById.get(modelId);
      return {
        modelId,
        name: modelId,
        ...(ep?.contextWindow ? { contextWindow: ep.contextWindow } : {}),
      };
    });
  }

  const byId = new Map<string, CatalogEntry>();
  for (const entry of catalog) {
    const rawId = entryId(entry);
    if (!rawId) continue;
    if (!matchesCredentialPreset(entry, credential)) continue;
    const apiId = stripLitellmProviderPrefix(rawId, entry.litellmProvider);
    if (!byId.has(apiId)) byId.set(apiId, entry);
    if (!byId.has(rawId)) byId.set(rawId, entry);
  }

  if (credential.modelIds && credential.modelIds.length > 0) {
    const endpointById = new Map(
      (credential.endpoints ?? []).map((ep) => [ep.modelId, ep]),
    );
    return credential.modelIds.filter(Boolean).map((modelId) => {
      const entry = byId.get(modelId);
      const ep = endpointById.get(modelId);
      return {
        modelId,
        name: entry?.displayName || entry?.name || modelId,
        contextWindow: ep?.contextWindow ?? entry?.contextWindow,
      };
    });
  }

  const seen = new Set<string>();
  const options: ModelOption[] = [];
  for (const entry of catalog) {
    const rawId = entryId(entry);
    if (!rawId || !matchesCredentialPreset(entry, credential)) continue;
    const modelId = stripLitellmProviderPrefix(rawId, entry.litellmProvider);
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    options.push({
      modelId,
      name: entry.displayName || entry.name || modelId,
      contextWindow: entry.contextWindow,
    });
  }
  const rank = (id: string): number => {
    const lower = id.toLowerCase();
    if (/(robotics|deep-research|tts|embedding|whisper|imagen|veo|audio)/.test(lower)) return 4;
    if (/(preview|exp|experimental|beta)/.test(lower)) return 3;
    if (/(gemini-3\.5|gemini-4|gemini-helium|gpt-4\.1|gpt-4o|claude-sonnet|claude-opus|claude-haiku|deepseek-chat|deepseek-reasoner)/.test(lower)) {
      return 0;
    }
    if (/gemini-2\.5/.test(lower)) return 2;
    return 1;
  };
  return options.sort((a, b) => rank(a.modelId) - rank(b.modelId) || a.modelId.localeCompare(b.modelId));
}
