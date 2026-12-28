import { and, eq, ne } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { modelEndpoints, providerCredentials } from "../db/schema.js";
import { getRedisClient } from "../infra/redis.js";
import { encryptAtRest } from "../lib/crypto.js";
import { serializeReasoningLevelsJson } from "./connection-test.js";

export const SYSTEM_FREE_CREDENTIAL_ID = "system:ovo-free";

export function isSystemFreeCredentialId(
  id: string | null | undefined,
): boolean {
  return id === SYSTEM_FREE_CREDENTIAL_ID;
}

export function isGlobalProviderCredential(cred: {
  userId: string | null;
  orgId: string | null;
}): boolean {
  return cred.userId === null && cred.orgId === null;
}

export function isSystemFreeModelEnabled(): boolean {
  return Boolean(config.freeModel);
}

/**
 * Sync `OVO_FREE_MODEL_*` env config into a real global `provider_credentials`
 * row (`userId = null`, `orgId = null`) and its `model_endpoints` row on boot.
 * Removes the row when disabled so FK cascades clean up endpoints while
 * preserving usage/run history (`ON DELETE SET NULL`).
 */
export async function syncGlobalFreeProviderFromEnv(): Promise<
  "synced" | "removed" | "absent"
> {
  const cfg = config.freeModel;
  if (!cfg) {
    const deleted = await db
      .delete(providerCredentials)
      .where(eq(providerCredentials.id, SYSTEM_FREE_CREDENTIAL_ID))
      .returning({ id: providerCredentials.id });
    return deleted.length > 0 ? "removed" : "absent";
  }

  const now = new Date();
  const encryptedApiKey = encryptAtRest(cfg.apiKey);
  await db
    .insert(providerCredentials)
    .values({
      id: SYSTEM_FREE_CREDENTIAL_ID,
      userId: null,
      orgId: null,
      createdByUserId: null,
      label: cfg.label,
      provider: cfg.provider,
      baseUrl: cfg.baseUrl,
      capability: "chat",
      encryptedApiKey,
      modelIdsJson: [cfg.modelId],
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: providerCredentials.id,
      set: {
        userId: null,
        orgId: null,
        createdByUserId: null,
        label: cfg.label,
        provider: cfg.provider,
        baseUrl: cfg.baseUrl,
        capability: "chat",
        encryptedApiKey,
        modelIdsJson: [cfg.modelId],
        updatedAt: now,
      },
    });

  const reasoningLevelsJson = serializeReasoningLevelsJson(cfg.reasoningLevels);
  const supportsReasoning = Boolean(
    cfg.reasoningLevels && cfg.reasoningLevels.length > 0,
  );
  await db
    .delete(modelEndpoints)
    .where(
      and(
        eq(modelEndpoints.credentialId, SYSTEM_FREE_CREDENTIAL_ID),
        ne(modelEndpoints.modelId, cfg.modelId),
      ),
    );
  await db
    .insert(modelEndpoints)
    .values({
      credentialId: SYSTEM_FREE_CREDENTIAL_ID,
      modelId: cfg.modelId,
      capability: "chat",
      contextWindow: cfg.contextWindow,
      maxOutputTokens: null,
      supportsVision: cfg.supportsVision,
      supportsTools: true,
      supportsReasoning,
      reasoningLevelsJson,
      inputCostPerMillion: 0,
      outputCostPerMillion: 0,
      cacheReadCostPerMillion: 0,
      cacheWriteCostPerMillion: 0,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [modelEndpoints.credentialId, modelEndpoints.modelId],
      set: {
        capability: "chat",
        contextWindow: cfg.contextWindow,
        supportsVision: cfg.supportsVision,
        supportsTools: true,
        supportsReasoning,
        reasoningLevelsJson,
        inputCostPerMillion: 0,
        outputCostPerMillion: 0,
        cacheReadCostPerMillion: 0,
        cacheWriteCostPerMillion: 0,
        updatedAt: now,
      },
    });
  return "synced";
}

export function utcDayQuotaWindow(now = new Date()): {
  day: string;
  secondsUntilReset: number;
} {
  const day = now.toISOString().slice(0, 10);
  const nextMidnightMs = Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate() + 1,
    0,
    0,
    0,
  );
  const secondsUntilReset = Math.max(
    60,
    Math.ceil((nextMidnightMs - now.getTime()) / 1000) + 60,
  );
  return { day, secondsUntilReset };
}

function dailyTokensKey(userId: string, day: string): string {
  return `ovo:free:tokens:${userId}:${day}`;
}

function concurrencyKey(userId: string): string {
  return `ovo:free:conc:${userId}`;
}

export async function getSystemFreeDailyTokensUsed(
  userId: string,
  now = new Date(),
): Promise<number> {
  try {
    const client = getRedisClient();
    const { day } = utcDayQuotaWindow(now);
    const raw = await client.get(dailyTokensKey(userId, day));
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch {
    return 0;
  }
}

export async function recordSystemFreeTokenUsage(
  userId: string,
  tokens: number,
  now = new Date(),
): Promise<void> {
  const delta = Math.max(0, Math.floor(tokens));
  if (delta === 0) return;
  try {
    const client = getRedisClient();
    const { day, secondsUntilReset } = utcDayQuotaWindow(now);
    const key = dailyTokensKey(userId, day);
    const next = await client.incrby(key, delta);
    if (next === delta) {
      await client.expire(key, secondsUntilReset);
    }
  } catch {
    // Non-fatal; quota tracking fails open on transient Redis errors.
  }
}

const DECR_CLEANUP_LUA = `
local v = redis.call("decr", KEYS[1])
if v <= 0 then
  redis.call("del", KEYS[1])
  return 0
end
return v
`;

export async function acquireSystemFreeRunSlot(
  userId: string,
  now = new Date(),
): Promise<() => Promise<void>> {
  const cfg = config.freeModel;
  if (!cfg) {
    throw Object.assign(
      new Error(
        "The free trial model is currently offline. Add your own API key in Settings → Models to continue.",
      ),
      { code: "free_model_unavailable", status: 503 },
    );
  }
  if (cfg.dailyTokens > 0) {
    const used = await getSystemFreeDailyTokensUsed(userId, now);
    if (used >= cfg.dailyTokens) {
      const limitLabel =
        cfg.dailyTokens >= 1_000_000
          ? `${(cfg.dailyTokens / 1_000_000).toFixed(cfg.dailyTokens % 1_000_000 === 0 ? 0 : 1)}M`
          : `${cfg.dailyTokens.toLocaleString("en-US")}`;
      throw Object.assign(
        new Error(
          `Daily free model quota reached (${limitLabel} tokens/day, resets at 00:00 UTC). Add your own API key in Settings → Models to keep chatting immediately.`,
        ),
        { code: "free_model_quota_exceeded", status: 429 },
      );
    }
  }
  const client = getRedisClient();
  const key = concurrencyKey(userId);
  let active = 0;
  try {
    active = await client.incr(key);
    await client.expire(key, 600);
    if (active > cfg.maxConcurrency) {
      await client.eval(DECR_CLEANUP_LUA, 1, key);
      throw Object.assign(
        new Error(
          "The free trial model is already running a request for your account. Please wait for it to finish.",
        ),
        { code: "free_model_busy", status: 429 },
      );
    }
  } catch (err) {
    if ((err as { code?: string })?.code === "free_model_busy") throw err;
    // Fail open on transient Redis errors.
    return async () => {};
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await client.eval(DECR_CLEANUP_LUA, 1, key).catch(() => undefined);
  };
}

export async function getGlobalFreeQuotaMetadata(
  userId: string,
  now = new Date(),
): Promise<{ dailyTokenLimit: number; dailyTokensUsed: number } | null> {
  const cfg = config.freeModel;
  if (!cfg) return null;
  const dailyTokensUsed = await getSystemFreeDailyTokensUsed(userId, now);
  return {
    dailyTokenLimit: cfg.dailyTokens,
    dailyTokensUsed,
  };
}
