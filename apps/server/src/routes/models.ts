import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  CreateProviderCredentialSchema,
  ErrorCodes,
  ModelCapabilitySchema,
  TestConnectionSchema,
  UpdateProviderCredentialSchema,
  findProviderPresetForCredential,
  type ConcreteReasoningTier,
  type ModelEndpointConfig,
} from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  members,
  modelEndpoints,
  modelPricingOverrides,
  organizations,
  providerCredentials,
  usageLedger,
  users,
} from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import { assertSafeOutboundUrl, safeFetch } from "../lib/safe-fetch.js";
import { getRedisClient } from "../infra/redis.js";
import {
  listAccessibleProviderCredentials,
  requireOrgAdminRole as requireOrgAdmin,
  requireOrgMember,
} from "../security/access.js";
import { findCatalogEntry, getModelCatalog, getCatalogUpdatedAt } from "../models/catalog.js";
import {
  getGlobalFreeQuotaMetadata,
  isGlobalProviderCredential,
  isSystemFreeCredentialId,
} from "../models/system-free.js";
import {
  parseReasoningLevelsJson,
  serializeReasoningLevelsJson,
  testModelConnection,
} from "../models/connection-test.js";
import { ApiHttpError, parseJsonBody, parseQueryInt, requireUser } from "./helpers.js";

export const modelRoutes = new Hono();

interface SanitizedModelEndpoint {
  modelId: string;
  supportsVision: boolean;
  contextWindow: number | null;
  reasoningLevels: ConcreteReasoningTier[] | null;
}

function toSanitizedEndpoints(
  rows: Array<{
    modelId: string;
    supportsVision: boolean;
    contextWindow: number | null;
    reasoningLevelsJson: string | null;
  }>,
): SanitizedModelEndpoint[] {
  return rows
    .filter((ep) => ep.modelId !== "*")
    .map((ep) => ({
      modelId: ep.modelId,
      supportsVision: ep.supportsVision,
      contextWindow: ep.contextWindow ?? null,
      reasoningLevels: parseReasoningLevelsJson(ep.reasoningLevelsJson),
    }));
}

function normalizeEndpointInputs(
  endpoints: readonly ModelEndpointConfig[],
): ModelEndpointConfig[] {
  const deduped = new Map<string, ModelEndpointConfig>();
  for (const ep of endpoints) {
    const modelId = ep.modelId.trim();
    if (!modelId || modelId === "*") continue;
    deduped.set(modelId, {
      modelId,
      supportsVision: ep.supportsVision,
      contextWindow: ep.contextWindow ?? null,
      reasoningLevels:
        ep.reasoningLevels && ep.reasoningLevels.length > 0
          ? Array.from(new Set(ep.reasoningLevels))
          : null,
    });
  }
  return Array.from(deduped.values());
}

async function fetchEndpointRowsForCredentials(credentialIds: string[]) {
  if (credentialIds.length === 0) return [];
  return db
    .select({
      credentialId: modelEndpoints.credentialId,
      modelId: modelEndpoints.modelId,
      supportsVision: modelEndpoints.supportsVision,
      contextWindow: modelEndpoints.contextWindow,
      reasoningLevelsJson: modelEndpoints.reasoningLevelsJson,
    })
    .from(modelEndpoints)
    .where(inArray(modelEndpoints.credentialId, credentialIds));
}

const putPricingOverrideSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  provider: z.string().trim().max(80).nullable().optional(),
  inputCostPerMillion: z.number().nonnegative().nullable().optional(),
  outputCostPerMillion: z.number().nonnegative().nullable().optional(),
  cacheReadCostPerMillion: z.number().nonnegative().nullable().optional(),
  cacheWriteCostPerMillion: z.number().nonnegative().nullable().optional(),
  contextWindow: z.number().int().positive().nullable().optional(),
});

function sanitizePricingOverride(row: typeof modelPricingOverrides.$inferSelect) {
  return {
    id: row.id,
    modelId: row.modelId,
    provider: row.provider,
    inputCostPerMillion: row.inputCostPerMillion,
    outputCostPerMillion: row.outputCostPerMillion,
    cacheReadCostPerMillion: row.cacheReadCostPerMillion,
    cacheWriteCostPerMillion: row.cacheWriteCostPerMillion,
    contextWindow: row.contextWindow,
    updatedByUserId: row.updatedByUserId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sanitizeCredential(
  row: typeof providerCredentials.$inferSelect,
  options: {
    supportsVision?: boolean;
    endpoints?: SanitizedModelEndpoint[];
  } = {},
) {
  const endpoints = options.endpoints ?? [];
  const modelIds =
    endpoints.length > 0
      ? endpoints.map((ep) => ep.modelId)
      : row.modelIdsJson;
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    baseUrl: row.baseUrl,
    capability: row.capability,
    modelIds,
    endpoints,
    userId: row.userId,
    orgId: row.orgId,
    hasApiKey: true,
    ...(options.supportsVision !== undefined
      ? { supportsVision: options.supportsVision }
      : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

modelRoutes.get("/api/models/catalog", async (c) => {
  await requireUser(c);
  const capabilityRaw = c.req.query("capability");
  let capability: z.infer<typeof ModelCapabilitySchema> | undefined;
  if (capabilityRaw) {
    const parsed = ModelCapabilitySchema.safeParse(capabilityRaw);
    if (!parsed.success) {
      return c.json(
        { error: { code: ErrorCodes.VALIDATION_ERROR, message: "Invalid capability" } },
        400,
      );
    }
    capability = parsed.data;
  }
  return c.json({
    models: getModelCatalog(capability),
    updatedAt: getCatalogUpdatedAt(),
  });
});

modelRoutes.get("/api/models/credentials", async (c) => {
  const user = await requireUser(c);
  const {
    personal: personalRows,
    orgs: orgCredentialRows,
    shared: extraSharedRows,
    global: globalRows,
    sharedRoleMap,
    orgMemberships,
    all,
  } = await listAccessibleProviderCredentials(user.id);
  const allCredIds = all.map((row) => row.id);
  const endpointRows = await fetchEndpointRowsForCredentials(allCredIds);
  const visionByCred = new Map<string, boolean>();
  const endpointsByCred = new Map<string, typeof endpointRows>();
  for (const ep of endpointRows) {
    visionByCred.set(
      ep.credentialId,
      Boolean(visionByCred.get(ep.credentialId) || ep.supportsVision),
    );
    const list = endpointsByCred.get(ep.credentialId) ?? [];
    list.push(ep);
    endpointsByCred.set(ep.credentialId, list);
  }
  const formatCred = (row: typeof providerCredentials.$inferSelect) =>
    sanitizeCredential(row, {
      supportsVision: visionByCred.get(row.id),
      endpoints: toSanitizedEndpoints(endpointsByCred.get(row.id) ?? []),
    });
  const orgs = orgMemberships.map((org) => ({
    orgId: org.orgId,
    orgName: org.orgName,
    credentials: orgCredentialRows
      .filter((row) => row.orgId === org.orgId)
      .map(formatCred),
  }));
  const hasFreeRow = globalRows.some((row) => isSystemFreeCredentialId(row.id));
  const freeQuota = hasFreeRow
    ? await getGlobalFreeQuotaMetadata(user.id)
    : null;
  const global = globalRows.map((row) => {
    const isSystemFree = isSystemFreeCredentialId(row.id);
    return {
      ...formatCred(row),
      isGlobal: true,
      isSystemFree,
      ...(isSystemFree && freeQuota ? freeQuota : {}),
    };
  });
  return c.json({
    personal: [
      ...personalRows.map(formatCred),
      ...extraSharedRows.map((row) => ({
        ...formatCred(row),
        isShared: true,
        shareRole: sharedRoleMap.get(row.id) ?? "viewer",
      })),
    ],
    orgs,
    global,
  });
});

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const OPENROUTER_AUTH_URL = "https://openrouter.ai/auth";
const OPENROUTER_KEY_EXCHANGE_URL = "https://openrouter.ai/api/v1/auth/keys";
const OPENROUTER_PKCE_TTL_SECONDS = 600;
const OPENROUTER_RETURN_ALLOWLIST = new Set(["/setup", "/settings?tab=models"]);

const openRouterStartSchema = z.object({
  orgId: z.string().min(1).nullable().optional(),
  returnTo: z.string().optional(),
});

function sanitizeOpenRouterReturnTo(raw: string | null | undefined): string {
  if (raw && OPENROUTER_RETURN_ALLOWLIST.has(raw)) return raw;
  return "/settings?tab=models";
}

function appendQuery(path: string, params: Record<string, string>): string {
  const sep = path.includes("?") ? "&" : "?";
  const qs = new URLSearchParams(params).toString();
  return `${path}${sep}${qs}`;
}

export function buildOpenRouterPkceAuthorizeUrl(input: {
  callbackUrl: string;
  codeVerifier: string;
  state: string;
}): string {
  const codeChallenge = createHash("sha256")
    .update(input.codeVerifier)
    .digest("base64url");
  const url = new URL(OPENROUTER_AUTH_URL);
  url.searchParams.set("callback_url", input.callbackUrl);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  url.searchParams.set("state", input.state);
  return url.toString();
}

modelRoutes.post("/api/models/openrouter/start", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, openRouterStartSchema);
  if (body.orgId) {
    const isAdmin = await requireOrgAdmin(user.id, body.orgId);
    if (!isAdmin) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Organization admin required");
    }
  }
  const returnTo = sanitizeOpenRouterReturnTo(body.returnTo);
  const state = randomBytes(24).toString("base64url");
  const codeVerifier = randomBytes(48).toString("base64url");
  const redis = getRedisClient();
  await redis.set(
    `ovo:or-pkce:${state}`,
    JSON.stringify({
      userId: user.id,
      orgId: body.orgId ?? null,
      codeVerifier,
      returnTo,
    }),
    "EX",
    OPENROUTER_PKCE_TTL_SECONDS,
  );
  const callbackUrl = `${config.publicBaseUrl}/api/models/openrouter/callback`;
  const authorizeUrl = buildOpenRouterPkceAuthorizeUrl({
    callbackUrl,
    codeVerifier,
    state,
  });
  return c.json({ authorizeUrl });
});

modelRoutes.get("/api/models/openrouter/callback", async (c) => {
  const state = c.req.query("state")?.trim() ?? "";
  const code = c.req.query("code")?.trim() ?? "";
  if (!state) {
    return c.redirect(appendQuery("/settings?tab=models", { openrouter: "error" }), 302);
  }
  const redis = getRedisClient();
  const raw = await redis.getdel(`ovo:or-pkce:${state}`);
  if (!raw) {
    return c.redirect(appendQuery("/settings?tab=models", { openrouter: "error" }), 302);
  }
  let record: {
    userId: string;
    orgId: string | null;
    codeVerifier: string;
    returnTo?: string;
  };
  try {
    record = JSON.parse(raw) as typeof record;
  } catch {
    return c.redirect(appendQuery("/settings?tab=models", { openrouter: "error" }), 302);
  }
  const returnTo = sanitizeOpenRouterReturnTo(record.returnTo);
  if (!code || !record.codeVerifier || !record.userId) {
    return c.redirect(appendQuery(returnTo, { openrouter: "error" }), 302);
  }
  try {
    const user = await requireUser(c);
    if (user.id !== record.userId) {
      return c.redirect(appendQuery(returnTo, { openrouter: "error" }), 302);
    }
    if (record.orgId) {
      const isAdmin = await requireOrgAdmin(user.id, record.orgId);
      if (!isAdmin) {
        return c.redirect(appendQuery(returnTo, { openrouter: "error" }), 302);
      }
    }
    const res = await safeFetch(OPENROUTER_KEY_EXCHANGE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        code,
        code_verifier: record.codeVerifier,
        code_challenge_method: "S256",
      }),
    });
    if (!res.ok) {
      return c.redirect(appendQuery(returnTo, { openrouter: "error" }), 302);
    }
    const data = (await res.json()) as { key?: unknown };
    if (typeof data.key !== "string" || !data.key.trim()) {
      return c.redirect(appendQuery(returnTo, { openrouter: "error" }), 302);
    }
    const [created] = await db
      .insert(providerCredentials)
      .values({
        userId: record.orgId ? null : user.id,
        orgId: record.orgId ?? null,
        label: "OpenRouter",
        provider: "openai_compatible",
        baseUrl: OPENROUTER_BASE_URL,
        encryptedApiKey: encryptAtRest(data.key.trim()),
        capability: "chat",
        modelIdsJson: [],
        createdByUserId: user.id,
      })
      .returning();
    return c.redirect(
      appendQuery(returnTo, {
        openrouter: "connected",
        credentialId: created!.id,
      }),
      302,
    );
  } catch {
    return c.redirect(appendQuery(returnTo, { openrouter: "error" }), 302);
  }
});

modelRoutes.post("/api/models/credentials", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, CreateProviderCredentialSchema);
  if (body.orgId) {
    const isAdmin = await requireOrgAdmin(user.id, body.orgId);
    if (!isAdmin) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Organization admin required");
    }
  }
  if (body.baseUrl) {
    assertSafeOutboundUrl(body.baseUrl);
  }
  const isCustom = Boolean(
    findProviderPresetForCredential(body.provider, body.baseUrl)?.isCustom,
  );
  const normalizedEndpoints = body.endpoints
    ? normalizeEndpointInputs(body.endpoints)
    : undefined;
  const effectiveModelIds =
    normalizedEndpoints !== undefined
      ? normalizedEndpoints.map((ep) => ep.modelId)
      : Array.from(new Set(body.modelIds.map((id) => id.trim()).filter(Boolean)));
  const encryptedApiKey = encryptAtRest(body.apiKey);
  const [created] = await db
    .insert(providerCredentials)
    .values({
      userId: body.orgId ? null : user.id,
      orgId: body.orgId ?? null,
      label: body.label,
      provider: body.provider,
      baseUrl: body.baseUrl ?? null,
      encryptedApiKey,
      capability: body.capability,
      modelIdsJson: effectiveModelIds,
      createdByUserId: user.id,
    })
    .returning();
  if (normalizedEndpoints !== undefined) {
    for (const ep of normalizedEndpoints) {
      const catalog = isCustom ? undefined : findCatalogEntry(ep.modelId);
      const reasoningLevelsJson = serializeReasoningLevelsJson(ep.reasoningLevels);
      await db
        .insert(modelEndpoints)
        .values({
          credentialId: created!.id,
          modelId: ep.modelId,
          capability: body.capability,
          contextWindow: ep.contextWindow ?? (isCustom ? null : (catalog?.contextWindow ?? null)),
          maxOutputTokens: isCustom ? null : (catalog?.maxOutputTokens ?? null),
          supportsVision: ep.supportsVision ?? (isCustom ? false : (catalog?.supportsVision ?? false)),
          supportsTools: isCustom ? true : (catalog?.supportsTools ?? true),
          supportsReasoning: Boolean(
            (ep.reasoningLevels && ep.reasoningLevels.length > 0) ||
              (!isCustom && catalog?.supportsReasoning),
          ),
          reasoningLevelsJson,
          inputCostPerMillion: isCustom ? null : (catalog?.inputCostPerMillion ?? null),
          outputCostPerMillion: isCustom ? null : (catalog?.outputCostPerMillion ?? null),
          cacheReadCostPerMillion: isCustom ? null : (catalog?.cacheReadCostPerMillion ?? null),
          cacheWriteCostPerMillion: isCustom ? null : (catalog?.cacheWriteCostPerMillion ?? null),
        })
        .onConflictDoUpdate({
          target: [modelEndpoints.credentialId, modelEndpoints.modelId],
          set: {
            capability: body.capability,
            contextWindow: ep.contextWindow ?? (isCustom ? null : (catalog?.contextWindow ?? null)),
            supportsVision: ep.supportsVision ?? (isCustom ? false : (catalog?.supportsVision ?? false)),
            supportsReasoning: Boolean(
              (ep.reasoningLevels && ep.reasoningLevels.length > 0) ||
                (!isCustom && catalog?.supportsReasoning),
            ),
            reasoningLevelsJson,
            updatedAt: new Date(),
          },
        });
    }
  } else {
    const targets =
      effectiveModelIds.length > 0
        ? effectiveModelIds
        : body.supportsVision !== undefined
          ? ["*"]
          : [];
    for (const modelId of targets) {
      const catalog =
        isCustom || modelId === "*" ? undefined : findCatalogEntry(modelId);
      await db
        .insert(modelEndpoints)
        .values({
          credentialId: created!.id,
          modelId,
          capability: body.capability,
          contextWindow: catalog?.contextWindow ?? null,
          maxOutputTokens: catalog?.maxOutputTokens ?? null,
          supportsVision: body.supportsVision ?? catalog?.supportsVision ?? false,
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
  const savedRows = await fetchEndpointRowsForCredentials([created!.id]);
  const hasVision = savedRows.some((ep) => ep.supportsVision);
  return c.json(
    sanitizeCredential(created!, {
      supportsVision:
        savedRows.length > 0 ? hasVision : body.supportsVision,
      endpoints: toSanitizedEndpoints(savedRows),
    }),
    201,
  );
});

modelRoutes.patch("/api/models/credentials/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const [existing] = await db
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.id, id))
    .limit(1);
  if (!existing) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Credential not found");
  }
  if (isGlobalProviderCredential(existing)) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Global provider credentials are read-only and managed by server configuration.",
    );
  }
  if (existing.userId !== user.id) {
    if (!existing.orgId) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Forbidden");
    }
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.userId, user.id), eq(members.organizationId, existing.orgId)))
      .limit(1);
    if (!member || !["owner", "admin"].includes(member.role)) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Organization admin required");
    }
  }
  const body = await parseJsonBody(c, UpdateProviderCredentialSchema);
  if (body.baseUrl) {
    assertSafeOutboundUrl(body.baseUrl);
  }
  const normalizedEndpoints = body.endpoints
    ? normalizeEndpointInputs(body.endpoints)
    : undefined;
  const nextProvider = body.provider ?? existing.provider;
  const nextBaseUrl = body.baseUrl !== undefined ? body.baseUrl : existing.baseUrl;
  const isCustom = Boolean(
    findProviderPresetForCredential(nextProvider, nextBaseUrl)?.isCustom,
  );
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.label !== undefined) updates.label = body.label;
  if (body.provider !== undefined) updates.provider = body.provider;
  if (body.baseUrl !== undefined) updates.baseUrl = body.baseUrl;
  if (body.capability !== undefined) updates.capability = body.capability;
  if (normalizedEndpoints !== undefined) {
    updates.modelIdsJson = normalizedEndpoints.map((ep) => ep.modelId);
  } else if (body.modelIds !== undefined) {
    updates.modelIdsJson = Array.from(
      new Set(body.modelIds.map((m) => m.trim()).filter(Boolean)),
    );
  }
  if (body.apiKey !== undefined) updates.encryptedApiKey = encryptAtRest(body.apiKey);
  const [updated] = await db
    .update(providerCredentials)
    .set(updates)
    .where(eq(providerCredentials.id, id))
    .returning();
  if (normalizedEndpoints !== undefined) {
    const existingRows = await db
      .select({ id: modelEndpoints.id, modelId: modelEndpoints.modelId })
      .from(modelEndpoints)
      .where(eq(modelEndpoints.credentialId, id));
    const keepIds = new Set(normalizedEndpoints.map((ep) => ep.modelId));
    for (const row of existingRows) {
      if (!keepIds.has(row.modelId)) {
        await db.delete(modelEndpoints).where(eq(modelEndpoints.id, row.id));
      }
    }
    for (const ep of normalizedEndpoints) {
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
          credentialId: id,
          modelId: ep.modelId,
          capability: updated!.capability,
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
            capability: updated!.capability,
            contextWindow,
            supportsVision,
            supportsReasoning,
            reasoningLevelsJson,
            updatedAt: new Date(),
          },
        });
    }
  } else if (body.supportsVision !== undefined) {
    await db
      .update(modelEndpoints)
      .set({ supportsVision: body.supportsVision, updatedAt: new Date() })
      .where(eq(modelEndpoints.credentialId, id));
    await db
      .insert(modelEndpoints)
      .values({
        credentialId: id,
        modelId: "*",
        capability: updated!.capability,
        supportsVision: body.supportsVision,
      })
      .onConflictDoUpdate({
        target: [modelEndpoints.credentialId, modelEndpoints.modelId],
        set: { supportsVision: body.supportsVision, updatedAt: new Date() },
      });
  }
  const savedRows = await fetchEndpointRowsForCredentials([id]);
  const hasVision = savedRows.some((ep) => ep.supportsVision);
  return c.json(
    sanitizeCredential(updated!, {
      supportsVision:
        savedRows.length > 0 ? hasVision : body.supportsVision,
      endpoints: toSanitizedEndpoints(savedRows),
    }),
  );
});

modelRoutes.delete("/api/models/credentials/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const [row] = await db
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.id, id))
    .limit(1);
  if (!row) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Credential not found");
  }
  if (isGlobalProviderCredential(row)) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Global provider credentials are read-only and managed by server configuration.",
    );
  }
  if (row.userId !== user.id) {
    if (!row.orgId) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Forbidden");
    }
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(and(eq(members.userId, user.id), eq(members.organizationId, row.orgId)))
      .limit(1);
    if (!member || !["owner", "admin"].includes(member.role)) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Organization admin required");
    }
  }
  await db.delete(providerCredentials).where(eq(providerCredentials.id, id));
  return c.json({ ok: true });
});

/*
 * model_pricing_overrides is strictly scoped per user (user_id, model_id,
 * provider) so one user's custom pricing can never override or lock another
 * user's cost calculation.
 */
modelRoutes.get("/api/models/pricing-overrides", async (c) => {
  const user = await requireUser(c);
  const rows = await db
    .select()
    .from(modelPricingOverrides)
    .where(eq(modelPricingOverrides.userId, user.id))
    .orderBy(modelPricingOverrides.modelId);
  return c.json({ overrides: rows.map(sanitizePricingOverride) });
});

modelRoutes.put("/api/models/pricing-overrides", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, putPricingOverrideSchema);
  const provider = body.provider?.trim() || null;
  const [existing] = await db
    .select()
    .from(modelPricingOverrides)
    .where(
      and(
        eq(modelPricingOverrides.userId, user.id),
        eq(modelPricingOverrides.modelId, body.modelId),
        provider
          ? eq(modelPricingOverrides.provider, provider)
          : or(isNull(modelPricingOverrides.provider), eq(modelPricingOverrides.provider, "")),
      ),
    )
    .limit(1);
  const values = {
    userId: user.id,
    modelId: body.modelId,
    provider,
    inputCostPerMillion: body.inputCostPerMillion ?? null,
    outputCostPerMillion: body.outputCostPerMillion ?? null,
    cacheReadCostPerMillion: body.cacheReadCostPerMillion ?? null,
    cacheWriteCostPerMillion: body.cacheWriteCostPerMillion ?? null,
    contextWindow: body.contextWindow ?? null,
    updatedByUserId: user.id,
    updatedAt: new Date(),
  };
  const [saved] = existing
    ? await db
        .update(modelPricingOverrides)
        .set(values)
        .where(and(eq(modelPricingOverrides.id, existing.id), eq(modelPricingOverrides.userId, user.id)))
        .returning()
    : await db
        .insert(modelPricingOverrides)
        .values(values)
        .returning();
  return c.json(sanitizePricingOverride(saved!));
});

modelRoutes.delete("/api/models/pricing-overrides/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const [row] = await db
    .select()
    .from(modelPricingOverrides)
    .where(and(eq(modelPricingOverrides.id, id), eq(modelPricingOverrides.userId, user.id)))
    .limit(1);
  if (!row) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pricing override not found");
  }
  await db
    .delete(modelPricingOverrides)
    .where(and(eq(modelPricingOverrides.id, id), eq(modelPricingOverrides.userId, user.id)));
  return c.json({ ok: true });
});

modelRoutes.post("/api/models/test-connection", async (c) => {
  await requireUser(c);
  const body = await parseJsonBody(c, TestConnectionSchema);
  const result = await testModelConnection(body);
  return c.json(result);
});

export type UsageBucket = "day" | "week" | "month";

export function bucketDateKey(date: Date, bucket: UsageBucket): string {
  if (bucket === "month") return date.toISOString().slice(0, 7);
  if (bucket === "week") {
    const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
    const day = utc.getUTCDay() || 7; // Mon=1..Sun=7
    utc.setUTCDate(utc.getUTCDate() - (day - 1));
    return utc.toISOString().slice(0, 10);
  }
  return date.toISOString().slice(0, 10);
}

modelRoutes.get("/api/usage", async (c) => {
  const user = await requireUser(c);
  const days = Math.min(365, Math.max(1, parseQueryInt(c.req.query("days"), 30)));
  const bucketRaw = (c.req.query("bucket") ?? "day").trim().toLowerCase();
  const bucket: UsageBucket =
    bucketRaw === "week" || bucketRaw === "month" ? bucketRaw : "day";
  const orgIdRaw = c.req.query("orgId")?.trim() || "";
  const isPersonalOnly = orgIdRaw === "personal";
  const orgId = orgIdRaw && !isPersonalOnly ? orgIdRaw : undefined;
  if (orgId) {
    const isMember = await requireOrgMember(user.id, orgId);
    if (!isMember) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Not a member of that organization");
    }
  }
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const whereClause = orgId
    ? and(gte(usageLedger.createdAt, since), eq(usageLedger.orgId, orgId))
    : isPersonalOnly
      ? and(
          gte(usageLedger.createdAt, since),
          eq(usageLedger.userId, user.id),
          isNull(usageLedger.orgId),
        )
      : and(gte(usageLedger.createdAt, since), eq(usageLedger.userId, user.id));
  const rows = await db.select().from(usageLedger).where(whereClause);

  const orgIdsInRows = Array.from(
    new Set(rows.map((row) => row.orgId).filter((id): id is string => Boolean(id))),
  );
  const orgNameMap = new Map<string, string>();
  if (orgIdsInRows.length > 0) {
    const orgRows = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(inArray(organizations.id, orgIdsInRows));
    for (const row of orgRows) orgNameMap.set(row.id, row.name);
  }

  const userNameMap = new Map<string, { name: string | null; email: string | null }>();
  if (orgId && rows.length > 0) {
    const userIdsInRows = Array.from(new Set(rows.map((row) => row.userId)));
    const userRows = await db
      .select({ id: users.id, name: users.name, email: users.email })
      .from(users)
      .where(inArray(users.id, userIdsInRows));
    for (const row of userRows) {
      userNameMap.set(row.id, { name: row.name, email: row.email });
    }
  }

  const totals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    costUsd: 0,
    requests: rows.length,
  };
  const daily = new Map<string, { date: string; inputTokens: number; outputTokens: number; costUsd: number; requests: number }>();
  const seriesMap = new Map<string, { period: string; inputTokens: number; outputTokens: number; costUsd: number; requests: number }>();
  const byModelMap = new Map<string, { modelId: string; provider: string; inputTokens: number; outputTokens: number; costUsd: number; requests: number }>();
  const bySourceMap = new Map<
    string,
    {
      sourceKey: string;
      sourceType: "byok" | "org";
      orgId: string | null;
      orgName: string | null;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      requests: number;
    }
  >();
  const byUserMap = new Map<
    string,
    {
      userId: string;
      name: string | null;
      email: string | null;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      requests: number;
    }
  >();

  for (const row of rows) {
    totals.inputTokens += row.inputTokens;
    totals.outputTokens += row.outputTokens;
    totals.cacheReadTokens += row.cacheReadTokens;
    totals.cacheWriteTokens += row.cacheWriteTokens;
    totals.costUsd += row.costUsd;

    const day = row.createdAt.toISOString().slice(0, 10);
    const dayEntry = daily.get(day) ?? {
      date: day,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      requests: 0,
    };
    dayEntry.inputTokens += row.inputTokens;
    dayEntry.outputTokens += row.outputTokens;
    dayEntry.costUsd += row.costUsd;
    dayEntry.requests += 1;
    daily.set(day, dayEntry);

    const period = bucketDateKey(row.createdAt, bucket);
    const periodEntry = seriesMap.get(period) ?? {
      period,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      requests: 0,
    };
    periodEntry.inputTokens += row.inputTokens;
    periodEntry.outputTokens += row.outputTokens;
    periodEntry.costUsd += row.costUsd;
    periodEntry.requests += 1;
    seriesMap.set(period, periodEntry);

    const modelKey = `${row.provider}:${row.modelId}`;
    const modelEntry = byModelMap.get(modelKey) ?? {
      modelId: row.modelId,
      provider: row.provider,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      requests: 0,
    };
    modelEntry.inputTokens += row.inputTokens;
    modelEntry.outputTokens += row.outputTokens;
    modelEntry.costUsd += row.costUsd;
    modelEntry.requests += 1;
    byModelMap.set(modelKey, modelEntry);

    const sourceKey = row.orgId ? `org:${row.orgId}` : "byok";
    const sourceEntry = bySourceMap.get(sourceKey) ?? {
      sourceKey,
      sourceType: row.orgId ? ("org" as const) : ("byok" as const),
      orgId: row.orgId ?? null,
      orgName: row.orgId ? (orgNameMap.get(row.orgId) ?? row.orgId) : null,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      requests: 0,
    };
    sourceEntry.inputTokens += row.inputTokens;
    sourceEntry.outputTokens += row.outputTokens;
    sourceEntry.costUsd += row.costUsd;
    sourceEntry.requests += 1;
    bySourceMap.set(sourceKey, sourceEntry);

    if (orgId) {
      const userMeta = userNameMap.get(row.userId);
      const userEntry = byUserMap.get(row.userId) ?? {
        userId: row.userId,
        name: userMeta?.name ?? null,
        email: userMeta?.email ?? null,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        requests: 0,
      };
      userEntry.inputTokens += row.inputTokens;
      userEntry.outputTokens += row.outputTokens;
      userEntry.costUsd += row.costUsd;
      userEntry.requests += 1;
      byUserMap.set(row.userId, userEntry);
    }
  }

  return c.json({
    bucket,
    totals,
    dailyHeatmap: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    series: [...seriesMap.values()].sort((a, b) => a.period.localeCompare(b.period)),
    byModel: [...byModelMap.values()].sort((a, b) => b.costUsd - a.costUsd),
    bySource: [...bySourceMap.values()].sort((a, b) => b.costUsd - a.costUsd),
    byUser: orgId ? [...byUserMap.values()].sort((a, b) => b.costUsd - a.costUsd) : [],
  });
});
