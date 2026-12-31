import { and, eq, isNull, like, notInArray, or } from "drizzle-orm";
import { config, type FreeModelConfig, type FreeProviderConfig } from "../config.js";
import { db } from "../db/index.js";
import { modelEndpoints, providerCredentials } from "../db/schema.js";
import { getRedisClient } from "../infra/redis.js";
import { encryptAtRest } from "../lib/crypto.js";
import { serializeReasoningLevelsJson } from "./connection-test.js";

export const LEGACY_SYSTEM_FREE_CREDENTIAL_ID = "system:ovo-free";
export const SYSTEM_FREE_CREDENTIAL_PREFIX = "system:ovo-free:";

export function systemFreeCredentialId(providerId: string): string {
  return `${SYSTEM_FREE_CREDENTIAL_PREFIX}${providerId}`;
}

export function isSystemFreeCredentialId(
  id: string | null | undefined,
): boolean {
  return Boolean(
    id &&
      (id === LEGACY_SYSTEM_FREE_CREDENTIAL_ID ||
        id.startsWith(SYSTEM_FREE_CREDENTIAL_PREFIX)),
  );
}

export function isGlobalProviderCredential(cred: {
  userId: string | null;
  orgId: string | null;
}): boolean {
  return cred.userId === null && cred.orgId === null;
}

function getConfiguredFreeProviders(): FreeProviderConfig[] {
  return config.freeModels ?? [];
}

export function isSystemFreeModelEnabled(credentialId?: string | null): boolean {
  const providers = getConfiguredFreeProviders();
  if (providers.length === 0) return false;
  if (!credentialId) return true;
  return providers.some((p) => systemFreeCredentialId(p.id) === credentialId);
}

function findFreeModelConfig(
  credentialId: string,
  modelId: string,
): { provider: FreeProviderConfig; model: FreeModelConfig } | null {
  for (const provider of getConfiguredFreeProviders()) {
    if (systemFreeCredentialId(provider.id) !== credentialId) continue;
    const model = provider.models.find((m) => m.id === modelId);
    if (model) return { provider, model };
  }
  return null;
}

/**
 * Sync `OVO_FREE_MODELS` env config into global `provider_credentials` rows
 * (`system:ovo-free:<id>`, `userId = null`, `orgId = null`) and their
 * `model_endpoints` rows on boot. Removes stale free rows (including legacy
 * `system:ovo-free`) while preserving usage/run history (`ON DELETE SET NULL`).
 */
export async function syncGlobalFreeProviderFromEnv(): Promise<{
  synced: number;
  removed: number;
}> {
  const providers = getConfiguredFreeProviders();
  const activeIds = providers.map((p) => systemFreeCredentialId(p.id));
  const staleFilter = and(
    isNull(providerCredentials.userId),
    isNull(providerCredentials.orgId),
    or(
      eq(providerCredentials.id, LEGACY_SYSTEM_FREE_CREDENTIAL_ID),
      like(providerCredentials.id, `${SYSTEM_FREE_CREDENTIAL_PREFIX}%`),
    ),
    ...(activeIds.length > 0 ? [notInArray(providerCredentials.id, activeIds)] : []),
  );
  const removedRows = await db
    .delete(providerCredentials)
    .where(staleFilter)
    .returning({ id: providerCredentials.id });

  const now = new Date();
  for (const provider of providers) {
    const credentialId = systemFreeCredentialId(provider.id);
    const encryptedApiKey = encryptAtRest(provider.apiKey);
    const modelIds = provider.models.map((m) => m.id);
    await db
      .insert(providerCredentials)
      .values({
        id: credentialId,
        userId: null,
        orgId: null,
        createdByUserId: null,
        label: provider.label,
        provider: provider.provider,
        baseUrl: provider.baseUrl,
        capability: "chat",
        encryptedApiKey,
        modelIdsJson: modelIds,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: providerCredentials.id,
        set: {
          userId: null,
          orgId: null,
          createdByUserId: null,
          label: provider.label,
          provider: provider.provider,
          baseUrl: provider.baseUrl,
          capability: "chat",
          encryptedApiKey,
          modelIdsJson: modelIds,
          updatedAt: now,
        },
      });

    await db
      .delete(modelEndpoints)
      .where(
        and(
          eq(modelEndpoints.credentialId, credentialId),
          notInArray(modelEndpoints.modelId, modelIds),
        ),
      );
    for (const model of provider.models) {
      const reasoningLevelsJson = serializeReasoningLevelsJson(model.reasoningLevels);
      const supportsReasoning = Boolean(
        model.reasoningLevels && model.reasoningLevels.length > 0,
      );
      await db
        .insert(modelEndpoints)
        .values({
          credentialId,
          modelId: model.id,
          capability: "chat",
          contextWindow: model.contextWindow,
          maxOutputTokens: null,
          supportsVision: model.supportsVision,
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
            contextWindow: model.contextWindow,
            supportsVision: model.supportsVision,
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
    }
  }
  return { synced: providers.length, removed: removedRows.length };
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

function dailyTokensKey(
  userId: string,
  credentialId: string,
  modelId: string,
  day: string,
): string {
  return `ovo:free:tokens:${userId}:${encodeURIComponent(credentialId)}:${encodeURIComponent(modelId)}:${day}`;
}

export const SYSTEM_FREE_SLOT_TTL_MS = 90_000;
const SYSTEM_FREE_SLOT_KEY_TTL_SECONDS =
  Math.ceil(SYSTEM_FREE_SLOT_TTL_MS / 1000) + 30;

function slotsKey(userId: string, credentialId: string, modelId: string): string {
  return `ovo:free:slots:${userId}:${encodeURIComponent(credentialId)}:${encodeURIComponent(modelId)}`;
}

function runSlotPointerKey(runId: string): string {
  return `ovo:free:run-slot:${runId}`;
}

export async function getSystemFreeDailyTokensUsed(
  userId: string,
  credentialId: string,
  modelId: string,
  now = new Date(),
): Promise<number> {
  try {
    const client = getRedisClient();
    const { day } = utcDayQuotaWindow(now);
    const raw = await client.get(dailyTokensKey(userId, credentialId, modelId, day));
    const parsed = raw ? Number.parseInt(raw, 10) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  } catch (err) {
    console.warn(`[system-free] quota read failed cred=${credentialId} model=${modelId}`, err);
    return 0;
  }
}

export async function recordSystemFreeTokenUsage(
  userId: string,
  credentialId: string,
  modelId: string,
  tokens: number,
  now = new Date(),
): Promise<void> {
  const delta = Math.max(0, Math.floor(tokens));
  if (delta === 0) return;
  try {
    const client = getRedisClient();
    const { day, secondsUntilReset } = utcDayQuotaWindow(now);
    const key = dailyTokensKey(userId, credentialId, modelId, day);
    const next = await client.incrby(key, delta);
    if (next === delta) {
      await client.expire(key, secondsUntilReset);
    }
  } catch (err) {
    console.warn(`[system-free] quota record failed cred=${credentialId} model=${modelId}`, err);
  }
}

const ACQUIRE_SLOT_LUA = `
local key = KEYS[1]
local slotId = ARGV[1]
local nowMs = tonumber(ARGV[2])
local ttlMs = tonumber(ARGV[3])
local maxConc = tonumber(ARGV[4])
local keyTtlSec = tonumber(ARGV[5])
local entries = redis.call("HGETALL", key)
local alive = 0
local exists = false
for i = 1, #entries, 2 do
  local field = entries[i]
  local exp = tonumber(entries[i + 1]) or 0
  if exp <= nowMs then
    redis.call("HDEL", key, field)
  else
    alive = alive + 1
    if field == slotId then
      exists = true
    end
  end
end
if exists then
  redis.call("HSET", key, slotId, tostring(nowMs + ttlMs))
  redis.call("EXPIRE", key, keyTtlSec)
  return 1
end
if alive >= maxConc then
  return 0
end
redis.call("HSET", key, slotId, tostring(nowMs + ttlMs))
redis.call("EXPIRE", key, keyTtlSec)
return 1
`;

const RENEW_SLOT_LUA = `
local key = KEYS[1]
local slotId = ARGV[1]
local nowMs = tonumber(ARGV[2])
local ttlMs = tonumber(ARGV[3])
local keyTtlSec = tonumber(ARGV[4])
if redis.call("HEXISTS", key, slotId) == 1 then
  redis.call("HSET", key, slotId, tostring(nowMs + ttlMs))
  redis.call("EXPIRE", key, keyTtlSec)
  return 1
end
return 0
`;

const RELEASE_SLOT_LUA = `
local key = KEYS[1]
local slotId = ARGV[1]
redis.call("HDEL", key, slotId)
if redis.call("HLEN", key) == 0 then
  redis.call("DEL", key)
  return 0
end
return redis.call("HLEN", key)
`;

export async function renewSystemFreeRunSlot(
  userId: string,
  credentialId: string,
  modelId: string,
  runId: string,
  now = new Date(),
): Promise<boolean> {
  if (!runId) return false;
  try {
    const client = getRedisClient();
    const res = await client.eval(
      RENEW_SLOT_LUA,
      1,
      slotsKey(userId, credentialId, modelId),
      runId,
      now.getTime(),
      SYSTEM_FREE_SLOT_TTL_MS,
      SYSTEM_FREE_SLOT_KEY_TTL_SECONDS,
    );
    if (Number(res) === 1) {
      await client.expire(runSlotPointerKey(runId), SYSTEM_FREE_SLOT_KEY_TTL_SECONDS);
      return true;
    }
    return false;
  } catch (err) {
    console.warn(`[system-free] slot renew failed run=${runId}`, err);
    return false;
  }
}

export async function releaseSystemFreeRunSlotByRunId(
  _userId: string,
  runId: string,
): Promise<void> {
  if (!runId) return;
  try {
    const client = getRedisClient();
    const targetKey = await client.getdel(runSlotPointerKey(runId));
    if (!targetKey) return;
    await client.eval(RELEASE_SLOT_LUA, 1, targetKey, runId);
  } catch (err) {
    console.warn(`[system-free] slot release failed run=${runId}`, err);
  }
}

export async function acquireSystemFreeRunSlot(
  userId: string,
  credentialId: string,
  modelId: string,
  now = new Date(),
  options: { runId?: string } = {},
): Promise<() => Promise<void>> {
  const matched = findFreeModelConfig(credentialId, modelId);
  if (!matched) {
    throw Object.assign(
      new Error(
        "The free trial model is currently offline. Add your own API key in Settings → Models to continue.",
      ),
      { code: "free_model_unavailable", status: 503 },
    );
  }
  const { model } = matched;
  if (model.dailyTokens > 0) {
    const used = await getSystemFreeDailyTokensUsed(userId, credentialId, modelId, now);
    if (used >= model.dailyTokens) {
      const limitLabel =
        model.dailyTokens >= 1_000_000
          ? `${(model.dailyTokens / 1_000_000).toFixed(model.dailyTokens % 1_000_000 === 0 ? 0 : 1)}M`
          : `${model.dailyTokens.toLocaleString("en-US")}`;
      throw Object.assign(
        new Error(
          `Daily free model quota reached (${limitLabel} tokens/day, resets at 00:00 UTC). Add your own API key in Settings → Models to keep chatting immediately.`,
        ),
        { code: "free_model_quota_exceeded", status: 429 },
      );
    }
  }
  if (model.maxConcurrency <= 0) {
    return async () => {};
  }
  const slotId = options.runId?.trim() || crypto.randomUUID();
  const key = slotsKey(userId, credentialId, modelId);
  const pointerKey = runSlotPointerKey(slotId);
  try {
    const client = getRedisClient();
    const acquired = await client.eval(
      ACQUIRE_SLOT_LUA,
      1,
      key,
      slotId,
      now.getTime(),
      SYSTEM_FREE_SLOT_TTL_MS,
      model.maxConcurrency,
      SYSTEM_FREE_SLOT_KEY_TTL_SECONDS,
    );
    if (Number(acquired) !== 1) {
      throw Object.assign(
        new Error(
          "The free trial model is already running a request for your account. Please wait for it to finish.",
        ),
        { code: "free_model_busy", status: 429 },
      );
    }
    await client.set(pointerKey, key, "EX", SYSTEM_FREE_SLOT_KEY_TTL_SECONDS);
  } catch (err) {
    if ((err as { code?: string })?.code === "free_model_busy") throw err;
    console.warn(`[system-free] slot acquire failed open run=${slotId}`, err);
    return async () => {};
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      const client = getRedisClient();
      await client.del(pointerKey);
      await client.eval(RELEASE_SLOT_LUA, 1, key, slotId);
    } catch (err) {
      console.warn(`[system-free] slot release failed run=${slotId}`, err);
    }
  };
}

export async function getGlobalFreeModelQuotas(
  userId: string,
  credentialId: string,
  now = new Date(),
): Promise<Map<string, { dailyTokenLimit: number; dailyTokensUsed: number }>> {
  const result = new Map<string, { dailyTokenLimit: number; dailyTokensUsed: number }>();
  const provider = getConfiguredFreeProviders().find(
    (p) => systemFreeCredentialId(p.id) === credentialId,
  );
  if (!provider) return result;
  const entries = await Promise.all(
    provider.models.map(async (model) => ({
      modelId: model.id,
      dailyTokenLimit: model.dailyTokens,
      dailyTokensUsed: await getSystemFreeDailyTokensUsed(
        userId,
        credentialId,
        model.id,
        now,
      ),
    })),
  );
  for (const entry of entries) {
    result.set(entry.modelId, {
      dailyTokenLimit: entry.dailyTokenLimit,
      dailyTokensUsed: entry.dailyTokensUsed,
    });
  }
  return result;
}
