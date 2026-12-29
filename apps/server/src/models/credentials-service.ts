import { and, eq } from "drizzle-orm";
import type { ModelCapability, ModelEndpointConfig, ProviderKind } from "@helloovo/shared";
import { db } from "../db/index.js";
import { members, modelEndpoints, providerCredentials } from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { findCatalogEntry } from "./catalog.js";
import { serializeReasoningLevelsJson } from "./connection-test.js";
import { isGlobalProviderCredential } from "./system-free.js";

export type ServiceError = {
  ok: false;
  status: 400 | 403 | 404;
  code: "validation_error" | "forbidden" | "not_found";
  message: string;
};

export async function findManageableProviderCredential(
  userId: string,
  id: string,
  forbiddenMessage?: string,
): Promise<{ ok: true; credential: typeof providerCredentials.$inferSelect } | ServiceError> {
  const [row] = await db
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.id, id))
    .limit(1);
  if (!row) {
    return { ok: false, status: 404, code: "not_found", message: "Credential not found" };
  }
  if (isGlobalProviderCredential(row)) {
    return {
      ok: false,
      status: 403,
      code: "forbidden",
      message: "Global provider credentials are read-only and managed by server configuration.",
    };
  }
  if (row.userId !== userId) {
    if (!row.orgId) {
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: forbiddenMessage ?? "Forbidden",
      };
    }
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, row.orgId)))
      .limit(1);
    if (!member || !["owner", "admin"].includes(member.role)) {
      return {
        ok: false,
        status: 403,
        code: "forbidden",
        message: forbiddenMessage ?? "Organization admin required",
      };
    }
  }
  return { ok: true, credential: row };
}

export async function upsertNormalizedEndpoints(
  credentialId: string,
  capability: typeof modelEndpoints.$inferInsert.capability,
  isCustom: boolean,
  endpoints: readonly ModelEndpointConfig[],
): Promise<void> {
  for (const ep of endpoints) {
    const catalog = isCustom ? undefined : findCatalogEntry(ep.modelId);
    const reasoningLevelsJson = serializeReasoningLevelsJson(ep.reasoningLevels);
    const supportsVision =
      ep.supportsVision ?? (isCustom ? false : (catalog?.supportsVision ?? false));
    const contextWindow =
      ep.contextWindow ?? (isCustom ? null : (catalog?.contextWindow ?? null));
    const supportsReasoning = Boolean(
      (ep.reasoningLevels && ep.reasoningLevels.length > 0) ||
        (!isCustom && catalog?.supportsReasoning),
    );
    await db
      .insert(modelEndpoints)
      .values({
        credentialId,
        modelId: ep.modelId,
        capability,
        contextWindow,
        maxOutputTokens: isCustom ? null : (catalog?.maxOutputTokens ?? null),
        supportsVision,
        supportsTools: isCustom ? true : (catalog?.supportsTools ?? true),
        supportsReasoning,
        reasoningLevelsJson,
        inputCostPerMillion: isCustom ? null : (catalog?.inputCostPerMillion ?? null),
        outputCostPerMillion: isCustom ? null : (catalog?.outputCostPerMillion ?? null),
        cacheReadCostPerMillion: isCustom ? null : (catalog?.cacheReadCostPerMillion ?? null),
        cacheWriteCostPerMillion: isCustom ? null : (catalog?.cacheWriteCostPerMillion ?? null),
      })
      .onConflictDoUpdate({
        target: [modelEndpoints.credentialId, modelEndpoints.modelId],
        set: {
          capability,
          contextWindow,
          supportsVision,
          supportsReasoning,
          reasoningLevelsJson,
          updatedAt: new Date(),
        },
      });
  }
}

export async function createProviderCredential(input: {
  userId: string;
  orgId?: string | null;
  label: string;
  provider: ProviderKind;
  capability: ModelCapability;
  baseUrl?: string | null;
  apiKey: string;
  modelIds: string[];
  normalizedEndpoints?: readonly ModelEndpointConfig[];
  isCustom?: boolean;
  supportsVision?: boolean;
  createdByUserId?: string | null;
  /** "all" syncs normalizedEndpoints or modelIds rows; "wildcard_only" inserts only `*` when supportsVision is set. */
  endpointMode?: "all" | "wildcard_only";
}): Promise<typeof providerCredentials.$inferSelect> {
  const [created] = await db
    .insert(providerCredentials)
    .values({
      userId: input.orgId ? null : input.userId,
      orgId: input.orgId ?? null,
      label: input.label,
      provider: input.provider,
      baseUrl: input.baseUrl ?? null,
      encryptedApiKey: encryptAtRest(input.apiKey),
      capability: input.capability,
      modelIdsJson: input.modelIds,
      ...(input.createdByUserId !== undefined ? { createdByUserId: input.createdByUserId } : {}),
    })
    .returning();

  const endpointMode = input.endpointMode ?? "all";
  if (endpointMode === "wildcard_only") {
    if (created && input.supportsVision !== undefined) {
      await db.insert(modelEndpoints).values({
        credentialId: created.id,
        modelId: "*",
        capability: input.capability,
        supportsVision: input.supportsVision,
      });
    }
  } else if (input.normalizedEndpoints !== undefined) {
    await upsertNormalizedEndpoints(
      created!.id,
      input.capability,
      Boolean(input.isCustom),
      input.normalizedEndpoints,
    );
  } else {
    const targets =
      input.modelIds.length > 0
        ? input.modelIds
        : input.supportsVision !== undefined
          ? ["*"]
          : [];
    for (const modelId of targets) {
      const catalog =
        input.isCustom || modelId === "*" ? undefined : findCatalogEntry(modelId);
      await db
        .insert(modelEndpoints)
        .values({
          credentialId: created!.id,
          modelId,
          capability: input.capability,
          contextWindow: catalog?.contextWindow ?? null,
          maxOutputTokens: catalog?.maxOutputTokens ?? null,
          supportsVision: input.supportsVision ?? catalog?.supportsVision ?? false,
          supportsTools: catalog?.supportsTools ?? true,
          supportsReasoning: catalog?.supportsReasoning ?? false,
          reasoningLevelsJson: null,
          inputCostPerMillion: catalog?.inputCostPerMillion ?? null,
          outputCostPerMillion: catalog?.outputCostPerMillion ?? null,
          cacheReadCostPerMillion: catalog?.cacheReadCostPerMillion ?? null,
          cacheWriteCostPerMillion: catalog?.cacheWriteCostPerMillion ?? null,
        })
        .onConflictDoNothing();
    }
  }

  return created!;
}

export async function deleteProviderCredential(
  userId: string,
  id: string,
  forbiddenMessage?: string,
): Promise<{ ok: true; deletedId: string } | ServiceError> {
  const found = await findManageableProviderCredential(userId, id, forbiddenMessage);
  if (!found.ok) return found;
  await db.delete(providerCredentials).where(eq(providerCredentials.id, found.credential.id));
  return { ok: true, deletedId: found.credential.id };
}
