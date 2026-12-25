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

export function mergeCatalogModels(
  credential: ProviderCredential,
  catalog: CatalogEntry[],
): ModelOption[] {
  const normalizedProvider = (credential.provider || "").toLowerCase().replace(/[^a-z]/g, "");
  const byId = new Map<string, CatalogEntry>();
  for (const entry of catalog) {
    const id = entryId(entry);
    if (!id) continue;
    const entryProvider = (entry.provider || "").toLowerCase().replace(/[^a-z]/g, "");
    if (!entryProvider || !normalizedProvider || entryProvider === normalizedProvider) {
      byId.set(id, entry);
    }
  }
  const ids =
    credential.modelIds && credential.modelIds.length > 0
      ? credential.modelIds
      : Array.from(byId.keys());
  return ids
    .filter(Boolean)
    .map((modelId) => {
      const entry = byId.get(modelId);
      return {
        modelId,
        name: entry?.displayName || entry?.name || modelId,
        contextWindow: entry?.contextWindow,
      };
    });
}
