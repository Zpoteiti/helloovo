import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  members,
  mcpServers,
  modelPricingOverrides,
  providerCredentials,
  type Conversation,
} from "../db/schema.js";
import type { ModelRef } from "@helloovo/shared";
import { CapabilityMismatchError } from "../models/registry.js";
import { decryptAtRest } from "../lib/crypto.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";

export function resolveModelRef(input: {
  requested?: ModelRef | null;
  conversation: Conversation;
  preference?: ModelRef | null;
}): ModelRef | null {
  return input.requested ?? input.conversation.lastUsedModelJson ?? input.preference ?? null;
}

export async function resolveChatCredential(
  userId: string,
  modelRef: ModelRef | null,
) {
  if (modelRef) {
    const [row] = await db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.id, modelRef.credentialId))
      .limit(1);
    if (!row) {
      throw Object.assign(new Error("Model credential not found"), {
        code: "not_found",
      });
    }
    if (row.capability !== "chat") {
      throw new CapabilityMismatchError(row.capability, "chat");
    }
    if (row.userId && row.userId !== userId) {
      const memberOrgIds = (
        await db
          .select({ orgId: members.organizationId })
          .from(members)
          .where(eq(members.userId, userId))
      ).map((item) => item.orgId);
      if (!row.orgId || !memberOrgIds.includes(row.orgId)) {
        throw Object.assign(new Error("Model credential not accessible"), {
          code: "forbidden",
        });
      }
    }
    return { credential: row, modelId: modelRef.modelId };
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
      modelId: personal.modelIdsJson[0] ?? "gpt-4o-mini",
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
        modelId: shared.modelIdsJson[0] ?? "gpt-4o-mini",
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
