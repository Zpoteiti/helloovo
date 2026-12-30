import {
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
} from "@helloovo/shared";
import { providerLabel } from "./models";
import type { CatalogEntry, ProviderCredential, VoiceModelOption } from "./types";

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

export function findPickerCredential(sources: readonly Source[], id?: string) {
  if (!id) return;
  for (const source of sources) {
    const credential = source.credentials.find((item) => item.id === id);
    if (credential) return { source, credential };
  }
}

export function mergeCatalogModels(
  credential: ProviderCredential,
  catalog: readonly CatalogEntry[],
): ModelOption[] {
  const { provider, baseUrl } = credential;
  const modelIds = credential.modelIds ?? [];
  const preset = findProviderPresetForCredential(provider, baseUrl);
  const endpointById = new Map((credential.endpoints ?? []).map((ep) => [ep.modelId, ep]));
  if (preset?.isCustom) {
    // Custom IDs may overlap with official models, but never inherit their metadata.
    const ids = new Set([...endpointById.keys(), ...modelIds]);
    return Array.from(ids).filter(Boolean).map((modelId) => {
      const contextWindow = endpointById.get(modelId)?.contextWindow;
      return { modelId, name: modelId, ...(contextWindow ? { contextWindow } : {}) };
    });
  }

  const normalized = (value?: string) => (value ?? "").toLowerCase().replace(/[^a-z]/g, "");
  const normalizedProvider = normalized(provider);
  function matches(entry: CatalogEntry) {
    if (preset?.litellmProviders.length) {
      return entry.litellmProvider
        ? preset.litellmProviders.includes(entry.litellmProvider.toLowerCase())
        : entry.provider === preset.provider;
    }
    const entryProvider = normalized(entry.provider);
    return !entryProvider || !normalizedProvider || entryProvider === normalizedProvider;
  }

  const byId = new Map<string, CatalogEntry>();
  for (const entry of catalog) {
    const rawId = entry.modelId || (entry as { id?: string }).id;
    if (!rawId || !matches(entry)) continue;
    const apiId = stripLitellmProviderPrefix(rawId, entry.litellmProvider);
    if (!byId.has(apiId)) byId.set(apiId, entry);
    // Explicit credentials can use the raw ID. Browsing the catalog only lists API IDs.
    if (modelIds.length && !byId.has(rawId)) byId.set(rawId, entry);
  }
  const ids = modelIds.length ? modelIds.filter(Boolean) : Array.from(byId.keys());
  const options = ids.map((modelId) => {
    const entry = byId.get(modelId);
    return {
      modelId,
      name: entry?.displayName || entry?.name || modelId,
      contextWindow: (modelIds.length ? endpointById.get(modelId)?.contextWindow : null)
        ?? entry?.contextWindow,
    };
  });
  if (modelIds.length) return options;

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

// Build once for a catalog/credential change. Search and star toggles only filter these rows.
export function buildModelOptions(
  sources: readonly Source[],
  catalog: readonly CatalogEntry[],
  only?: ProviderCredential,
) {
  return sources.flatMap((source) =>
    source.credentials.flatMap((credential) => {
      if (only && only.id !== credential.id) return [];
      const provider = providerLabel(credential.provider, credential.baseUrl);
      const context = `${credential.label} ${provider} ${source.name}`;
      return mergeCatalogModels(credential, catalog).map((model) => ({
        credential,
        model,
        key: `${credential.id}:${model.modelId}`,
        search: `${model.modelId} ${model.name} ${context}`.toLowerCase(),
      }));
    }),
  );
}

export function buildVoiceModelSources(
  models: readonly VoiceModelOption[],
  labels: { personal: string; shared: string },
): Source[] {
  const buckets = new Map<string, { name: string; creds: Map<string, ProviderCredential> }>();

  const ensureBucket = (id: string, name: string) => {
    let bucket = buckets.get(id);
    if (!bucket) {
      bucket = { name, creds: new Map() };
      buckets.set(id, bucket);
    }
    return bucket;
  };

  for (const item of models) {
    const sourceId =
      item.scope === "personal"
        ? "personal"
        : item.scope === "org" && item.orgId
          ? item.orgId
          : "shared";
    const sourceName =
      item.scope === "personal"
        ? labels.personal
        : item.orgName || labels.shared;
    const bucket = ensureBucket(sourceId, sourceName);
    const existing = bucket.creds.get(item.credentialId);
    if (existing) {
      if (!existing.modelIds?.includes(item.modelId)) {
        existing.modelIds = [...(existing.modelIds ?? []), item.modelId];
      }
    } else {
      bucket.creds.set(item.credentialId, {
        id: item.credentialId,
        label: item.label,
        orgId: item.orgId,
        orgName: item.orgName,
        provider: item.provider,
        capability: "voice_realtime",
        modelIds: [item.modelId],
        isShared: item.scope === "shared",
      });
    }
  }

  const orderedIds = Array.from(buckets.keys()).sort((a, b) => {
    if (a === "personal") return -1;
    if (b === "personal") return 1;
    if (a === "shared") return 1;
    if (b === "shared") return -1;
    return (buckets.get(a)?.name ?? a).localeCompare(buckets.get(b)?.name ?? b);
  });

  return orderedIds
    .map((id) => {
      const bucket = buckets.get(id)!;
      return {
        id,
        name: bucket.name,
        credentials: Array.from(bucket.creds.values()),
      };
    })
    .filter((source) => source.credentials.length > 0);
}

export interface PopoverRect {
  top: number;
  bottom: number;
  left: number;
  right: number;
}

export function computeDesktopPopoverStyle(input: {
  trigger: PopoverRect;
  desiredWidth: number;
  placement: "top" | "bottom";
  align: "left" | "right";
  viewportWidth: number;
  viewportHeight: number;
  margin?: number;
  gap?: number;
}): {
  width: number;
  left: number;
  top?: number;
  bottom?: number;
  maxHeight: number;
} {
  const margin = input.margin ?? 12;
  const gap = input.gap ?? 8;
  const width = Math.max(240, Math.min(input.desiredWidth, input.viewportWidth - margin * 2));
  const preferredLeft =
    input.align === "right" ? input.trigger.right - width : input.trigger.left;
  const maxLeft = Math.max(margin, input.viewportWidth - width - margin);
  const left = Math.min(Math.max(margin, preferredLeft), maxLeft);

  const spaceBelow = input.viewportHeight - input.trigger.bottom - gap - margin;
  const spaceAbove = input.trigger.top - gap - margin;
  const preferTop = input.placement === "top";
  const openUp =
    preferTop
      ? spaceAbove >= 220 || spaceAbove >= spaceBelow
      : spaceBelow < 220 && spaceAbove > spaceBelow;

  if (openUp) {
    return {
      width,
      left,
      bottom: Math.max(margin, input.viewportHeight - input.trigger.top + gap),
      maxHeight: Math.max(180, Math.min(460, spaceAbove)),
    };
  }
  return {
    width,
    left,
    top: Math.max(margin, input.trigger.bottom + gap),
    maxHeight: Math.max(180, Math.min(460, spaceBelow)),
  };
}
