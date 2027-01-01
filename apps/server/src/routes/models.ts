import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { and, count, eq, gte, inArray, isNull, or, sql, sum } from "drizzle-orm";
import { z } from "zod";
import {
  CreateProviderCredentialSchema,
  ErrorCodes,
  ModelCapabilitySchema,
  TestConnectionSchema,
  UpdateProviderCredentialSchema,
  isCustomModelEndpoint,
  type ConcreteReasoningTier,
  type ModelEndpointConfig,
  type UsageBucket,
  type UsageMetrics,
  usageSeries,
} from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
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
import { getModelCatalog, getCatalogUpdatedAt } from "../models/catalog.js";
import {
  getGlobalFreeModelQuotas,
  isSystemFreeCredentialId,
} from "../models/system-free.js";
import {
  createProviderCredential,
  deleteProviderCredential,
  findManageableProviderCredential,
  upsertNormalizedEndpoints,
} from "../models/credentials-service.js";
import {
  parseReasoningLevelsJson,
  testModelConnection,
} from "../models/connection-test.js";
import { ApiHttpError, parseJsonBody, parseQueryInt, requireUser, throwServiceError } from "./helpers.js";

export const modelRoutes = new Hono();

interface SanitizedModelEndpoint {
  modelId: string;
  supportsVision: boolean;
  contextWindow: number | null;
  reasoningLevels: ConcreteReasoningTier[] | null;
  inputCostPerMillion?: number | null;
  outputCostPerMillion?: number | null;
  cacheReadCostPerMillion?: number | null;
  cacheWriteCostPerMillion?: number | null;
  customPricingUpdatedAt?: Date | null;
  dailyTokenLimit?: number;
  dailyTokensUsed?: number;
}

function toFiniteCost(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function toSanitizedEndpoints(
  rows: Array<{
    modelId: string;
    supportsVision: boolean;
    contextWindow: number | null;
    reasoningLevelsJson: string | null;
    inputCostPerMillion?: number | null;
    outputCostPerMillion?: number | null;
    cacheReadCostPerMillion?: number | null;
    cacheWriteCostPerMillion?: number | null;
    customPricingUpdatedAt?: Date | null;
  }>,
  isCustom = false,
): SanitizedModelEndpoint[] {
  return rows
    .filter((ep) => ep.modelId !== "*")
    .map((ep) => ({
      modelId: ep.modelId,
      supportsVision: ep.supportsVision,
      contextWindow: ep.contextWindow ?? null,
      reasoningLevels: parseReasoningLevelsJson(ep.reasoningLevelsJson),
      ...(isCustom
        ? {
            inputCostPerMillion: toFiniteCost(ep.inputCostPerMillion),
            outputCostPerMillion: toFiniteCost(ep.outputCostPerMillion),
            cacheReadCostPerMillion: toFiniteCost(ep.cacheReadCostPerMillion),
            cacheWriteCostPerMillion: toFiniteCost(ep.cacheWriteCostPerMillion),
            customPricingUpdatedAt: ep.customPricingUpdatedAt ?? null,
          }
        : {}),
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
      ...(ep.inputCostPerMillion !== undefined ? { inputCostPerMillion: ep.inputCostPerMillion } : {}),
      ...(ep.outputCostPerMillion !== undefined ? { outputCostPerMillion: ep.outputCostPerMillion } : {}),
      ...(ep.cacheReadCostPerMillion !== undefined ? { cacheReadCostPerMillion: ep.cacheReadCostPerMillion } : {}),
      ...(ep.cacheWriteCostPerMillion !== undefined ? { cacheWriteCostPerMillion: ep.cacheWriteCostPerMillion } : {}),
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
      inputCostPerMillion: modelEndpoints.inputCostPerMillion,
      outputCostPerMillion: modelEndpoints.outputCostPerMillion,
      cacheReadCostPerMillion: modelEndpoints.cacheReadCostPerMillion,
      cacheWriteCostPerMillion: modelEndpoints.cacheWriteCostPerMillion,
      customPricingUpdatedAt: modelEndpoints.customPricingUpdatedAt,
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
  const formatCred = (row: typeof providerCredentials.$inferSelect) => {
    const isCustom = isCustomModelEndpoint(row.provider, row.baseUrl);
    return sanitizeCredential(row, {
      supportsVision: visionByCred.get(row.id),
      endpoints: toSanitizedEndpoints(endpointsByCred.get(row.id) ?? [], isCustom),
    });
  };
  const orgs = orgMemberships.map((org) => ({
    orgId: org.orgId,
    orgName: org.orgName,
    credentials: orgCredentialRows
      .filter((row) => row.orgId === org.orgId)
      .map(formatCred),
  }));
  const global = await Promise.all(
    globalRows.map(async (row) => {
      const isSystemFree = isSystemFreeCredentialId(row.id);
      const baseEndpoints = toSanitizedEndpoints(endpointsByCred.get(row.id) ?? [], false);
      const endpoints = isSystemFree
        ? await (async () => {
            const quotas = await getGlobalFreeModelQuotas(user.id, row.id);
            return baseEndpoints.map((ep) => {
              const quota = quotas.get(ep.modelId);
              return quota ? { ...ep, ...quota } : ep;
            });
          })()
        : baseEndpoints;
      return {
        ...sanitizeCredential(row, {
          supportsVision: visionByCred.get(row.id),
          endpoints,
        }),
        isGlobal: true,
        isSystemFree,
      };
    }),
  );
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
  const orgId = body.orgId?.trim() || null;
  if (orgId) {
    const isAdmin = await requireOrgAdmin(user.id, orgId);
    if (!isAdmin) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Organization admin required");
    }
  }
  if (body.baseUrl) {
    assertSafeOutboundUrl(body.baseUrl);
  }
  const isCustom = isCustomModelEndpoint(body.provider, body.baseUrl);
  const normalizedEndpoints = body.endpoints
    ? normalizeEndpointInputs(body.endpoints)
    : undefined;
  const effectiveModelIds =
    normalizedEndpoints !== undefined
      ? normalizedEndpoints.map((ep) => ep.modelId)
      : Array.from(new Set(body.modelIds.map((id) => id.trim()).filter(Boolean)));
  const created = await createProviderCredential({
    userId: user.id,
    orgId,
    label: body.label,
    provider: body.provider,
    baseUrl: body.baseUrl ?? null,
    apiKey: body.apiKey,
    capability: body.capability,
    modelIds: effectiveModelIds,
    normalizedEndpoints,
    isCustom,
    supportsVision: body.supportsVision,
    createdByUserId: user.id,
    endpointMode: "all",
  });
  const savedRows = await fetchEndpointRowsForCredentials([created.id]);
  const hasVision = savedRows.some((ep) => ep.supportsVision);
  return c.json(
    sanitizeCredential(created, {
      supportsVision:
        savedRows.length > 0 ? hasVision : body.supportsVision,
      endpoints: toSanitizedEndpoints(savedRows, isCustom),
    }),
    201,
  );
});

modelRoutes.patch("/api/models/credentials/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const found = await findManageableProviderCredential(user.id, id);
  if (!found.ok) throwServiceError(found);
  const existing = found.credential;
  const body = await parseJsonBody(c, UpdateProviderCredentialSchema);
  if (body.baseUrl) {
    assertSafeOutboundUrl(body.baseUrl);
  }
  const normalizedEndpoints = body.endpoints
    ? normalizeEndpointInputs(body.endpoints)
    : undefined;
  const nextProvider = body.provider ?? existing.provider;
  const nextBaseUrl = body.baseUrl !== undefined ? body.baseUrl : existing.baseUrl;
  const wasCustom = isCustomModelEndpoint(existing.provider, existing.baseUrl);
  const isCustom = isCustomModelEndpoint(nextProvider, nextBaseUrl);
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
  if (!wasCustom && isCustom) {
    const now = new Date();
    await db
      .update(modelEndpoints)
      .set({
        inputCostPerMillion: null,
        outputCostPerMillion: null,
        cacheReadCostPerMillion: null,
        cacheWriteCostPerMillion: null,
        customPricingUpdatedAt: now,
        updatedAt: now,
      })
      .where(eq(modelEndpoints.credentialId, id));
  }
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
    await upsertNormalizedEndpoints(id, updated!.capability, isCustom, normalizedEndpoints);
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
      endpoints: toSanitizedEndpoints(savedRows, isCustom),
    }),
  );
});

modelRoutes.delete("/api/models/credentials/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const res = await deleteProviderCredential(user.id, id);
  if (!res.ok) throwServiceError(res);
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
  // Aggregate once at the finest granularity needed by all five breakdowns.
  const day = sql<string>`to_char(${usageLedger.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
  const rows = await db
    .select({
      date: day,
      userId: usageLedger.userId,
      orgId: usageLedger.orgId,
      provider: usageLedger.provider,
      modelId: usageLedger.modelId,
      inputTokens: sum(usageLedger.inputTokens).mapWith(Number),
      outputTokens: sum(usageLedger.outputTokens).mapWith(Number),
      cacheReadTokens: sum(usageLedger.cacheReadTokens).mapWith(Number),
      cacheWriteTokens: sum(usageLedger.cacheWriteTokens).mapWith(Number),
      costUsd: sum(usageLedger.costUsd).mapWith(Number),
      requests: count(),
    })
    .from(usageLedger)
    .where(whereClause)
    .groupBy(day, usageLedger.userId, usageLedger.orgId, usageLedger.provider, usageLedger.modelId);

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

  type Row = typeof rows[number];
  function breakdown<T extends object>(keyOf: (row: Row) => string, label: (row: Row) => T) {
    const groups = new Map<string, T & UsageMetrics>();
    for (const row of rows) {
      const key = keyOf(row);
      const current = groups.get(key);
      if (current) {
        current.inputTokens += row.inputTokens;
        current.outputTokens += row.outputTokens;
        current.costUsd += row.costUsd;
        current.requests += row.requests;
      } else {
        const { inputTokens, outputTokens, costUsd, requests } = row;
        groups.set(key, { ...label(row), inputTokens, outputTokens, costUsd, requests });
      }
    }
    return [...groups.values()];
  }

  const totals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0, requests: 0 };
  for (const row of rows) {
    totals.inputTokens += row.inputTokens;
    totals.outputTokens += row.outputTokens;
    totals.cacheReadTokens += row.cacheReadTokens;
    totals.cacheWriteTokens += row.cacheWriteTokens;
    totals.costUsd += row.costUsd;
    totals.requests += row.requests;
  }

  const dailyHeatmap = breakdown((r) => r.date, ({ date }) => ({ date }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const byCost = (a: UsageMetrics, b: UsageMetrics) => b.costUsd - a.costUsd;
  return c.json({
    bucket,
    totals,
    dailyHeatmap,
    series: usageSeries(dailyHeatmap, bucket),
    byModel: breakdown(
      (r) => JSON.stringify([r.provider, r.modelId]),
      ({ provider, modelId }) => ({ provider, modelId }),
    ).sort(byCost),
    bySource: breakdown((r) => r.orgId ?? "", ({ orgId }) => ({
      sourceKey: orgId ? `org:${orgId}` : "byok",
      sourceType: orgId ? "org" : "byok",
      orgId,
      orgName: orgId ? orgNameMap.get(orgId) ?? orgId : null,
    })).sort(byCost),
    byUser: orgId ? breakdown((r) => r.userId, ({ userId }) => ({
      userId,
      name: userNameMap.get(userId)?.name ?? null,
      email: userNameMap.get(userId)?.email ?? null,
    })).sort(byCost) : [],
  });
});
