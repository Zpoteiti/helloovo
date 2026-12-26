import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  members,
  mcpServers,
  modelPricingOverrides,
  providerCredentials,
  type Conversation,
} from "../db/schema.js";
import {
  findProviderPresetForCredential,
  stripLitellmProviderPrefix,
  type ModelRef,
} from "@helloovo/shared";
import { getModelCatalog } from "../models/catalog.js";
import { CapabilityMismatchError } from "../models/registry.js";
import { decryptAtRest } from "../lib/crypto.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";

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
  google: ["gemini-2.5-flash", "gemini-2.5-pro", "gemini-2.0-flash"],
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
        throw Object.assign(new Error("Model credential not found"), {
          code: "not_found",
        });
      }
    } else if (row.capability !== "chat") {
      if (!options.allowFallback) {
        throw new CapabilityMismatchError(row.capability, "chat");
      }
    } else if (row.userId && row.userId !== userId) {
      const memberOrgIds = (
        await db
          .select({ orgId: members.organizationId })
          .from(members)
          .where(eq(members.userId, userId))
      ).map((item) => item.orgId);
      if (!row.orgId || !memberOrgIds.includes(row.orgId)) {
        if (!options.allowFallback) {
          throw Object.assign(new Error("Model credential not accessible"), {
            code: "forbidden",
          });
        }
      } else {
        usable = true;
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
  throw Object.assign(new Error("No chat model credential configured"), {
    code: "no_model_configured",
  });
}

export async function fetchPricingOverride(modelId: string) {
  const [row] = await db
    .select()
    .from(modelPricingOverrides)
    .where(eq(modelPricingOverrides.modelId, modelId))
    .limit(1);
  return row ?? null;
}

export async function searchCloudToolsForUser(userId: string, query: string) {
  const servers = await db
    .select()
    .from(mcpServers)
    .where(and(eq(mcpServers.ownerUserId, userId), eq(mcpServers.enabled, true)));
  const results: Array<{ name: string; description?: string; inputSchema?: unknown }> = [];
  for (const server of servers) {
    try {
      const bearerToken = server.encryptedSecret
        ? decryptAtRest(server.encryptedSecret)
        : undefined;
      const tools = await cloudMcpHub.listTools({
        userId,
        serverId: server.id,
        url: server.url,
        transport: server.transport === "sse" ? "sse" : "http",
        bearerToken,
      });
      for (const tool of tools) {
        const hay = `${tool.name} ${tool.description ?? ""}`.toLowerCase();
        if (query && !hay.includes(query.toLowerCase())) continue;
        results.push({
          name: `${server.name}__${tool.name}`,
          description: tool.description,
          inputSchema: tool.inputSchema,
        });
      }
    } catch {
      // Unreachable cloud server is ignored for search.
    }
  }
  return results;
}
