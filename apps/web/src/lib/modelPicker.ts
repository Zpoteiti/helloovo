import {
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
} from "@helloovo/shared";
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
