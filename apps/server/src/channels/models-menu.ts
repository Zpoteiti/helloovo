import { eq, inArray } from "drizzle-orm";
import {
  ReasoningTierSchema,
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
  type ConcreteReasoningTier,
  type ModelRef,
  type ProviderKind,
  type ReasoningTier,
} from "@helloovo/shared";
import { getRedisClient } from "../infra/redis.js";
import { decryptAtRest, encryptAtRest, sha256Hex } from "../lib/crypto.js";
import { db, type Database } from "../db/index.js";
import {
  conversations,
  modelEndpoints,
  userPreferences,
} from "../db/schema.js";
import { listAccessibleProviderCredentials } from "../security/access.js";
import { findCatalogEntry, getModelCatalog } from "../models/catalog.js";
import { parseReasoningLevelsJson } from "../models/connection-test.js";
import { isGlobalProviderCredential } from "../models/system-free.js";
import { pickDefaultModelIdForCredential } from "../agent/run-resources.js";
import type { ChannelKind } from "./types.js";

export const NO_MODEL_VISIBLE_MESSAGE =
  "No model is configured yet. Please open HelloOvO Web → Settings → Models to add a provider API key, or join an organization with a shared model, then try again.";

export interface ModelCandidate {
  credentialId: string;
  credentialLabel: string;
  modelId: string;
  provider: ProviderKind;
  providerLabel: string;
  providerId: string;
  scope: "personal" | "org" | "global";
  orgId: string | null;
  orgName: string | null;
  sourceId: string;
  sourceLabel: string;
  favorite: boolean;
  isLast: boolean;
  isCustom?: boolean;
  reasoningLevels?: ConcreteReasoningTier[] | null;
}

export interface ProviderBucket {
  providerId: string;
  providerLabel: string;
  models: ModelCandidate[];
}

export interface SourceBucket {
  sourceId: string;
  sourceLabel: string;
  scope: "personal" | "org" | "global";
  providers: ProviderBucket[];
  modelCount: number;
}

export interface ModelTree {
  favorites: ModelCandidate[];
  sources: SourceBucket[];
}

export interface MenuFrame {
  level: "root" | "providers" | "models" | "search";
  sourceId?: string;
  providerId?: string;
  query?: string;
  page?: number;
}

interface MenuState {
  key: string;
  userId: string;
  frame: MenuFrame;
  backStack: MenuFrame[];
  expiresAt: number;
  busy?: boolean;
  catalogId?: string;
  messageId?: string;
}

export interface MenuResult {
  handled: true;
  reply: string;
  selectedModel?: ModelRef;
  replyMarkup?: Record<string, unknown>;
  components?: unknown[];
}

export interface ModelsMenuDeps {
  listCandidates: (
    userId: string,
    activeOrgId?: string | null,
  ) => Promise<ModelCandidate[]>;
  setDefaultModel: (userId: string, model: ModelRef, conversationId?: string) => Promise<void>;
  getLastUsedModel?: (userId: string) => Promise<ModelRef | null>;
  channelKind?: ChannelKind;
  now?: () => number;
  ttlMs?: number;
  pageSize?: number;
}

const DEFAULT_MENU_TTL_MS = 120_000;
const DEFAULT_PAGE_SIZE = 10;
const BACK_WORDS = new Set(["0", "back", "返回"]);
const NEXT_WORDS = new Set(["n", "next", "下一页"]);
const PREV_WORDS = new Set(["p", "prev", "previous", "上一页"]);
const NUMERIC_RE = /^(\d{1,3})(?:\s+([a-z-]+))?$/i;

function effectiveProviderLabel(candidate: ModelCandidate): string {
  return (
    candidate.providerLabel ||
    candidate.credentialLabel ||
    candidate.provider
  ).trim();
}

function effectiveProviderId(candidate: ModelCandidate): string {
  return (
    candidate.providerId ||
    effectiveProviderLabel(candidate).toLowerCase() ||
    candidate.provider
  );
}

export function buildModelTree(
  candidates: ModelCandidate[],
  activeOrgId?: string | null,
): ModelTree {
  const favorites = candidates
    .filter((candidate) => candidate.favorite)
    .sort((a, b) => a.modelId.localeCompare(b.modelId));
  const grouped = new Map<
    string,
    {
      label: string;
      scope: "personal" | "org" | "global";
      orgId: string | null;
      providers: Map<string, ProviderBucket>;
    }
  >();
  for (const candidate of candidates) {
    const sourceId = candidate.sourceId;
    let source = grouped.get(sourceId);
    if (!source) {
      source = {
        label: candidate.sourceLabel,
        scope: candidate.scope,
        orgId: candidate.orgId,
        providers: new Map(),
      };
      grouped.set(sourceId, source);
    }
    const providerId = effectiveProviderId(candidate);
    let provider = source.providers.get(providerId);
    if (!provider) {
      provider = {
        providerId,
        providerLabel: effectiveProviderLabel(candidate),
        models: [],
      };
      source.providers.set(providerId, provider);
    }
    provider.models.push(candidate);
  }
  const sourceSortKey = (entry: [string, { scope: string; label: string; orgId: string | null }]) => {
    const [, value] = entry;
    if (value.scope === "personal") return [0, ""] as const;
    if (value.scope === "global") return [3, value.label.toLowerCase()] as const;
    if (activeOrgId && value.orgId === activeOrgId) return [1, ""] as const;
    return [2, value.label.toLowerCase()] as const;
  };
  const sources: SourceBucket[] = [...grouped.entries()]
    .sort((a, b) => {
      const ka = sourceSortKey(a);
      const kb = sourceSortKey(b);
      return ka[0] - kb[0] || ka[1].localeCompare(kb[1]);
    })
    .map(([sourceId, value]) => {
      const providers = [...value.providers.values()].sort((a, b) =>
        a.providerLabel.localeCompare(b.providerLabel),
      );
      for (const provider of providers) {
        provider.models.sort((a, b) => {
          if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
          if (a.isLast !== b.isLast) return a.isLast ? -1 : 1;
          return a.modelId.localeCompare(b.modelId);
        });
      }
      return {
        sourceId,
        sourceLabel: value.label,
        scope: value.scope,
        providers,
        modelCount: providers.reduce((sum, p) => sum + p.models.length, 0),
      };
    });
  return { favorites, sources };
}

export function filterCandidates(
  candidates: ModelCandidate[],
  query: string,
): ModelCandidate[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return candidates;
  return candidates.filter((candidate) => {
    const haystack = [
      candidate.modelId,
      candidate.credentialLabel,
      candidate.providerLabel,
      candidate.sourceLabel,
      candidate.orgName ?? "",
    ]
      .join(" ")
      .toLowerCase();
    return haystack.includes(needle);
  });
}

function resolveInitialFrame(tree: ModelTree): MenuFrame {
  if (tree.sources.length > 1) {
    return { level: "root" };
  }
  const onlySource = tree.sources[0];
  if (!onlySource) return { level: "root" };
  if (onlySource.providers.length > 1) {
    return { level: "providers", sourceId: onlySource.sourceId };
  }
  const onlyProvider = onlySource.providers[0];
  if (!onlyProvider) return { level: "root" };
  return {
    level: "models",
    sourceId: onlySource.sourceId,
    providerId: onlyProvider.providerId,
    page: 0,
  };
}

function findSource(tree: ModelTree, sourceId: string | undefined): SourceBucket | null {
  if (!sourceId) return null;
  return tree.sources.find((source) => source.sourceId === sourceId) ?? null;
}

function findProvider(
  source: SourceBucket,
  providerId: string | undefined,
): ProviderBucket | null {
  if (!providerId) return null;
  return (
    source.providers.find((provider) => provider.providerId === providerId) ?? null
  );
}

function currentModelLabel(
  candidates: ModelCandidate[],
  lastUsed: ModelRef | null,
): string {
  if (!lastUsed) return "default (auto)";
  const match = candidates.find(
    (candidate) =>
      candidate.credentialId === lastUsed.credentialId &&
      candidate.modelId === lastUsed.modelId,
  );
  if (match) {
    return modelLabel(match);
  }
  return lastUsed.modelId;
}

interface MenuInput {
  key: string;
  userId: string;
  text: string;
  conversationId?: string;
  activeOrgId?: string | null;
}

interface MenuCatalog {
  id: string;
  candidates: ModelCandidate[];
  tree: ModelTree;
  current: string;
}

function modelLabel(item: ModelCandidate) {
  return `${item.modelId} (${item.credentialLabel} · ${item.sourceLabel})`;
}

function modelList(catalog: MenuCatalog, frame: MenuFrame) {
  if (frame.level === "search") {
    const query = frame.query ?? "";
    return { items: filterCandidates(catalog.candidates, query), title: `🔍 Search "${query}"` };
  }
  const source = findSource(catalog.tree, frame.sourceId);
  const provider = source && findProvider(source, frame.providerId);
  return {
    items: provider?.models ?? [],
    title: provider ? `🔌 ${provider.providerLabel} (${source.sourceLabel})` : null,
  };
}

interface MenuButtonOption {
  buttonText: string;
  callbackData: string;
  discordLabel?: string;
  discordDescription?: string;
}

function buildMenuControls(
  channelKind: ChannelKind | undefined,
  options: MenuButtonOption[],
  nav: Array<{ text: string; callbackData: string }> = [],
  discordPlaceholder?: string,
): { replyMarkup?: Record<string, unknown>; components?: unknown[] } {
  if (channelKind === "telegram") {
    const rows: Array<Array<Record<string, string>>> = options.map((opt) => [
      {
        text: opt.buttonText.slice(0, 40),
        callback_data: opt.callbackData,
      },
    ]);
    if (nav.length > 0) {
      rows.push(
        nav.map((item) => ({
          text: item.text,
          callback_data: item.callbackData,
        })),
      );
    }
    return rows.length > 0 ? { replyMarkup: { inline_keyboard: rows } } : {};
  }
  if (channelKind === "discord" && discordPlaceholder && options.length > 0) {
    return {
      components: [
        {
          type: 1,
          components: [
            {
              type: 3,
              custom_id: "ovo:select:menu",
              placeholder: discordPlaceholder,
              options: options.slice(0, 25).map((opt) => ({
                label: (opt.discordLabel ?? opt.buttonText).slice(0, 100),
                description: (opt.discordDescription ?? "").slice(0, 100),
                value: opt.callbackData,
              })),
            },
          ],
        },
      ],
    };
  }
  return {};
}

export class ModelsMenuService {
  private readonly states = new Map<string, MenuState>();
  private readonly now: () => number;
  private readonly ttlMs: number;
  private readonly pageSize: number;

  constructor(private readonly deps: ModelsMenuDeps) {
    this.now = deps.now ?? (() => Date.now());
    this.ttlMs = deps.ttlMs ?? DEFAULT_MENU_TTL_MS;
    this.pageSize = deps.pageSize ?? DEFAULT_PAGE_SIZE;
  }

  private pruneExpired(): void {
    const now = this.now();
    for (const [key, state] of this.states.entries()) {
      if (state.expiresAt <= now) this.states.delete(key);
    }
  }

  clearPending(key: string): void {
    this.states.delete(key);
  }

  hasPending(key: string): boolean {
    this.pruneExpired();
    return this.states.has(key);
  }

  private touch(state: MenuState): void {
    state.expiresAt = this.now() + this.ttlMs;
    this.states.set(state.key, state);
  }

  private async load(input: MenuInput): Promise<MenuCatalog | null> {
    const candidates = await this.deps.listCandidates(input.userId, input.activeOrgId);
    if (!candidates.length) return null;
    const last = await this.deps.getLastUsedModel?.(input.userId);
    return {
      id: sha256Hex(JSON.stringify(candidates.map(c => [c.credentialId, c.modelId, c.favorite, c.sourceId, c.providerLabel]))),
      candidates,
      tree: buildModelTree(candidates, input.activeOrgId),
      current: currentModelLabel(candidates, last ?? null),
    };
  }

  private render(
    input: MenuInput,
    catalog: MenuCatalog,
    frame: MenuFrame,
    backStack: MenuFrame[],
  ): MenuResult {
    const { key, userId } = input;
    const lines = [`Current model: ${catalog.current}`];
    const options: MenuButtonOption[] = [];
    const nav: Array<{ text: string; callbackData: string }> = [];
    const add = (label: string, button: Omit<MenuButtonOption, "callbackData">) => {
      const number = options.length + 1;
      lines.push(`${number}. ${label}`);
      options.push({ ...button, callbackData: `ovo:menu:${number}` });
    };
    const finish = (visibleFrame: MenuFrame, placeholder?: string): MenuResult => {
      this.states.set(key, {
        key, userId, frame: visibleFrame, backStack, expiresAt: this.now() + this.ttlMs, catalogId: catalog.id,
      });
      if (options.length && backStack.length) nav.push({ text: "← Back", callbackData: "ovo:menu:0" });
      return {
        handled: true,
        reply: lines.join("\n"),
        ...buildMenuControls(this.deps.channelKind, options, nav, placeholder),
      };
    };

    const { tree } = catalog;
    const source = findSource(tree, frame.sourceId);
    if ((frame.level === "providers" || frame.level === "models") && !source) {
      return this.render(input, catalog, { level: "root" }, []);
    }
    if (frame.level === "root" || frame.level === "providers") {
      if (tree.favorites.length) lines.push("", "⭐ Favorites (reply a number to switch):");
      for (const fav of tree.favorites) {
        add(modelLabel(fav), {
          buttonText: `⭐ ${fav.modelId}${frame.level === "root" ? ` (${fav.sourceLabel})` : ""}`,
          discordLabel: fav.modelId,
          discordDescription: `${fav.credentialLabel} · ${fav.sourceLabel}`,
        });
      }
      if (frame.level === "root" || !source) {
        lines.push("", "📂 Sources (reply a number to browse):");
        for (const item of tree.sources) {
          const detail = `${item.providers.length} providers · ${item.modelCount} models`;
          add(`${item.sourceLabel} (${detail})`, {
            buttonText: `📂 ${item.sourceLabel} (${item.modelCount})`,
            discordLabel: item.sourceLabel,
            discordDescription: detail,
          });
        }
        lines.push("", "Tip: reply a number, or search directly with /models <query>.");
        return finish({ level: "root" }, "Choose a favorite or source");
      }
      lines.push("", `📂 ${source.sourceLabel} — choose a provider:`);
      for (const provider of source.providers) {
        add(`${provider.providerLabel} (${provider.models.length} models)`, {
          buttonText: `🔌 ${provider.providerLabel} (${provider.models.length})`,
        });
      }
      lines.push("", backStack.length
        ? "Reply a number to continue, or 0 to go back."
        : "Reply a number to continue, or search directly with /models <query>.");
      return finish(frame);
    }

    const { items, title } = modelList(catalog, frame);
    if (!title) {
      return this.render(input, catalog, { level: "providers", sourceId: frame.sourceId }, backStack);
    }
    if (!items.length) {
      lines.push("", `${title}: no matching models.`, "Reply 0 to go back or send /models to start over.");
      return finish(frame);
    }
    const { page, totalPages, pageItems } = this.page(items, frame.page);
    const suffix = totalPages > 1 ? ` — page ${page + 1}/${totalPages}` : "";
    lines.push("", `${title}${suffix} (${items.length} total):`);
    for (const item of pageItems) {
      const star = item.favorite ? "⭐ " : "";
      add(star + modelLabel(item), { buttonText: star + item.modelId });
    }
    const hints = ["reply a number to switch (e.g. 1 high)"];
    if (page + 1 < totalPages) hints.push("n next");
    if (page > 0) hints.push("p previous");
    if (backStack.length) hints.push("0 back");
    lines.push("", `${hints.join(", ")}.`);
    if (page > 0) nav.push({ text: "‹ Prev", callbackData: "ovo:menu:p" });
    if (page + 1 < totalPages) nav.push({ text: "Next ›", callbackData: "ovo:menu:n" });
    return finish({ ...frame, page });
  }

  private page(items: ModelCandidate[], requested = 0) {
    const totalPages = Math.max(1, Math.ceil(items.length / this.pageSize));
    const page = Math.max(0, Math.min(requested, totalPages - 1));
    return { page, totalPages, pageItems: items.slice(page * this.pageSize, (page + 1) * this.pageSize) };
  }

  private validateRequestedReasoning(
    candidate: ModelCandidate,
    rawReasoning: string | undefined,
  ): { ok: true; reasoning: ReasoningTier } | { ok: false; reply: string } {
    if (!rawReasoning) {
      return { ok: true, reasoning: "provider-default" };
    }
    const parsed = ReasoningTierSchema.safeParse(rawReasoning.toLowerCase());
    const allowed: ReasoningTier[] =
      candidate.reasoningLevels && candidate.reasoningLevels.length > 0
        ? ["provider-default", ...candidate.reasoningLevels]
        : candidate.isCustom
          ? ["provider-default"]
          : (findCatalogEntry(candidate.modelId)?.reasoningLevels ?? []);
    if (!parsed.success) {
      const choices = allowed.length > 0 ? allowed : ReasoningTierSchema.options;
      return {
        ok: false,
        reply: `Unknown reasoning level "${rawReasoning}". Supported for ${candidate.modelId}: ${choices.join(", ")}.`,
      };
    }
    if (allowed.length > 0 && !allowed.includes(parsed.data)) {
      return {
        ok: false,
        reply: `Reasoning level "${parsed.data}" is not supported by ${candidate.modelId}. Supported: ${allowed.join(", ")}.`,
      };
    }
    return { ok: true, reasoning: parsed.data };
  }

  // The inbox serializes one chat. Only the active turn uses the local
  // renderer. Persist its navigation frame so the next replica can continue.
  async handleChannelInput(
    input: MenuInput, callbackMessageId: string | undefined,
    send: (result: MenuResult) => Promise<string | undefined>,
  ): Promise<MenuResult | null> {
    const redis = getRedisClient();
    const key = "ovo:channels:menu:" + sha256Hex(JSON.stringify([input.userId, input.conversationId, input.key]));
    const value = await redis.get(key);
    if (value) {
      const state = JSON.parse(decryptAtRest(value)) as MenuState;
      if (callbackMessageId !== undefined && state.messageId && state.messageId !== callbackMessageId) return null;
      await redis.del(key);
      if (state.userId === input.userId && state.key === input.key) this.states.set(input.key, state);
    }
    try {
      const result = await this.handlePendingInput(input)
        ?? (callbackMessageId === undefined ? await this.handleSlashCommand(input) : null);
      if (!result) return null;
      const messageId = await send(result);
      const next = this.states.get(input.key);
      if (next) {
        const raw = JSON.stringify({ ...next, messageId, expiresAt: this.now() + this.ttlMs });
        await redis.set(key, encryptAtRest(raw), "PX", this.ttlMs);
      }
      return result;
    } finally {
      this.clearPending(input.key);
    }
  }

  async handleSlashCommand(input: MenuInput): Promise<MenuResult | null> {
    this.pruneExpired();
    const match = input.text.trim().match(/^\/models?(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/i);
    if (!match) return null;
    const query = (match[1] ?? "").trim();
    // Reserve the slot before I/O so cancellation or a newer search wins.
    const { key, userId } = input;
    const opening: MenuState = {
      key, userId, frame: { level: "root" }, backStack: [], busy: true, expiresAt: this.now() + this.ttlMs,
    };
    this.states.set(key, opening);
    try {
      const catalog = await this.load(input);
      if (this.states.get(key) !== opening) return { handled: true, reply: "" };
      if (!catalog) return { handled: true, reply: NO_MODEL_VISIBLE_MESSAGE };
      const initial = resolveInitialFrame(catalog.tree);
      return query
        ? this.render(input, catalog, { level: "search", query, page: 0 }, [initial])
        : this.render(input, catalog, initial, []);
    } finally {
      if (this.states.get(key) === opening) this.clearPending(key);
    }
  }

  async handlePendingInput(input: MenuInput): Promise<MenuResult | null> {
    this.pruneExpired();
    const { key, userId, conversationId } = input;
    const state = this.states.get(key);
    if (!state || state.userId !== userId) return null;
    const raw = input.text.trim();
    const word = raw.toLowerCase();
    const numeric = raw.match(NUMERIC_RE);
    const { frame, backStack } = state;
    const listing = frame.level === "models" || frame.level === "search";
    const paging = listing && (NEXT_WORDS.has(word) || PREV_WORDS.has(word));
    if (!numeric && !paging && !BACK_WORDS.has(word)) {
      this.clearPending(key);
      return null;
    }
    // An old reply must not advance a replacement menu or escape into regular chat.
    const stale: MenuResult = { handled: true, reply: "" };
    if (state.busy) return stale;
    const catalog = await this.load(input);
    if (this.states.get(key) !== state || state.busy) return stale;
    if (!catalog) {
      this.clearPending(key);
      return { handled: true, reply: NO_MODEL_VISIBLE_MESSAGE };
    }
    if (state.catalogId !== catalog.id) {
      this.clearPending(key);
      return { handled: true, reply: "Available models changed. Send /models to see the latest choices." };
    }
    if (BACK_WORDS.has(word)) {
      const prev = backStack.at(-1);
      if (prev) return this.render(input, catalog, prev, backStack.slice(0, -1));
      this.clearPending(key);
      return { handled: true, reply: "Model selection cancelled. Send /models to start over." };
    }

    const invalid = (back: boolean): MenuResult => {
      this.touch(state);
      return {
        handled: true,
        reply: back
          ? "Number out of range. Reply a listed number, or 0 to go back."
          : "Number out of range. Reply a listed number, or send /models to start over.",
      };
    };
    const index = Number(numeric?.[1]) - 1;
    const { tree } = catalog;
    let candidate: ModelCandidate | undefined;
    if (listing) {
      const { items } = modelList(catalog, frame);
      const { page, pageItems } = this.page(items, frame.page);
      if (paging) {
        const next = page + (NEXT_WORDS.has(word) ? 1 : -1);
        return this.render(input, catalog, { ...frame, page: next }, backStack);
      }
      candidate = pageItems[index];
      if (!candidate) return invalid(true);
    } else {
      const source = findSource(tree, frame.sourceId);
      if (frame.level === "providers" && !source) return invalid(false);
      candidate = tree.favorites[index];
      if (!candidate) {
        const offset = index - tree.favorites.length;
        const stack = [...backStack, frame];
        if (!source) {
          const next = tree.sources[offset];
          if (!next) return invalid(false);
          return this.render(input, catalog, { level: "providers", sourceId: next.sourceId }, stack);
        }
        const provider = source.providers[offset];
        if (!provider) return invalid(backStack.length > 0);
        return this.render(input, catalog, {
          level: "models", sourceId: source.sourceId, providerId: provider.providerId, page: 0,
        }, stack);
      }
    }

    const validated = this.validateRequestedReasoning(candidate, numeric?.[2]);
    if (!validated.ok) {
      this.touch(state);
      return { handled: true, reply: validated.reply };
    }
    const model: ModelRef = {
      credentialId: candidate.credentialId, modelId: candidate.modelId, reasoning: validated.reasoning,
    };
    state.busy = true;
    try {
      if (conversationId) await this.deps.setDefaultModel(userId, model, conversationId);
      else await this.deps.setDefaultModel(userId, model);
      if (this.states.get(key) === state) this.clearPending(key);
    } finally {
      state.busy = false;
    }
    const suffix = model.reasoning !== "provider-default" ? ` · reasoning: ${model.reasoning}` : "";
    return { handled: true, reply: `✅ Switched model to ${modelLabel(candidate)}${suffix}`, selectedModel: model };
  }
}

export interface ListCallableModelsOptions {
  database?: Database;
  activeOrgId?: string | null;
}

export async function listCallableModelsForUser(
  userId: string,
  options: ListCallableModelsOptions = {},
): Promise<ModelCandidate[]> {
  const database = options.database ?? db;
  const { all: credentialRows, orgNameById } =
    await listAccessibleProviderCredentials(userId, {
      capability: "chat",
      includeShared: true,
      database,
    });
  if (credentialRows.length === 0) return [];

  const credentialIds = credentialRows.map((row) => row.id);
  const endpointRows = await database
    .select({
      credentialId: modelEndpoints.credentialId,
      modelId: modelEndpoints.modelId,
      reasoningLevelsJson: modelEndpoints.reasoningLevelsJson,
    })
    .from(modelEndpoints)
    .where(inArray(modelEndpoints.credentialId, credentialIds));
  const endpointsByCredential = new Map<string, string[]>();
  const reasoningByCredModel = new Map<string, ConcreteReasoningTier[] | null>();
  for (const endpoint of endpointRows) {
    if (!endpoint.modelId || endpoint.modelId === "*") continue;
    const list = endpointsByCredential.get(endpoint.credentialId) ?? [];
    list.push(endpoint.modelId);
    endpointsByCredential.set(endpoint.credentialId, list);
    reasoningByCredModel.set(
      `${endpoint.credentialId}::${endpoint.modelId}`,
      parseReasoningLevelsJson(endpoint.reasoningLevelsJson),
    );
  }

  const [prefs] = await database
    .select({
      lastUsedModelJson: userPreferences.lastUsedModelJson,
      favoriteModelsJson: userPreferences.favoriteModelsJson,
    })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);
  const lastUsed = prefs?.lastUsedModelJson ?? null;
  const favList = Array.isArray(prefs?.favoriteModelsJson)
    ? prefs.favoriteModelsJson.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
  const favSet = new Set(favList);

  const orderedCredentials = [...credentialRows].sort((a, b) => {
    const aScope = a.orgId ? 1 : isGlobalProviderCredential(a) ? 2 : 0;
    const bScope = b.orgId ? 1 : isGlobalProviderCredential(b) ? 2 : 0;
    if (aScope !== bScope) return aScope - bScope;
    if (a.orgId && b.orgId) {
      const aActive = options.activeOrgId && a.orgId === options.activeOrgId ? 0 : 1;
      const bActive = options.activeOrgId && b.orgId === options.activeOrgId ? 0 : 1;
      if (aActive !== bActive) return aActive - bActive;
      const aName = orgNameById.get(a.orgId) ?? "";
      const bName = orgNameById.get(b.orgId) ?? "";
      if (aName !== bName) return aName.localeCompare(bName);
    }
    return b.createdAt.getTime() - a.createdAt.getTime();
  });

  const candidates: ModelCandidate[] = [];
  const seen = new Set<string>();
  const catalog = getModelCatalog("chat");
  for (const credential of orderedCredentials) {
    const preset = findProviderPresetForCredential(
      credential.provider,
      credential.baseUrl,
    );
    const modelIds: string[] = [];
    const configured = Array.isArray(credential.modelIdsJson)
      ? credential.modelIdsJson.filter((id) => typeof id === "string" && id.trim())
      : [];
    if (configured.length > 0) {
      modelIds.push(...configured.map((id) => id.trim()));
    } else {
      const endpointModels = endpointsByCredential.get(credential.id) ?? [];
      if (endpointModels.length > 0) {
        modelIds.push(...endpointModels);
      } else {
        if (lastUsed && lastUsed.credentialId === credential.id && lastUsed.modelId?.trim()) {
          modelIds.push(lastUsed.modelId.trim());
        }
        if (!preset?.isCustom) {
          for (const entry of catalog) {
            const matchesPreset =
              preset && preset.litellmProviders.length > 0
                ? entry.litellmProvider
                  ? preset.litellmProviders.includes(entry.litellmProvider.toLowerCase())
                  : entry.provider === preset.provider
                : entry.provider === credential.provider;
            if (!matchesPreset) continue;
            const stripped = stripLitellmProviderPrefix(entry.modelId, entry.litellmProvider);
            if (/(robotics|deep-research)/i.test(stripped)) continue;
            modelIds.push(stripped);
          }
        }
        if (modelIds.length === 0) {
          try {
            const fallback = pickDefaultModelIdForCredential(credential);
            if (fallback) modelIds.push(fallback);
          } catch {
            // Custom provider without any model id is not callable yet.
          }
        }
      }
    }
    if (modelIds.length === 0) continue;
    const credentialLabel = credential.label.trim() || preset?.label || credential.provider;
    const providerLabel = credential.label.trim() || preset?.label || credential.provider;
    const providerId = providerLabel.toLowerCase();
    const isOrg = Boolean(credential.orgId);
    const isGlobal = isGlobalProviderCredential(credential);
    const orgName = credential.orgId
      ? (orgNameById.get(credential.orgId) ?? credential.orgId)
      : null;
    const scope: "personal" | "org" | "global" = isOrg
      ? "org"
      : isGlobal
        ? "global"
        : "personal";
    const sourceId = isOrg ? `org:${credential.orgId}` : isGlobal ? "global" : "personal";
    const sourceLabel = isOrg ? (orgName ?? "Organization") : isGlobal ? "Global" : "Personal";
    for (const modelId of modelIds) {
      const key = `${credential.id}::${modelId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const isLast = Boolean(
        lastUsed &&
          lastUsed.credentialId === credential.id &&
          lastUsed.modelId === modelId,
      );
      const isStarred = favSet.has(`${credential.id}:${modelId}`);
      candidates.push({
        credentialId: credential.id,
        credentialLabel,
        modelId,
        provider: credential.provider,
        providerLabel,
        providerId,
        scope,
        orgId: credential.orgId ?? null,
        orgName,
        sourceId,
        sourceLabel,
        favorite: favSet.size > 0 ? isStarred : isLast,
        isLast,
        ...(preset?.isCustom ? { isCustom: true } : {}),
        ...(reasoningByCredModel.get(key)
          ? { reasoningLevels: reasoningByCredModel.get(key)! }
          : {}),
      });
    }
  }
  return candidates;
}

export async function setUserDefaultModel(
  userId: string,
  model: ModelRef,
  options: { database?: Database; conversationId?: string } = {},
): Promise<void> {
  const database = options.database ?? db;
  const updatedAt = new Date();
  await database.transaction(async (tx) => {
    await tx.insert(userPreferences)
      .values({ userId, lastUsedModelJson: model })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { lastUsedModelJson: model, updatedAt },
      });
    if (options.conversationId) {
      await tx.update(conversations)
        .set({ lastUsedModelJson: model, updatedAt })
        .where(eq(conversations.id, options.conversationId));
    }
  });
}

export async function getLastUsedModelForUser(
  userId: string,
  options: { database?: Database } = {},
): Promise<ModelRef | null> {
  const database = options.database ?? db;
  const [prefs] = await database
    .select({ lastUsedModelJson: userPreferences.lastUsedModelJson })
    .from(userPreferences)
    .where(eq(userPreferences.userId, userId))
    .limit(1);
  return prefs?.lastUsedModelJson ?? null;
}

export function buildModelsMenuService(input: {
  channelKind: ChannelKind;
  pageSize?: number;
  onModelSelected?: (userId: string, model: ModelRef) => Promise<void>;
}): ModelsMenuService {
  return new ModelsMenuService({
    channelKind: input.channelKind,
    pageSize: input.pageSize,
    listCandidates: (userId, activeOrgId) =>
      listCallableModelsForUser(userId, { activeOrgId }),
    getLastUsedModel: (userId) => getLastUsedModelForUser(userId),
    setDefaultModel: async (userId, model, conversationId) => {
      await setUserDefaultModel(userId, model, { conversationId });
      await input.onModelSelected?.(userId, model);
    },
  });
}
