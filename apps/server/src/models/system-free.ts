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

export const SYSTEM_FREE_SLOT_TTL_MS = 90_000;
const SYSTEM_FREE_SLOT_KEY_TTL_SECONDS =
  Math.ceil(SYSTEM_FREE_SLOT_TTL_MS / 1000) + 30;

function slotsKey(userId: string): string {
  return `ovo:free:slots:${userId}`;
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
  runId: string,
  now = new Date(),
): Promise<boolean> {
  if (!runId) return false;
  try {
    const res = await getRedisClient().eval(
      RENEW_SLOT_LUA,
      1,
      slotsKey(userId),
      runId,
      now.getTime(),
      SYSTEM_FREE_SLOT_TTL_MS,
      SYSTEM_FREE_SLOT_KEY_TTL_SECONDS,
    );
    return Number(res) === 1;
  } catch {
    return false;
  }
}

export async function releaseSystemFreeRunSlotByRunId(
  userId: string,
  runId: string,
): Promise<void> {
  if (!runId) return;
  try {
    await getRedisClient().eval(RELEASE_SLOT_LUA, 1, slotsKey(userId), runId);
  } catch {
    // Best-effort cleanup; lease TTL auto-prunes orphaned slots.
  }
}

export async function acquireSystemFreeRunSlot(
  userId: string,
  now = new Date(),
  options: { runId?: string } = {},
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
  const slotId = options.runId?.trim() || crypto.randomUUID();
  const key = slotsKey(userId);
  try {
    const acquired = await getRedisClient().eval(
      ACQUIRE_SLOT_LUA,
      1,
      key,
      slotId,
      now.getTime(),
      SYSTEM_FREE_SLOT_TTL_MS,
      cfg.maxConcurrency,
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
  } catch (err) {
    if ((err as { code?: string })?.code === "free_model_busy") throw err;
    // Fail open on transient Redis errors.
    return async () => {};
  }
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    await releaseSystemFreeRunSlotByRunId(userId, slotId);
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
