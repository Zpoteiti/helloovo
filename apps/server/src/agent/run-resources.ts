import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  members,
  modelEndpoints,
  modelPricingOverrides,
  providerCredentials,
  type Conversation,
} from "../db/schema.js";
import {
  findProviderPresetForCredential,
  isCustomModelEndpoint,
  stripLitellmProviderPrefix,
  type ConcreteReasoningTier,
  type ModelRef,
  type ReasoningTier,
} from "@helloovo/shared";
import { findCatalogEntry, getModelCatalog } from "../models/catalog.js";
import { parseReasoningLevelsJson } from "../models/connection-test.js";
import { CapabilityMismatchError } from "../models/registry.js";
import {
  isSystemFreeCredentialId,
  isSystemFreeModelEnabled,
} from "../models/system-free.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import {
  listAccessibleMcpServers,
  resolveUserMcpBearerToken,
} from "../mcp/oauth.js";
import { canAccessModelCredential } from "../security/access.js";
import { scoreToolSearchMatch } from "./tool-search.js";

export function resolveModelRef(input: {
  requested?: ModelRef | null;
  conversation: Conversation;
  preference?: ModelRef | null;
}): ModelRef | null {
  // Cross-channel default: user_preferences.lastUsedModelJson wins over a
  // stale per-conversation selection unless the caller explicitly requests one.
  return input.requested ?? input.preference ?? input.conversation.lastUsedModelJson ?? null;
}

const PREFERRED_DEFAULT_MODELS: Record<string, readonly string[]> = {
  openai: ["gpt-4.1-mini", "gpt-4.1", "gpt-4o-mini", "gpt-4o"],
  anthropic: ["claude-sonnet-4-5", "claude-haiku-4-5", "claude-3-5-sonnet-latest"],
  google: [
    "gemini-3.5-flash-lite",
    "gemini-3.5-flash",
    "gemini-flash-lite-latest",
    "gemini-2.5-pro",
    "gemini-2.5-flash",
  ],
  deepseek: ["deepseek-chat", "deepseek-reasoner"],
  xai: ["grok-3-mini", "grok-3"],
  groq: ["llama-3.3-70b-versatile"],
  mistral: ["mistral-large-latest"],
  moonshot: ["kimi-k2", "moonshot-v1-auto"],
  zhipu: ["glm-4.5", "glm-4.5-air"],
  minimax: ["MiniMax-M1"],
  dashscope: ["qwen-max", "qwen-plus"],
};

export function pickDefaultModelIdForCredential(credential: {
  provider: string;
  baseUrl?: string | null;
  modelIdsJson?: string[] | null;
}): string {
  const configured = credential.modelIdsJson?.find((id) => Boolean(id?.trim()));
  if (configured) return configured.trim();

  const preset = findProviderPresetForCredential(
    credential.provider,
    credential.baseUrl,
  );
  if (preset?.isCustom) {
    throw Object.assign(
      new Error(
        `No model selected for custom provider "${credential.baseUrl ?? credential.provider}". Please choose a model in the chat picker or configure Model IDs in Settings → Models.`,
      ),
      { code: "no_model_configured" },
    );
  }
  const catalog = getModelCatalog("chat");
  const matchingIds: string[] = [];
  for (const entry of catalog) {
    const matchesPreset =
      preset && preset.litellmProviders.length > 0
        ? entry.litellmProvider
          ? preset.litellmProviders.includes(entry.litellmProvider.toLowerCase())
          : entry.provider === preset.provider
        : entry.provider === credential.provider;
    if (!matchesPreset) continue;
    matchingIds.push(stripLitellmProviderPrefix(entry.modelId, entry.litellmProvider));
  }

  const preferred = (preset && PREFERRED_DEFAULT_MODELS[preset.id]) ?? [];
  for (const candidate of preferred) {
    const exact = matchingIds.find((id) => id.toLowerCase() === candidate.toLowerCase());
    if (exact) return exact;
  }
  const cleanFirst = matchingIds.find(
    (id) => !/(robotics|deep-research|tts|embedding|whisper|imagen|veo)/i.test(id),
  );
  if (cleanFirst) return cleanFirst;
  if (matchingIds[0]) return matchingIds[0];
  if (preferred[0]) return preferred[0];

  throw Object.assign(
    new Error(
      `No model selected for "${credential.provider}". Please choose a model in the chat picker or configure Model IDs in Settings → Models.`,
    ),
    { code: "no_model_configured" },
  );
}

export async function resolveChatCredential(
  userId: string,
  modelRef: ModelRef | null,
  options: { allowFallback?: boolean } = {},
) {
  if (modelRef) {
    const [row] = await db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.id, modelRef.credentialId))
      .limit(1);
    let usable = false;
    if (!row) {
      if (!options.allowFallback) {
        throw Object.assign(
          new Error(
            isSystemFreeCredentialId(modelRef.credentialId)
              ? "The free trial model is currently offline. Add your own API key in Settings → Models to continue."
              : "Model credential not found",
          ),
          {
            code: isSystemFreeCredentialId(modelRef.credentialId)
              ? "free_model_unavailable"
              : "not_found",
          },
        );
      }
    } else if (row.capability !== "chat") {
      if (!options.allowFallback) {
        throw new CapabilityMismatchError(row.capability, "chat");
      }
    } else if (!(await canAccessModelCredential(userId, row))) {
      if (!options.allowFallback) {
        throw Object.assign(
          new Error(
            isSystemFreeCredentialId(row.id)
              ? "The free trial model is currently offline. Add your own API key in Settings → Models to continue."
              : "Model credential not accessible",
          ),
          {
            code: isSystemFreeCredentialId(row.id)
              ? "free_model_unavailable"
              : "forbidden",
          },
        );
      }
    } else {
      usable = true;
    }
    if (usable && row) {
      return { credential: row, modelId: modelRef.modelId };
    }
  }
  const [personal] = await db
    .select()
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.userId, userId),
        eq(providerCredentials.capability, "chat"),
      ),
    )
    .orderBy(desc(providerCredentials.createdAt))
    .limit(1);
  if (personal) {
    return {
      credential: personal,
      modelId: pickDefaultModelIdForCredential(personal),
    };
  }
  const orgRows = await db
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  const orgIds = orgRows.map((row) => row.orgId);
  if (orgIds.length > 0) {
    const [shared] = await db
      .select()
      .from(providerCredentials)
      .where(
        and(
          inArray(providerCredentials.orgId, orgIds),
          eq(providerCredentials.capability, "chat"),
        ),
      )
      .orderBy(desc(providerCredentials.createdAt))
      .limit(1);
    if (shared) {
      return {
        credential: shared,
        modelId: pickDefaultModelIdForCredential(shared),
      };
    }
  }
  const globalRows = await db
    .select()
    .from(providerCredentials)
    .where(
      and(
        isNull(providerCredentials.userId),
        isNull(providerCredentials.orgId),
        eq(providerCredentials.capability, "chat"),
      ),
    )
    .orderBy(desc(providerCredentials.createdAt));
  const globalRow = globalRows.find(
    (row) => !isSystemFreeCredentialId(row.id) || isSystemFreeModelEnabled(row.id),
  );
  if (globalRow) {
    return {
      credential: globalRow,
      modelId: pickDefaultModelIdForCredential(globalRow),
    };
  }
  throw Object.assign(new Error("No chat model credential configured"), {
    code: "no_model_configured",
  });
}

export interface PricingOverrideLookup {
  modelId: string;
  userId?: string | null;
  orgId?: string | null;
  provider?: string | null;
}

export function resolvePricingOverrideKeys(credential: {
  id?: string | null;
  userId?: string | null;
  orgId?: string | null;
  provider: string;
  baseUrl?: string | null;
  label?: string | null;
}): { userId: string; orgId: null; providers: string[] } | null {
  if (isSystemFreeCredentialId(credential.id)) return null;
  const orgId = credential.orgId?.trim() || null;
  const userId = credential.userId?.trim() || null;
  // Org-owned keys must not read a user's personal override; global/ownerless keys have no user owner.
  // model_pricing_overrides currently has no org_id column, so org keys fail closed here.
  if (orgId || !userId) return null;
  const preset = findProviderPresetForCredential(
    credential.provider,
    credential.baseUrl,
  );
  const label = credential.label?.trim() || "";
  if (isCustomModelEndpoint(credential.provider, credential.baseUrl)) {
    return label ? { userId, orgId: null, providers: [label] } : null;
  }
  const presetProvider = preset?.id ?? credential.provider;
  const providers = Array.from(
    new Set([label, presetProvider].filter((value) => value.length > 0)),
  );
  if (providers.length === 0) return null;
  return { userId, orgId: null, providers };
}

export async function fetchPricingOverride(lookup: PricingOverrideLookup) {
  const modelId = lookup.modelId.trim();
  const userId = lookup.userId?.trim() || null;
  const orgId = lookup.orgId?.trim() || null;
  const provider = lookup.provider?.trim() || null;
  if (!modelId || !userId || orgId || !provider) {
    return null;
  }
  const [row] = await db
    .select()
    .from(modelPricingOverrides)
    .where(
      and(
        eq(modelPricingOverrides.userId, userId),
        eq(modelPricingOverrides.modelId, modelId),
        eq(modelPricingOverrides.provider, provider),
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function fetchPricingOverrideForCredential(
  credential: Parameters<typeof resolvePricingOverrideKeys>[0],
  modelId: string,
) {
  const trimmedModelId = modelId.trim();
  const key = resolvePricingOverrideKeys(credential);
  if (!trimmedModelId || !key) return null;
  for (const provider of key.providers) {
    const match = await fetchPricingOverride({ userId: key.userId, modelId: trimmedModelId, provider });
    if (!match) continue;
    // Legacy overrides were stored by display name. Neither duplicate may
    // inherit an ambiguous price. New prices use the credential ID directly.
    if (provider === credential.label?.trim()) {
      const siblings = await db.select({ id: providerCredentials.id }).from(providerCredentials).where(and(
        eq(providerCredentials.userId, key.userId), eq(providerCredentials.label, provider),
        isNull(providerCredentials.orgId),
      )).limit(2);
      if (siblings.some(row => row.id !== credential.id)) continue;
    }
    return match;
  }
  return null;
}

export function validateReasoningForModel(
  modelId: string,
  candidate?: string | null,
  options?: {
    isCustom?: boolean;
    endpointReasoningLevels?: readonly ConcreteReasoningTier[] | null;
  },
): Exclude<ReasoningTier, "provider-default"> | undefined {
  if (!candidate || candidate === "provider-default") return undefined;
  if (options?.endpointReasoningLevels && options.endpointReasoningLevels.length > 0) {
    return options.endpointReasoningLevels.includes(
      candidate as ConcreteReasoningTier,
    )
      ? (candidate as Exclude<ReasoningTier, "provider-default">)
      : undefined;
  }
  if (options?.isCustom) {
    return undefined;
  }
  const allowed = findCatalogEntry(modelId)?.reasoningLevels ?? [];
  if (allowed.length === 0 || allowed.includes(candidate as ReasoningTier)) {
    return candidate as Exclude<ReasoningTier, "provider-default">;
  }
  return undefined;
}

async function resolveReasoningOptionsForCredential(
  credential: Pick<typeof providerCredentials.$inferSelect, "id" | "provider" | "baseUrl">,
  modelId: string,
) {
  const isCustom = Boolean(
    findProviderPresetForCredential(credential.provider, credential.baseUrl)
      ?.isCustom,
  );
  const [ep] = await db
    .select({ reasoningLevelsJson: modelEndpoints.reasoningLevelsJson })
    .from(modelEndpoints)
    .where(
      and(
        eq(modelEndpoints.credentialId, credential.id),
        eq(modelEndpoints.modelId, modelId),
      ),
    )
    .limit(1);
  return {
    isCustom,
    endpointReasoningLevels: parseReasoningLevelsJson(ep?.reasoningLevelsJson),
  };
}

export interface SubagentCredentialLike {
  id: string;
  userId: string | null;
  orgId: string | null;
  provider: string;
  baseUrl: string | null;
  capability: string;
  modelIdsJson: string[] | null;
}

/**
 * Pure matcher for resolving a parent agent's optional `model` string on
 * `delegate_subagent` across accessible chat credentials.
 */
export function matchSubagentModelCandidate<T extends SubagentCredentialLike>(input: {
  requestedModel: string;
  credentials: T[];
  endpointModelIdsByCredential?: Map<string, string[]>;
  parentCredentialId?: string | null;
  parentModelId?: string | null;
  userId: string;
}): { credential: T; modelId: string } | null {
  const raw = input.requestedModel.trim();
  if (!raw) return null;

  // Support explicit "<credentialId>:<modelId>" when the prefix matches a real
  // accessible credential ID (so OpenRouter IDs like "meta-llama/x:free" stay intact).
  const colonIdx = raw.indexOf(":");
  if (colonIdx > 0) {
    const maybeCredId = raw.slice(0, colonIdx).trim();
    const maybeModelId = raw.slice(colonIdx + 1).trim();
    const exactCred = input.credentials.find((cred) => cred.id === maybeCredId);
    if (exactCred && maybeModelId) {
      return { credential: exactCred, modelId: maybeModelId };
    }
  }

  const needle = raw.toLowerCase();
  const catalog = getModelCatalog("chat");
  const ranked: Array<{ score: number; credential: T; modelId: string }> = [];

  for (const cred of input.credentials) {
    const scopeBonus = cred.userId === input.userId ? 20 : 0;
    const parentBonus =
      input.parentCredentialId && cred.id === input.parentCredentialId ? 10 : 0;

    if (
      input.parentCredentialId &&
      input.parentModelId &&
      cred.id === input.parentCredentialId &&
      input.parentModelId.toLowerCase() === needle
    ) {
      ranked.push({ score: 100 + scopeBonus + parentBonus, credential: cred, modelId: input.parentModelId });
      continue;
    }

    const explicitIds = [
      ...(cred.modelIdsJson ?? []),
      ...(input.endpointModelIdsByCredential?.get(cred.id) ?? []),
    ].filter((id) => id && id !== "*");
    const explicitHit = explicitIds.find((id) => id.trim().toLowerCase() === needle);
    if (explicitHit) {
      ranked.push({ score: 80 + scopeBonus + parentBonus, credential: cred, modelId: explicitHit.trim() });
      continue;
    }

    const preset = findProviderPresetForCredential(cred.provider, cred.baseUrl);
    if (preset?.isCustom) continue;

    for (const entry of catalog) {
      const matchesPreset =
        preset && preset.litellmProviders.length > 0
          ? entry.litellmProvider
            ? preset.litellmProviders.includes(entry.litellmProvider.toLowerCase())
            : entry.provider === preset.provider
          : entry.provider === cred.provider;
      if (!matchesPreset) continue;
      const stripped = stripLitellmProviderPrefix(entry.modelId, entry.litellmProvider);
      if (stripped.toLowerCase() === needle || entry.modelId.toLowerCase() === needle) {
        ranked.push({ score: 40 + scopeBonus + parentBonus, credential: cred, modelId: stripped });
        break;
      }
    }
  }

  if (ranked.length === 0) return null;
  ranked.sort((a, b) => b.score - a.score);
  return { credential: ranked[0]!.credential, modelId: ranked[0]!.modelId };
}

export async function resolveSubagentModel(input: {
  userId: string;
  requestedModel?: string | null;
  requestedReasoning?: string | null;
  userDefault?: ModelRef | null;
  /** Optional fallback chat model ref used when no parent chat model exists (e.g. voice callers). */
  fallbackModelRef?: ModelRef | null;
  parent?: {
    credential: typeof providerCredentials.$inferSelect;
    modelId: string;
    reasoning?: Exclude<ReasoningTier, "provider-default">;
  } | null;
}): Promise<{
  credential: typeof providerCredentials.$inferSelect;
  modelId: string;
  reasoning?: Exclude<ReasoningTier, "provider-default">;
  source: "override" | "user_default" | "parent" | "fallback";
}> {
  const requested = input.requestedModel?.trim();
  if (requested) {
    const memberRows = await db
      .select({ orgId: members.organizationId })
      .from(members)
      .where(eq(members.userId, input.userId));
    const orgIds = memberRows.map((row) => row.orgId);
    const scopeConds = [
      eq(providerCredentials.userId, input.userId),
      and(isNull(providerCredentials.userId), isNull(providerCredentials.orgId)),
    ];
    if (orgIds.length > 0) {
      scopeConds.push(inArray(providerCredentials.orgId, orgIds));
    }
    const rawCreds = await db
      .select()
      .from(providerCredentials)
      .where(and(eq(providerCredentials.capability, "chat"), or(...scopeConds)))
      .orderBy(desc(providerCredentials.createdAt));
    const creds = rawCreds.filter(
      (cred) => !isSystemFreeCredentialId(cred.id) || isSystemFreeModelEnabled(cred.id),
    );
    const credIds = creds.map((cred) => cred.id);
    const endpointMap = new Map<string, string[]>();
    if (credIds.length > 0) {
      const epRows = await db
        .select({ credentialId: modelEndpoints.credentialId, modelId: modelEndpoints.modelId })
        .from(modelEndpoints)
        .where(inArray(modelEndpoints.credentialId, credIds));
      for (const ep of epRows) {
        if (ep.modelId === "*") continue;
        const list = endpointMap.get(ep.credentialId) ?? [];
        list.push(ep.modelId);
        endpointMap.set(ep.credentialId, list);
      }
    }
    const matched = matchSubagentModelCandidate({
      requestedModel: requested,
      credentials: creds,
      endpointModelIdsByCredential: endpointMap,
      parentCredentialId: input.parent?.credential.id ?? null,
      parentModelId: input.parent?.modelId ?? null,
      userId: input.userId,
    });
    if (!matched) {
      throw Object.assign(
        new Error(
          `Subagent model "${requested}" was not found under your accessible chat credentials. Omit "model" to use the default subagent model, or call tool_search("ovo_models_list") to inspect configured credentials.`,
        ),
        { code: "model_not_found" },
      );
    }
    return {
      credential: matched.credential,
      modelId: matched.modelId,
      reasoning: validateReasoningForModel(
        matched.modelId,
        input.requestedReasoning ?? undefined,
        await resolveReasoningOptionsForCredential(
          matched.credential,
          matched.modelId,
        ),
      ),
      source: "override",
    };
  }

  if (input.userDefault) {
    try {
      const resolved = await resolveChatCredential(input.userId, input.userDefault, {
        allowFallback: false,
      });
      return {
        credential: resolved.credential,
        modelId: resolved.modelId,
        reasoning: validateReasoningForModel(
          resolved.modelId,
          input.requestedReasoning ?? input.userDefault.reasoning,
          await resolveReasoningOptionsForCredential(
            resolved.credential,
            resolved.modelId,
          ),
        ),
        source: "user_default",
      };
    } catch {
      // Stale/deleted default subagent credential gracefully falls back to parent/chat fallback.
    }
  }

  if (input.parent && input.parent.credential.capability === "chat") {
    return {
      credential: input.parent.credential,
      modelId: input.parent.modelId,
      reasoning: validateReasoningForModel(
        input.parent.modelId,
        input.requestedReasoning ?? input.parent.reasoning,
        await resolveReasoningOptionsForCredential(
          input.parent.credential,
          input.parent.modelId,
        ),
      ),
      source: "parent",
    };
  }

  const fallback = await resolveChatCredential(
    input.userId,
    input.fallbackModelRef ?? null,
    { allowFallback: true },
  );
  return {
    credential: fallback.credential,
    modelId: fallback.modelId,
    reasoning: validateReasoningForModel(
      fallback.modelId,
      input.requestedReasoning ?? input.fallbackModelRef?.reasoning,
      await resolveReasoningOptionsForCredential(
        fallback.credential,
        fallback.modelId,
      ),
    ),
    source: "fallback",
  };
}

export async function searchCloudToolsForUser(userId: string, query: string) {
  const servers = await listAccessibleMcpServers(userId);
  const scored: Array<{
    score: number;
    tool: { name: string; description?: string; inputSchema?: unknown };
  }> = [];
  for (const server of servers) {
    try {
      const bearerToken = await resolveUserMcpBearerToken(userId, server);
      if (server.authType === "oauth" && !bearerToken) continue;
      const tools = await cloudMcpHub.listTools({
        userId,
        serverId: server.id,
        url: server.url,
        transport: server.transport === "sse" ? "sse" : "http",
        bearerToken,
      });
      for (const tool of tools) {
        const hay = `${server.name} ${tool.name} ${tool.description ?? ""}`;
        const score = scoreToolSearchMatch(hay, query);
        if (score <= 0) continue;
        scored.push({
          score,
          tool: {
            name: `${server.name}__${tool.name}`,
            description: tool.description,
            inputSchema: tool.inputSchema,
          },
        });
      }
    } catch {
      // Unreachable cloud server is ignored for search.
    }
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.tool);
}
