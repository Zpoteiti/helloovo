import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { and, eq, gte, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  CreateProviderCredentialSchema,
  ErrorCodes,
  ModelCapabilitySchema,
  TestConnectionSchema,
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
import { testModelConnection } from "../models/connection-test.js";
import { ApiHttpError, parseJsonBody, parseQueryInt, requireUser } from "./helpers.js";

export const modelRoutes = new Hono();

const patchCredentialSchema = z.object({
  label: z.string().min(1).max(120).optional(),
  provider: z.enum(["openai", "anthropic", "google", "openai_compatible"]).optional(),
  baseUrl: z.string().url().nullable().optional(),
  apiKey: z.string().min(1).optional(),
  capability: ModelCapabilitySchema.optional(),
  modelIds: z.array(z.string().min(1)).optional(),
  supportsVision: z.boolean().optional(),
});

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
  supportsVision?: boolean,
) {
  return {
    id: row.id,
    label: row.label,
    provider: row.provider,
    baseUrl: row.baseUrl,
    capability: row.capability,
    modelIds: row.modelIdsJson,
    userId: row.userId,
    orgId: row.orgId,
    hasApiKey: true,
    ...(supportsVision !== undefined ? { supportsVision } : {}),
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
    sharedRoleMap,
    orgMemberships,
    all,
  } = await listAccessibleProviderCredentials(user.id);
  const allCredIds = all.map((row) => row.id);
  const endpointRows =
    allCredIds.length > 0
      ? await db
          .select({
            credentialId: modelEndpoints.credentialId,
            supportsVision: modelEndpoints.supportsVision,
          })
          .from(modelEndpoints)
          .where(inArray(modelEndpoints.credentialId, allCredIds))
      : [];
  const visionByCred = new Map<string, boolean>();
  for (const ep of endpointRows) {
    visionByCred.set(
      ep.credentialId,
      Boolean(visionByCred.get(ep.credentialId) || ep.supportsVision),
    );
  }
  const orgs = orgMemberships.map((org) => ({
    orgId: org.orgId,
    orgName: org.orgName,
    credentials: orgCredentialRows
      .filter((row) => row.orgId === org.orgId)
      .map((row) => sanitizeCredential(row, visionByCred.get(row.id))),
  }));
  return c.json({
    personal: [
      ...personalRows.map((row) =>
        sanitizeCredential(row, visionByCred.get(row.id)),
      ),
      ...extraSharedRows.map((row) => ({
        ...sanitizeCredential(row, visionByCred.get(row.id)),
        isShared: true,
        shareRole: sharedRoleMap.get(row.id) ?? "viewer",
      })),
    ],
    orgs,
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
      modelIdsJson: body.modelIds,
      createdByUserId: user.id,
    })
    .returning();
  const targets = body.modelIds.length > 0 ? body.modelIds : body.supportsVision !== undefined ? ["*"] : [];
  for (const modelId of targets) {
    const catalog = modelId === "*" ? undefined : findCatalogEntry(modelId);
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
        inputCostPerMillion: catalog?.inputCostPerMillion ?? null,
        outputCostPerMillion: catalog?.outputCostPerMillion ?? null,
        cacheReadCostPerMillion: catalog?.cacheReadCostPerMillion ?? null,
        cacheWriteCostPerMillion: catalog?.cacheWriteCostPerMillion ?? null,
      })
      .onConflictDoNothing();
  }
  return c.json(sanitizeCredential(created!, body.supportsVision), 201);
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
  const body = await parseJsonBody(c, patchCredentialSchema);
  if (body.baseUrl) {
    assertSafeOutboundUrl(body.baseUrl);
  }
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.label !== undefined) updates.label = body.label;
  if (body.provider !== undefined) updates.provider = body.provider;
  if (body.baseUrl !== undefined) updates.baseUrl = body.baseUrl;
  if (body.capability !== undefined) updates.capability = body.capability;
  if (body.modelIds !== undefined) updates.modelIdsJson = body.modelIds;
  if (body.apiKey !== undefined) updates.encryptedApiKey = encryptAtRest(body.apiKey);
  const [updated] = await db
    .update(providerCredentials)
    .set(updates)
    .where(eq(providerCredentials.id, id))
    .returning();
  if (body.supportsVision !== undefined) {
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
  return c.json(sanitizeCredential(updated!, body.supportsVision));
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
