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
  setDefaultModel: (userId: string, model: ModelRef) => Promise<void>;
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
    return `${match.modelId} (${match.credentialLabel} · ${match.sourceLabel})`;
  }
  return lastUsed.modelId;
}

function pageCount(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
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

  private async renderFrame(input: {
    key: string;
    userId: string;
    frame: MenuFrame;
    backStack: MenuFrame[];
    candidates: ModelCandidate[];
    lastUsed: ModelRef | null;
    activeOrgId?: string | null;
    store: boolean;
  }): Promise<MenuResult> {
    const { frame, candidates, lastUsed } = input;
    if (candidates.length === 0) {
      this.states.delete(input.key);
      return { handled: true, reply: NO_MODEL_VISIBLE_MESSAGE };
    }
    const tree = buildModelTree(candidates, input.activeOrgId);
    const current = currentModelLabel(candidates, lastUsed);
    const lines: string[] = [`Current model: ${current}`];
    let replyMarkup: Record<string, unknown> | undefined;
    let components: unknown[] | undefined;

    if (frame.level === "root") {
      const favorites = tree.favorites;
      const sources = tree.sources;
      let index = 1;
      const optionRefs: Array<
        { kind: "favorite"; candidate: ModelCandidate } | { kind: "source"; source: SourceBucket }
      > = [];
      if (favorites.length > 0) {
        lines.push("", "⭐ Favorites (reply a number to switch):");
        for (const candidate of favorites) {
          lines.push(
            `${index}. ${candidate.modelId} (${candidate.credentialLabel} · ${candidate.sourceLabel})`,
          );
          optionRefs.push({ kind: "favorite", candidate });
          index += 1;
        }
      }
      lines.push("", "📂 Sources (reply a number to browse):");
      for (const source of sources) {
        lines.push(
          `${index}. ${source.sourceLabel} (${source.providers.length} providers · ${source.modelCount} models)`,
        );
        optionRefs.push({ kind: "source", source });
        index += 1;
      }
      lines.push("", "Tip: reply a number, or search directly with /models <query>.");
      const controls = buildMenuControls(
        this.deps.channelKind,
        optionRefs.map((ref, i) => ({
          buttonText:
            ref.kind === "favorite"
              ? `⭐ ${ref.candidate.modelId} (${ref.candidate.sourceLabel})`
              : `📂 ${ref.source.sourceLabel} (${ref.source.modelCount})`,
          discordLabel:
            ref.kind === "favorite"
              ? ref.candidate.modelId
              : ref.source.sourceLabel,
          discordDescription:
            ref.kind === "favorite"
              ? `${ref.candidate.credentialLabel} · ${ref.candidate.sourceLabel}`
              : `${ref.source.providers.length} providers · ${ref.source.modelCount} models`,
          callbackData: `ovo:menu:${i + 1}`,
        })),
        [],
        "Choose a favorite or source",
      );
      replyMarkup = controls.replyMarkup;
      components = controls.components;
      if (input.store) {
        this.touch({
          key: input.key,
          userId: input.userId,
          frame: { level: "root" },
          backStack: input.backStack,
          expiresAt: this.now() + this.ttlMs,
        });
      }
      return {
        handled: true,
        reply: lines.join("\n"),
        ...(replyMarkup ? { replyMarkup } : {}),
        ...(components ? { components } : {}),
      };
    }

    if (frame.level === "providers") {
      const source = findSource(tree, frame.sourceId);
      if (!source) {
        return this.renderFrame({
          ...input,
          frame: { level: "root" },
          backStack: [],
        });
      }
      const favorites = tree.favorites;
      let index = 1;
      const optionRefs: Array<
        { kind: "favorite"; candidate: ModelCandidate } | { kind: "provider"; provider: ProviderBucket }
      > = [];
      if (favorites.length > 0) {
        lines.push("", "⭐ Favorites (reply a number to switch):");
        for (const candidate of favorites) {
          lines.push(
            `${index}. ${candidate.modelId} (${candidate.credentialLabel} · ${candidate.sourceLabel})`,
          );
          optionRefs.push({ kind: "favorite", candidate });
          index += 1;
        }
      }
      lines.push("", `📂 ${source.sourceLabel} — choose a provider:`);
      for (const provider of source.providers) {
        lines.push(`${index}. ${provider.providerLabel} (${provider.models.length} models)`);
        optionRefs.push({ kind: "provider", provider });
        index += 1;
      }
      lines.push(
        "",
        input.backStack.length > 0
          ? "Reply a number to continue, or 0 to go back."
          : "Reply a number to continue, or search directly with /models <query>.",
      );
      const controls = buildMenuControls(
        this.deps.channelKind,
        optionRefs.map((ref, i) => ({
          buttonText:
            ref.kind === "favorite"
              ? `⭐ ${ref.candidate.modelId}`
              : `🔌 ${ref.provider.providerLabel} (${ref.provider.models.length})`,
          callbackData: `ovo:menu:${i + 1}`,
        })),
        input.backStack.length > 0
          ? [{ text: "← Back", callbackData: "ovo:menu:0" }]
          : [],
      );
      replyMarkup = controls.replyMarkup;
      if (input.store) {
        this.touch({
          key: input.key,
          userId: input.userId,
          frame,
          backStack: input.backStack,
          expiresAt: this.now() + this.ttlMs,
        });
      }
      return {
        handled: true,
        reply: lines.join("\n"),
        ...(replyMarkup ? { replyMarkup } : {}),
      };
    }

    // models or search
    let items: ModelCandidate[];
    let title: string;
    if (frame.level === "search") {
      items = filterCandidates(candidates, frame.query ?? "");
      title = `🔍 Search "${frame.query ?? ""}"`;
    } else {
      const source = findSource(tree, frame.sourceId);
      if (!source) {
        return this.renderFrame({
          ...input,
          frame: { level: "root" },
          backStack: [],
        });
      }
      const provider = findProvider(source, frame.providerId);
      if (!provider) {
        return this.renderFrame({
          ...input,
          frame: { level: "providers", sourceId: source.sourceId },
          backStack: input.backStack,
        });
      }
      items = provider.models;
      title = `🔌 ${provider.providerLabel} (${source.sourceLabel})`;
    }
    if (items.length === 0) {
      lines.push("", `${title}: no matching models.`);
      lines.push("Reply 0 to go back or send /models to start over.");
      if (input.store) {
        this.touch({
          key: input.key,
          userId: input.userId,
          frame,
          backStack: input.backStack,
          expiresAt: this.now() + this.ttlMs,
        });
      }
      return { handled: true, reply: lines.join("\n") };
    }
    const totalPages = pageCount(items.length, this.pageSize);
    const page = Math.max(0, Math.min(frame.page ?? 0, totalPages - 1));
    const pageItems = items.slice(page * this.pageSize, (page + 1) * this.pageSize);
    const suffix =
      totalPages > 1
        ? ` — page ${page + 1}/${totalPages} (${items.length} total)`
        : ` (${items.length} total)`;
    lines.push("", `${title}${suffix}:`);
    pageItems.forEach((candidate, i) => {
      const star = candidate.favorite ? "⭐ " : "";
      lines.push(
        `${i + 1}. ${star}${candidate.modelId} (${candidate.credentialLabel} · ${candidate.sourceLabel})`,
      );
    });
    const hints = ["reply a number to switch (e.g. 1 high)"];
    if (page + 1 < totalPages) hints.push("n next");
    if (page > 0) hints.push("p previous");
    if (input.backStack.length > 0) hints.push("0 back");
    lines.push("", `${hints.join(", ")}.`);
    const navButtons: Array<{ text: string; callbackData: string }> = [];
    if (page > 0) navButtons.push({ text: "‹ Prev", callbackData: "ovo:menu:p" });
    if (page + 1 < totalPages) navButtons.push({ text: "Next ›", callbackData: "ovo:menu:n" });
    if (input.backStack.length > 0) navButtons.push({ text: "← Back", callbackData: "ovo:menu:0" });
    const controls = buildMenuControls(
      this.deps.channelKind,
      pageItems.map((candidate, i) => ({
        buttonText: `${candidate.favorite ? "⭐ " : ""}${candidate.modelId}`,
        callbackData: `ovo:menu:${i + 1}`,
      })),
      navButtons,
    );
    replyMarkup = controls.replyMarkup;
    if (input.store) {
      this.touch({
        key: input.key,
        userId: input.userId,
        frame: { ...frame, page },
        backStack: input.backStack,
        expiresAt: this.now() + this.ttlMs,
      });
    }
    return {
      handled: true,
      reply: lines.join("\n"),
      ...(replyMarkup ? { replyMarkup } : {}),
    };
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

  private async selectCandidate(
    key: string,
    userId: string,
    candidate: ModelCandidate,
    reasoning: ReasoningTier = "provider-default",
  ): Promise<MenuResult> {
    const model: ModelRef = {
      credentialId: candidate.credentialId,
      modelId: candidate.modelId,
      reasoning,
    };
    await this.deps.setDefaultModel(userId, model);
    this.states.delete(key);
    const reasoningSuffix =
      reasoning !== "provider-default" ? ` · reasoning: ${reasoning}` : "";
    return {
      handled: true,
      reply: `✅ Switched model to ${candidate.modelId} (${candidate.credentialLabel} · ${candidate.sourceLabel})${reasoningSuffix}`,
      selectedModel: model,
    };
  }

  async handleSlashCommand(input: {
    key: string;
    userId: string;
    text: string;
    activeOrgId?: string | null;
  }): Promise<MenuResult | null> {
    this.pruneExpired();
    const match = input.text.trim().match(/^\/(?:models?|model)(?:@[A-Za-z0-9_]+)?(?:\s+(.*))?$/i);
    if (!match) return null;
    const query = (match[1] ?? "").trim();
    const candidates = await this.deps.listCandidates(input.userId, input.activeOrgId);
    if (candidates.length === 0) {
      this.states.delete(input.key);
      return { handled: true, reply: NO_MODEL_VISIBLE_MESSAGE };
    }
    const lastUsed = (await this.deps.getLastUsedModel?.(input.userId)) ?? null;
    const initialTree = buildModelTree(candidates, input.activeOrgId);
    const initialFrame = resolveInitialFrame(initialTree);
    const frame: MenuFrame = query
      ? { level: "search", query, page: 0 }
      : initialFrame;
    const backStack: MenuFrame[] = query ? [initialFrame] : [];
    return this.renderFrame({
      key: input.key,
      userId: input.userId,
      frame,
      backStack,
      candidates,
      lastUsed,
      activeOrgId: input.activeOrgId,
      store: true,
    });
  }

  async handlePendingInput(input: {
    key: string;
    userId: string;
    text: string;
    activeOrgId?: string | null;
  }): Promise<MenuResult | null> {
    this.pruneExpired();
    const state = this.states.get(input.key);
    if (!state) return null;
    if (state.userId !== input.userId) return null;
    const raw = input.text.trim();
    if (raw.startsWith("/")) {
      this.states.delete(input.key);
      return null;
    }
    const lowered = raw.toLowerCase();
    if (!raw) {
      this.states.delete(input.key);
      return null;
    }
    const candidates = await this.deps.listCandidates(input.userId, input.activeOrgId);
    if (candidates.length === 0) {
      this.states.delete(input.key);
      return { handled: true, reply: NO_MODEL_VISIBLE_MESSAGE };
    }
    const lastUsed = (await this.deps.getLastUsedModel?.(input.userId)) ?? null;
    const tree = buildModelTree(candidates, input.activeOrgId);
    const frame = state.frame;
    const backStack = [...state.backStack];

    if (BACK_WORDS.has(lowered)) {
      if (backStack.length === 0) {
        this.states.delete(input.key);
        return { handled: true, reply: "Model selection cancelled. Send /models to start over." };
      }
      const prev = backStack.pop()!;
      return this.renderFrame({
        key: input.key,
        userId: input.userId,
        frame: prev,
        backStack,
        candidates,
        lastUsed,
        activeOrgId: input.activeOrgId,
        store: true,
      });
    }

    if (
      (frame.level === "models" || frame.level === "search") &&
      (NEXT_WORDS.has(lowered) || PREV_WORDS.has(lowered))
    ) {
      let items: ModelCandidate[];
      if (frame.level === "search") {
        items = filterCandidates(candidates, frame.query ?? "");
      } else {
        const source = findSource(tree, frame.sourceId);
        const provider = source ? findProvider(source, frame.providerId) : null;
        items = provider?.models ?? [];
      }
      const totalPages = pageCount(items.length, this.pageSize);
      const currentPage = Math.max(0, Math.min(frame.page ?? 0, totalPages - 1));
      const targetPage = NEXT_WORDS.has(lowered)
        ? Math.min(totalPages - 1, currentPage + 1)
        : Math.max(0, currentPage - 1);
      return this.renderFrame({
        key: input.key,
        userId: input.userId,
        frame: { ...frame, page: targetPage },
        backStack,
        candidates,
        lastUsed,
        activeOrgId: input.activeOrgId,
        store: true,
      });
    }

    const numeric = raw.match(NUMERIC_RE);
    if (!numeric) {
      // Ordinary chat message exits the menu silently.
      this.states.delete(input.key);
      return null;
    }
    const index = Number(numeric[1]) - 1;
    const requestedReasoning = numeric[2];

    if (frame.level === "root") {
      const optionCount = tree.favorites.length + tree.sources.length;
      if (index < 0 || index >= optionCount) {
        this.touch(state);
        return {
          handled: true,
          reply: "Number out of range. Reply a listed number, or send /models to start over.",
        };
      }
      if (index < tree.favorites.length) {
        const fav = tree.favorites[index]!;
        const validated = this.validateRequestedReasoning(fav, requestedReasoning);
        if (!validated.ok) {
          this.touch(state);
          return { handled: true, reply: validated.reply };
        }
        return this.selectCandidate(input.key, input.userId, fav, validated.reasoning);
      }
      const source = tree.sources[index - tree.favorites.length]!;
      return this.renderFrame({
        key: input.key,
        userId: input.userId,
        frame: { level: "providers", sourceId: source.sourceId },
        backStack: [...backStack, { level: "root" }],
        candidates,
        lastUsed,
        activeOrgId: input.activeOrgId,
        store: true,
      });
    }

    if (frame.level === "providers") {
      const source = findSource(tree, frame.sourceId);
      if (!source) {
        this.touch(state);
        return {
          handled: true,
          reply: "Number out of range. Reply a listed number, or send /models to start over.",
        };
      }
      const optionCount = tree.favorites.length + source.providers.length;
      if (index < 0 || index >= optionCount) {
        this.touch(state);
        return {
          handled: true,
          reply:
            backStack.length > 0
              ? "Number out of range. Reply a listed number, or 0 to go back."
              : "Number out of range. Reply a listed number, or send /models to start over.",
        };
      }
      if (index < tree.favorites.length) {
        const fav = tree.favorites[index]!;
        const validated = this.validateRequestedReasoning(fav, requestedReasoning);
        if (!validated.ok) {
          this.touch(state);
          return { handled: true, reply: validated.reply };
        }
        return this.selectCandidate(input.key, input.userId, fav, validated.reasoning);
      }
      const provider = source.providers[index - tree.favorites.length]!;
      return this.renderFrame({
        key: input.key,
        userId: input.userId,
        frame: {
          level: "models",
          sourceId: source.sourceId,
          providerId: provider.providerId,
          page: 0,
        },
        backStack: [
          ...backStack,
          { level: "providers", sourceId: source.sourceId },
        ],
        candidates,
        lastUsed,
        activeOrgId: input.activeOrgId,
        store: true,
      });
    }

    // models / search
    let items: ModelCandidate[];
    if (frame.level === "search") {
      items = filterCandidates(candidates, frame.query ?? "");
    } else {
      const source = findSource(tree, frame.sourceId);
      const provider = source ? findProvider(source, frame.providerId) : null;
      items = provider?.models ?? [];
    }
    const totalPages = pageCount(items.length, this.pageSize);
    const page = Math.max(0, Math.min(frame.page ?? 0, totalPages - 1));
    const pageItems = items.slice(page * this.pageSize, (page + 1) * this.pageSize);
    const candidate = pageItems[index];
    if (!candidate) {
      this.touch(state);
      return {
        handled: true,
        reply: "Number out of range. Reply a listed number, or 0 to go back.",
      };
    }
    const validated = this.validateRequestedReasoning(candidate, requestedReasoning);
    if (!validated.ok) {
      this.touch(state);
      return { handled: true, reply: validated.reply };
    }
    return this.selectCandidate(
      input.key,
      input.userId,
      candidate,
      validated.reasoning,
    );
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
  await database
    .insert(userPreferences)
    .values({ userId, lastUsedModelJson: model })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: { lastUsedModelJson: model, updatedAt: new Date() },
    });
  if (options.conversationId) {
    await database
      .update(conversations)
      .set({ lastUsedModelJson: model, updatedAt: new Date() })
      .where(eq(conversations.id, options.conversationId));
  }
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
    setDefaultModel: async (userId, model) => {
      await setUserDefaultModel(userId, model);
      await input.onModelSelected?.(userId, model);
    },
  });
}
