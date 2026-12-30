import { describe, expect, it, vi } from "vitest";
import type { ModelRef } from "@helloovo/shared";
import {
  ModelsMenuService,
  NO_MODEL_VISIBLE_MESSAGE,
  buildModelTree,
  type ModelCandidate,
} from "../src/channels/models-menu.js";
import { resolveModelRef } from "../src/agent/run-resources.js";

function candidate(overrides: Partial<ModelCandidate>): ModelCandidate {
  return {
    credentialId: "cred-personal",
    credentialLabel: "OpenAI Personal",
    modelId: "gpt-4.1",
    provider: "openai",
    providerLabel: "OpenAI Personal",
    providerId: "openai personal",
    scope: "personal",
    orgId: null,
    orgName: null,
    sourceId: "personal",
    sourceLabel: "Personal",
    favorite: false,
    isLast: false,
    ...overrides,
  };
}

const candidates: ModelCandidate[] = [
  candidate({
    credentialId: "cred-personal",
    credentialLabel: "OpenAI Personal",
    providerLabel: "OpenAI Personal",
    providerId: "openai personal",
    modelId: "gpt-4.1",
    favorite: true,
    isLast: true,
  }),
  candidate({
    credentialId: "cred-personal",
    modelId: "gpt-4.1-mini",
  }),
  candidate({
    credentialId: "cred-org-a",
    credentialLabel: "Anthropic OrgA",
    provider: "anthropic",
    providerLabel: "Anthropic OrgA",
    providerId: "anthropic orga",
    modelId: "claude-sonnet-4-5",
    scope: "org",
    orgId: "org-a",
    orgName: "Org A",
    sourceId: "org:org-a",
    sourceLabel: "Org A",
  }),
  candidate({
    credentialId: "cred-org-b",
    credentialLabel: "DeepSeek OrgB",
    provider: "openai_compatible",
    providerLabel: "DeepSeek OrgB",
    providerId: "deepseek orgb",
    modelId: "deepseek-chat",
    scope: "org",
    orgId: "org-b",
    orgName: "Org B",
    sourceId: "org:org-b",
    sourceLabel: "Org B",
  }),
  candidate({
    credentialId: "cred-org-b",
    credentialLabel: "DeepSeek OrgB",
    provider: "openai_compatible",
    providerLabel: "DeepSeek OrgB",
    providerId: "deepseek orgb",
    modelId: "deepseek-reasoner",
    scope: "org",
    orgId: "org-b",
    orgName: "Org B",
    sourceId: "org:org-b",
    sourceLabel: "Org B",
  }),
];

describe("3-tier /models menu", () => {
  it("unions personal and ALL joined org sources (never skips org models for personal chats)", () => {
    const tree = buildModelTree(candidates, "org-b");
    expect(tree.favorites.map((c) => c.modelId)).toEqual(["gpt-4.1"]);
    expect(tree.sources.map((s) => s.sourceLabel)).toEqual([
      "Personal",
      "Org B",
      "Org A",
    ]);
    expect(tree.sources.reduce((sum, s) => sum + s.modelCount, 0)).toBe(5);
    // Personal WeChat user sees org B's DeepSeek models too.
    const personalUser = candidate({ modelId: "deepseek-chat", sourceId: "personal", sourceLabel: "Personal", scope: "personal" });
    const personalTree = buildModelTree([personalUser, ...candidates.slice(2)]);
    expect(
      personalTree.sources.some((source) => source.sourceLabel === "Org B"),
    ).toBe(true);
  });

  it("navigates Tier 1 Favorites+Sources -> Tier 2 Providers -> Tier 3 paginated models and sets default", async () => {
    const setDefaultModel = vi.fn(async (_userId: string, _model: ModelRef) => undefined);
    let lastUsed: ModelRef | null = {
      credentialId: "cred-personal",
      modelId: "gpt-4.1",
      reasoning: "provider-default",
    };
    const menu = new ModelsMenuService({
      channelKind: "telegram",
      pageSize: 1,
      listCandidates: async () => candidates,
      getLastUsedModel: async () => lastUsed,
      setDefaultModel: async (userId, model) => {
        await setDefaultModel(userId, model);
        lastUsed = model;
      },
    });
    const key = "conn:chat:user";

    const root = await menu.handleSlashCommand({
      key,
      userId: "u-1",
      text: "/models",
    });
    expect(root?.reply).toContain("Favorites");
    expect(root?.reply).toContain("Sources");
    expect(root?.reply).toContain("Personal");
    expect(root?.reply).toContain("Org A");
    expect(root?.reply).toContain("Org B");
    // Favorite is #1, sources follow: Personal=2, Org A=3, Org B=4.
    const providers = await menu.handlePendingInput({
      key,
      userId: "u-1",
      text: "4",
    });
    expect(providers?.reply).toContain("Favorites");
    expect(providers?.reply).toContain("Org B");
    expect(providers?.reply).toContain("choose a provider");
    expect(providers?.reply).toContain("DeepSeek OrgB");
    // Favorite gpt-4.1 is #1; provider DeepSeek OrgB is #2.
    const modelsPage1 = await menu.handlePendingInput({
      key,
      userId: "u-1",
      text: "2",
    });
    expect(modelsPage1?.reply).toContain("page 1/2");
    expect(modelsPage1?.reply).toContain("deepseek-chat");

    const modelsPage2 = await menu.handlePendingInput({
      key,
      userId: "u-1",
      text: "n",
    });
    expect(modelsPage2?.reply).toContain("page 2/2");
    expect(modelsPage2?.reply).toContain("deepseek-reasoner");

    const backPage = await menu.handlePendingInput({
      key,
      userId: "u-1",
      text: "p",
    });
    expect(backPage?.reply).toContain("deepseek-chat");

    const picked = await menu.handlePendingInput({
      key,
      userId: "u-1",
      text: "1",
    });
    expect(picked?.selectedModel).toEqual({
      credentialId: "cred-org-b",
      modelId: "deepseek-chat",
      reasoning: "provider-default",
    });
    expect(setDefaultModel).toHaveBeenCalledWith("u-1", picked?.selectedModel);
    expect(picked?.reply).toContain("Switched model");
  });

  it("supports direct /models <query> search and back navigation", async () => {
    const setDefaultModel = vi.fn(async () => undefined);
    const menu = new ModelsMenuService({
      channelKind: "discord",
      listCandidates: async () => candidates,
      getLastUsedModel: async () => null,
      setDefaultModel,
    });
    const key = "conn:chat:user";
    const search = await menu.handleSlashCommand({
      key,
      userId: "u-1",
      text: "/models deepseek",
    });
    expect(search?.reply).toContain('Search "deepseek"');
    expect(search?.reply).toContain("deepseek-chat");
    expect(search?.reply).toContain("deepseek-reasoner");
    expect(search?.reply).not.toContain("gpt-4.1");

    const picked = await menu.handlePendingInput({
      key,
      userId: "u-1",
      text: "2",
    });
    expect(picked?.selectedModel?.modelId).toBe("deepseek-reasoner");
    expect(setDefaultModel).toHaveBeenCalledTimes(1);
  });

  it("reuses cross-channel default model via user preferences", () => {
    const staleConversation = {
      id: "c-old",
      ownerUserId: "u-1",
      kind: "channel_mirror",
      lastUsedModelJson: {
        credentialId: "cred-old",
        modelId: "old-model",
        reasoning: "provider-default",
      },
    } as never;
    const newPreference: ModelRef = {
      credentialId: "cred-org-b",
      modelId: "deepseek-chat",
      reasoning: "provider-default",
    };
    // A selection made on any IM channel updates userPreferences; runtime
    // resolves the shared preference over a stale per-channel selection.
    expect(
      resolveModelRef({
        requested: null,
        conversation: staleConversation,
        preference: newPreference,
      }),
    ).toEqual(newPreference);
  });

  it("jumps directly to models when only 1 source and 1 provider exist, keeping favorite at #1", async () => {
    const setDefaultModel = vi.fn(async () => undefined);
    const onlyOneProvider: ModelCandidate[] = [
      candidate({ credentialId: "c1", modelId: "gemini-2.5-pro", providerLabel: "Google", providerId: "google" }),
      candidate({
        credentialId: "c1",
        modelId: "gemini-helium",
        providerLabel: "Google",
        providerId: "google",
        favorite: true,
        isLast: true,
      }),
    ];
    const menu = new ModelsMenuService({
      channelKind: "wechat_ilink",
      listCandidates: async () => onlyOneProvider,
      getLastUsedModel: async () => ({
        credentialId: "c1",
        modelId: "gemini-helium",
        reasoning: "provider-default",
      }),
      setDefaultModel,
    });
    const res = await menu.handleSlashCommand({
      key: "wx:chat:u1",
      userId: "u1",
      text: "/models",
    });
    expect(res?.reply).toContain("1. ⭐ gemini-helium");
    expect(res?.reply).toContain("2. gemini-2.5-pro");
    expect(res?.reply).not.toContain("choose a provider");
    expect(res?.reply).not.toContain("Sources");
    expect(res?.reply).not.toContain("0 back");
  });

  it("jumps directly to providers when 1 source has 2+ providers, keeping favorites at #1", async () => {
    const setDefaultModel = vi.fn(async () => undefined);
    const twoProviders: ModelCandidate[] = [
      candidate({
        credentialId: "c1",
        credentialLabel: "Google",
        providerLabel: "Google",
        providerId: "google",
        modelId: "gemini-helium",
        favorite: true,
        isLast: true,
      }),
      candidate({
        credentialId: "c2",
        credentialLabel: "OpenAI",
        provider: "openai",
        providerLabel: "OpenAI",
        providerId: "openai",
        modelId: "gpt-4.1",
      }),
    ];
    const menu = new ModelsMenuService({
      channelKind: "wechat_ilink",
      listCandidates: async () => twoProviders,
      getLastUsedModel: async () => ({
        credentialId: "c1",
        modelId: "gemini-helium",
        reasoning: "provider-default",
      }),
      setDefaultModel,
    });
    const res = await menu.handleSlashCommand({
      key: "wx:chat:u1",
      userId: "u1",
      text: "/models",
    });
    expect(res?.reply).toContain("Favorites");
    expect(res?.reply).toContain("1. gemini-helium");
    expect(res?.reply).toContain("choose a provider");
    expect(res?.reply).not.toContain("Sources");

    const pickedFav = await menu.handlePendingInput({
      key: "wx:chat:u1",
      userId: "u1",
      text: "1",
    });
    expect(pickedFav?.selectedModel?.modelId).toBe("gemini-helium");
  });

  it("accepts reasoning tier suffix (e.g. '1 high') and rejects unsupported levels", async () => {
    const setDefaultModel = vi.fn(async () => undefined);
    const list: ModelCandidate[] = [
      candidate({
        credentialId: "c1",
        providerLabel: "Google",
        providerId: "google",
        modelId: "gemini-2.5-flash",
      }),
    ];
    const menu = new ModelsMenuService({
      channelKind: "wechat_ilink",
      listCandidates: async () => list,
      setDefaultModel,
    });
    await menu.handleSlashCommand({ key: "wx:1", userId: "u1", text: "/models" });

    const invalid = await menu.handlePendingInput({ key: "wx:1", userId: "u1", text: "1 bogus" });
    expect(invalid?.reply).toContain("Unknown reasoning level");
    expect(setDefaultModel).not.toHaveBeenCalled();

    const picked = await menu.handlePendingInput({ key: "wx:1", userId: "u1", text: "1 high" });
    expect(picked?.selectedModel).toEqual({
      credentialId: "c1",
      modelId: "gemini-2.5-flash",
      reasoning: "high",
    });
    expect(picked?.reply).toContain("reasoning: high");
    expect(setDefaultModel).toHaveBeenCalledTimes(1);
  });

  it("never swallows the no-model state silently", async () => {
    const setDefaultModel = vi.fn(async () => undefined);
    const menu = new ModelsMenuService({
      channelKind: "wechat_ilink",
      listCandidates: async () => [],
      setDefaultModel,
    });
    const result = await menu.handleSlashCommand({
      key: "conn:chat:user",
      userId: "u-1",
      text: "/models",
    });
    expect(result).not.toBeNull();
    expect(result?.handled).toBe(true);
    expect(result?.reply).toBe(NO_MODEL_VISIBLE_MESSAGE);
    expect(result?.reply.length).toBeGreaterThan(20);
    expect(result?.reply.toLowerCase()).toContain("model");
  });
});

describe("model choice side effects", () => {
  const input = { userId: "u", key: "dm:chat:u", conversationId: "c" };

  it("does not replace a newer search with a slower initial /models response", async () => {
    const slow = Promise.withResolvers<ModelCandidate[]>();
    const listCandidates = vi.fn(async () => candidates).mockReturnValueOnce(slow.promise);
    const menu = new ModelsMenuService({ listCandidates, setDefaultModel: vi.fn() });
    const first = menu.handleSlashCommand({ ...input, text: "/models" });
    await menu.handleSlashCommand({ ...input, text: "/models deepseek" });
    slow.resolve(candidates);
    expect(await first).toEqual({ handled: true, reply: "" });
    expect((await menu.handlePendingInput({ ...input, text: "1" }))?.selectedModel?.modelId).toMatch(/^deepseek/);
  });

  it("drops a cancelled or failed first load", async () => {
    const listCandidates = vi.fn(async () => candidates);
    const menu = new ModelsMenuService({ listCandidates, setDefaultModel: vi.fn() });
    const first = menu.handleSlashCommand({ ...input, text: "/models" });
    menu.clearPending(input.key);
    expect(await first).toEqual({ handled: true, reply: "" });
    listCandidates.mockRejectedValueOnce(new Error("offline"));
    await expect(menu.handleSlashCommand({ ...input, text: "/models" })).rejects.toThrow("offline");
    expect(menu.hasPending(input.key)).toBe(false);
  });

  it("saves a choice once for both scopes when two replies arrive together", async () => {
    const setDefaultModel = vi.fn(async () => undefined);
    const menu = new ModelsMenuService({ listCandidates: async () => candidates, setDefaultModel });
    await menu.handleSlashCommand({ ...input, text: "/models" });
    const results = await Promise.all([1, 2].map(() => menu.handlePendingInput({ ...input, text: "1" })));
    expect(setDefaultModel).toHaveBeenCalledExactlyOnceWith("u", {
      credentialId: "cred-personal", modelId: "gpt-4.1", reasoning: "provider-default",
    }, "c");
    expect(results.filter((result) => result?.selectedModel)).toHaveLength(1);
    expect(menu.hasPending(input.key)).toBe(false);
  });

  it("cannot resurrect a cancelled menu from a delayed catalog response", async () => {
    let release!: (value: ModelCandidate[]) => void;
    const loading = new Promise<ModelCandidate[]>((resolve) => { release = resolve; });
    const listCandidates = vi.fn(async () => candidates).mockReturnValueOnce(Promise.resolve(candidates))
      .mockReturnValueOnce(loading);
    const menu = new ModelsMenuService({ listCandidates, setDefaultModel: vi.fn() });
    await menu.handleSlashCommand({ ...input, text: "/models" });
    const pending = menu.handlePendingInput({ ...input, text: "2" });
    menu.clearPending(input.key);
    release(candidates);
    expect((await pending)?.selectedModel).toBeUndefined();
    expect(menu.hasPending(input.key)).toBe(false);
  });

  it("does not drop a fresh menu while the previous save finishes", async () => {
    let finish!: () => void;
    const saving = new Promise<void>((resolve) => { finish = resolve; });
    const setDefaultModel = vi.fn(() => saving);
    const menu = new ModelsMenuService({ listCandidates: async () => candidates, setDefaultModel });
    await menu.handleSlashCommand({ ...input, text: "/models" });
    const first = menu.handlePendingInput({ ...input, text: "1" });
    await vi.waitFor(() => expect(setDefaultModel).toHaveBeenCalledOnce());
    await menu.handleSlashCommand({ ...input, text: "/models deepseek" });
    finish();
    await first;
    expect(menu.hasPending(input.key)).toBe(true);
    expect((await menu.handlePendingInput({ ...input, text: "1" }))?.selectedModel?.modelId).toMatch(/^deepseek/);
  });

  it("preserves the root labels, numbering and back button across channels", async () => {
    for (const channelKind of ["telegram", "discord"] as const) {
      const menu = new ModelsMenuService({ channelKind, listCandidates: async () => candidates, setDefaultModel: vi.fn() });
      const root = await menu.handleSlashCommand({ ...input, text: "/models" });
      expect(root?.reply).toContain("1. gpt-4.1 (OpenAI Personal · Personal)");
      expect(root?.reply).toContain("2. Personal (1 providers · 2 models)");
      if (channelKind === "telegram") {
        expect(root?.replyMarkup).toMatchObject({ inline_keyboard: expect.arrayContaining([
          [{ text: "⭐ gpt-4.1 (Personal)", callback_data: "ovo:menu:1" }],
          [{ text: "📂 Personal (2)", callback_data: "ovo:menu:2" }],
        ]) });
        const next = await menu.handlePendingInput({ ...input, text: "2" });
        expect(next?.replyMarkup).toMatchObject({ inline_keyboard: expect.arrayContaining([
          [{ text: "← Back", callback_data: "ovo:menu:0" }],
        ]) });
      } else {
        expect(root?.components).toMatchObject([{ components: [{
          placeholder: "Choose a favorite or source",
          options: expect.arrayContaining([{ label: "Personal", description: "1 providers · 2 models", value: "ovo:menu:2" }]),
        }] }]);
      }
    }
  });
});
