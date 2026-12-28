import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

type CredRow = {
  id: string;
  userId: string | null;
  orgId: string | null;
  createdByUserId: string | null;
  label: string;
  provider: "openai" | "anthropic" | "google" | "openai_compatible";
  baseUrl: string | null;
  encryptedApiKey: string;
  capability: "chat" | "voice_realtime";
  modelIdsJson: string[];
  createdAt: Date;
  updatedAt: Date;
};

type EndpointRow = {
  id: string;
  credentialId: string;
  modelId: string;
  capability: "chat" | "voice_realtime";
  contextWindow: number | null;
  maxOutputTokens: number | null;
  supportsVision: boolean;
  supportsTools: boolean;
  supportsReasoning: boolean;
  reasoningLevelsJson: string | null;
};

const hoisted = vi.hoisted(() => {
  const redisStore = new Map<string, number>();
  const redisHashes = new Map<string, Map<string, number>>();
  const redisExpiries = new Map<string, number>();
  const creds = new Map<string, CredRow>();
  const endpoints: EndpointRow[] = [];
  const insertedUsage: Array<Record<string, unknown>> = [];

  const mockConfig = {
    nodeEnv: "test" as const,
    isProduction: false,
    s3: { region: "auto", forcePathStyle: false },
    workspaceQuotaBytes: 500 * 1024 * 1024,
    encryptionKey: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    freeModel: undefined as
      | {
          label: string;
          provider: "openai" | "anthropic" | "google" | "openai_compatible";
          baseUrl: string | null;
          apiKey: string;
          modelId: string;
          supportsVision: boolean;
          contextWindow: number | null;
          reasoningLevels: Array<
            "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
          > | null;
          dailyTokens: number;
          maxConcurrency: number;
        }
      | undefined,
  };

  const mockRedisClient = {
    async get(key: string) {
      return redisStore.has(key) ? String(redisStore.get(key)) : null;
    },
    async incrby(key: string, delta: number) {
      const next = (redisStore.get(key) ?? 0) + delta;
      redisStore.set(key, next);
      return next;
    },
    async incr(key: string) {
      const next = (redisStore.get(key) ?? 0) + 1;
      redisStore.set(key, next);
      return next;
    },
    async expire(key: string, ttl: number) {
      redisExpiries.set(key, ttl);
      return 1;
    },
    async eval(script: string, _numKeys: number, key: string, ...args: (string | number)[]) {
      if (script.includes("HGETALL")) {
        const slotId = String(args[0]);
        const nowMs = Number(args[1]);
        const ttlMs = Number(args[2]);
        const maxConc = Number(args[3]);
        const keyTtlSec = Number(args[4]);
        const hash = redisHashes.get(key) ?? new Map<string, number>();
        for (const [field, exp] of [...hash.entries()]) {
          if (exp <= nowMs) hash.delete(field);
        }
        if (hash.has(slotId)) {
          hash.set(slotId, nowMs + ttlMs);
          redisHashes.set(key, hash);
          redisExpiries.set(key, keyTtlSec);
          return 1;
        }
        if (hash.size >= maxConc) {
          if (hash.size === 0) redisHashes.delete(key);
          else redisHashes.set(key, hash);
          return 0;
        }
        hash.set(slotId, nowMs + ttlMs);
        redisHashes.set(key, hash);
        redisExpiries.set(key, keyTtlSec);
        return 1;
      }
      if (script.includes("HEXISTS")) {
        const slotId = String(args[0]);
        const nowMs = Number(args[1]);
        const ttlMs = Number(args[2]);
        const keyTtlSec = Number(args[3]);
        const hash = redisHashes.get(key);
        if (!hash || !hash.has(slotId)) return 0;
        hash.set(slotId, nowMs + ttlMs);
        redisExpiries.set(key, keyTtlSec);
        return 1;
      }
      if (script.includes("HDEL")) {
        const slotId = String(args[0]);
        const hash = redisHashes.get(key);
        if (!hash) return 0;
        hash.delete(slotId);
        if (hash.size === 0) {
          redisHashes.delete(key);
          return 0;
        }
        return hash.size;
      }
      const next = (redisStore.get(key) ?? 0) - 1;
      if (next <= 0) {
        redisStore.delete(key);
        return 0;
      }
      redisStore.set(key, next);
      return next;
    },
  };

  return { redisStore, redisHashes, redisExpiries, creds, endpoints, insertedUsage, mockConfig, mockRedisClient };
});

vi.mock("../src/config.js", () => ({ config: hoisted.mockConfig }));
vi.mock("../src/infra/redis.js", () => ({
  getRedisClient: () => hoisted.mockRedisClient,
}));
vi.mock("../src/auth/context.js", () => ({
  resolveRequestUser: async () => ({
    id: "u1",
    email: "u1@example.com",
    name: "User 1",
    image: null,
  }),
}));

vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();
  const {
    modelEndpoints,
    providerCredentials,
    usageLedger,
  } = await import("../src/db/schema.js");

  const filterCreds = (sqlText: string): CredRow[] => {
    const all = [...hoisted.creds.values()];
    if (sqlText.includes('"user_id" is null') && sqlText.includes('"org_id" is null')) {
      return all.filter((r) => r.userId === null && r.orgId === null);
    }
    if (sqlText.includes('"provider_credentials"."id" =')) {
      const m = sqlText.match(/"provider_credentials"\."id" = \$1/);
      void m;
    }
    return all;
  };

  function collectParams(node: unknown, out: unknown[] = []): unknown[] {
    if (!node || typeof node !== "object") return out;
    const obj = node as { queryChunks?: unknown[]; value?: unknown; encoder?: unknown };
    if (Array.isArray(obj.queryChunks)) {
      for (const ch of obj.queryChunks) collectParams(ch, out);
    } else if ("encoder" in obj && "value" in obj) {
      out.push(obj.value);
    }
    return out;
  }

  function collectSql(node: unknown, out: string[] = []): string {
    if (!node || typeof node !== "object") return out.join("");
    const obj = node as { queryChunks?: unknown[]; value?: unknown; name?: string };
    if (Array.isArray(obj.queryChunks)) {
      for (const ch of obj.queryChunks) collectSql(ch, out);
    } else if (Array.isArray(obj.value)) {
      out.push(obj.value.join(""));
    } else if (typeof obj.name === "string") {
      out.push(obj.name);
    }
    return out.join(" ");
  }

  return {
    ...actual,
    db: {
      ...actual.db,
      select: () => ({
        from: (table: unknown) => {
          const runQuery = (whereCond?: unknown) => {
            if (table === providerCredentials) {
              const sql = collectSql(whereCond);
              const params = collectParams(whereCond);
              let rows = [...hoisted.creds.values()];
              if (sql.includes("is null") && sql.includes("user_id") && sql.includes("org_id")) {
                rows = rows.filter((r) => r.userId === null && r.orgId === null);
              } else if (sql.includes("user_id") && params.length > 0 && !sql.includes("org_id")) {
                rows = rows.filter((r) => r.userId === params[0]);
              } else if (sql.includes("id") && params.length > 0 && !sql.includes("user_id")) {
                rows = rows.filter((r) => r.id === params[0]);
              } else if (sql.includes("org_id")) {
                rows = [];
              }
              if (sql.includes("capability") && params.includes("chat")) {
                rows = rows.filter((r) => r.capability === "chat");
              }
              void filterCreds;
              return rows;
            }
            if (table === modelEndpoints) {
              const params = collectParams(whereCond);
              return hoisted.endpoints.filter((ep) =>
                params.length === 0 ? true : params.includes(ep.credentialId),
              );
            }
            return [];
          };
          const chain = {
            innerJoin: () => chain,
            where: (cond: unknown) => {
              const rows = runQuery(cond);
              return {
                orderBy: () =>
                  Object.assign(Promise.resolve(rows), {
                    limit: async (n: number) => rows.slice(0, n),
                  }),
                limit: async (n: number) => rows.slice(0, n),
                then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
                  Promise.resolve(rows).then(resolve, reject),
              };
            },
            orderBy: async () => runQuery(),
            limit: async (n: number) => runQuery().slice(0, n),
          };
          return chain;
        },
      }),
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => {
          const apply = () => {
            if (table === providerCredentials) {
              const row: CredRow = {
                id: String(vals.id),
                userId: (vals.userId as string | null) ?? null,
                orgId: (vals.orgId as string | null) ?? null,
                createdByUserId: (vals.createdByUserId as string | null) ?? null,
                label: String(vals.label),
                provider: vals.provider as CredRow["provider"],
                baseUrl: (vals.baseUrl as string | null) ?? null,
                encryptedApiKey: String(vals.encryptedApiKey),
                capability: vals.capability as CredRow["capability"],
                modelIdsJson: (vals.modelIdsJson as string[]) ?? [],
                createdAt: (vals.createdAt as Date) ?? new Date(),
                updatedAt: (vals.updatedAt as Date) ?? new Date(),
              };
              hoisted.creds.set(row.id, row);
              return row;
            }
            if (table === modelEndpoints) {
              const idx = hoisted.endpoints.findIndex(
                (ep) =>
                  ep.credentialId === vals.credentialId && ep.modelId === vals.modelId,
              );
              const next: EndpointRow = {
                id: idx >= 0 ? hoisted.endpoints[idx]!.id : `ep-${hoisted.endpoints.length + 1}`,
                credentialId: String(vals.credentialId),
                modelId: String(vals.modelId),
                capability: vals.capability as EndpointRow["capability"],
                contextWindow: (vals.contextWindow as number | null) ?? null,
                maxOutputTokens: (vals.maxOutputTokens as number | null) ?? null,
                supportsVision: Boolean(vals.supportsVision),
                supportsTools: Boolean(vals.supportsTools),
                supportsReasoning: Boolean(vals.supportsReasoning),
                reasoningLevelsJson: (vals.reasoningLevelsJson as string | null) ?? null,
              };
              if (idx >= 0) hoisted.endpoints[idx] = next;
              else hoisted.endpoints.push(next);
              return next;
            }
            if (table === usageLedger) {
              hoisted.insertedUsage.push(vals);
            }
            return vals;
          };
          const chain = {
            onConflictDoUpdate: async () => {
              apply();
            },
            onConflictDoNothing: async () => {
              apply();
            },
            returning: async () => [apply()],
            then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
              Promise.resolve(apply()).then(resolve, reject),
          };
          return chain;
        },
      }),
      delete: (table: unknown) => ({
        where: (cond: unknown) => {
          const params = collectParams(cond);
          const apply = () => {
            if (table === providerCredentials) {
              const id = String(params[0] ?? "");
              const existed = hoisted.creds.get(id);
              if (!existed) return [];
              hoisted.creds.delete(id);
              for (let i = hoisted.endpoints.length - 1; i >= 0; i -= 1) {
                if (hoisted.endpoints[i]!.credentialId === id) {
                  hoisted.endpoints.splice(i, 1);
                }
              }
              return [{ id }];
            }
            if (table === modelEndpoints) {
              const credId = String(params[0] ?? "");
              const keepModelId = String(params[1] ?? "");
              const removed: Array<{ id: string }> = [];
              for (let i = hoisted.endpoints.length - 1; i >= 0; i -= 1) {
                const ep = hoisted.endpoints[i]!;
                if (ep.credentialId === credId && ep.modelId !== keepModelId) {
                  removed.push({ id: ep.id });
                  hoisted.endpoints.splice(i, 1);
                }
              }
              return removed;
            }
            return [];
          };
          return {
            returning: async () => apply(),
            then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) =>
              Promise.resolve(apply()).then(resolve, reject),
          };
        },
      }),
    },
  };
});

import {
  SYSTEM_FREE_CREDENTIAL_ID,
  SYSTEM_FREE_SLOT_TTL_MS,
  acquireSystemFreeRunSlot,
  getGlobalFreeQuotaMetadata,
  getSystemFreeDailyTokensUsed,
  isGlobalProviderCredential,
  recordSystemFreeTokenUsage,
  releaseSystemFreeRunSlotByRunId,
  renewSystemFreeRunSlot,
  syncGlobalFreeProviderFromEnv,
  utcDayQuotaWindow,
} from "../src/models/system-free.js";
import {
  canAccessModelCredential,
  listAccessibleProviderCredentials,
  resolveResourceRole,
} from "../src/security/access.js";
import { resolveChatCredential } from "../src/agent/run-resources.js";
import {
  recordStepUsageLedger,
  resolveChatModelCapabilities,
} from "../src/agent/execution-helpers.js";
import { modelRoutes } from "../src/routes/models.js";
import { handleRouteError } from "../src/routes/helpers.js";

function enableFreeModel(
  overrides: Partial<NonNullable<typeof hoisted.mockConfig.freeModel>> = {},
) {
  hoisted.mockConfig.freeModel = {
    label: "OvO Free",
    provider: "openai_compatible",
    baseUrl: "https://free.example.com/v1",
    apiKey: "sk-super-secret-free-key",
    modelId: "promo-flash-v1",
    supportsVision: true,
    contextWindow: 131_072,
    reasoningLevels: ["low", "high"],
    dailyTokens: 10_000_000,
    maxConcurrency: 1,
    ...overrides,
  };
}

const app = new Hono();
app.onError((err, c) => handleRouteError(c, err));
app.route("/", modelRoutes);

describe("unified global free provider", () => {
  beforeEach(() => {
    hoisted.redisStore.clear();
    hoisted.redisHashes.clear();
    hoisted.redisExpiries.clear();
    hoisted.creds.clear();
    hoisted.endpoints.length = 0;
    hoisted.insertedUsage.length = 0;
    hoisted.mockConfig.freeModel = undefined;
  });

  it("computes UTC day key and tracks daily token usage with first-write expiry", async () => {
    const late = new Date("2026-12-28T23:55:00.000Z");
    expect(utcDayQuotaWindow(late)).toEqual({
      day: "2026-12-28",
      secondsUntilReset: 360,
    });
    const now = new Date("2026-12-28T12:00:00.000Z");
    await recordSystemFreeTokenUsage("u1", 2_500, now);
    const key = "ovo:free:tokens:u1:2026-12-28";
    expect(await getSystemFreeDailyTokensUsed("u1", now)).toBe(2_500);
    expect(hoisted.redisExpiries.get(key)).toBe(43_260);
    hoisted.redisExpiries.set(key, 123);
    await recordSystemFreeTokenUsage("u1", 500, now);
    expect(await getSystemFreeDailyTokensUsed("u1", now)).toBe(3_000);
    expect(hoisted.redisExpiries.get(key)).toBe(123);
  });

  it("enforces daily 10M UTC quota and concurrency slot release", async () => {
    await expect(acquireSystemFreeRunSlot("u1")).rejects.toMatchObject({
      code: "free_model_unavailable",
      status: 503,
    });

    enableFreeModel();
    const now = new Date("2026-12-28T10:00:00.000Z");
    await recordSystemFreeTokenUsage("u1", 10_000_000, now);
    await expect(acquireSystemFreeRunSlot("u1", now)).rejects.toMatchObject({
      code: "free_model_quota_exceeded",
      status: 429,
      message: expect.stringMatching(/10M tokens\/day.*00:00 UTC/),
    });

    enableFreeModel({ dailyTokens: 0, maxConcurrency: 1 });
    const release = await acquireSystemFreeRunSlot("u1", now, { runId: "run-1" });
    // Different parallel run is still blocked.
    await expect(
      acquireSystemFreeRunSlot("u1", now, { runId: "run-2" }),
    ).rejects.toMatchObject({
      code: "free_model_busy",
      status: 429,
    });
    // Same runId is re-entrant and refreshes its lease.
    await expect(
      acquireSystemFreeRunSlot("u1", now, { runId: "run-1" }),
    ).resolves.toBeTypeOf("function");
    // Renew keeps active run alive while non-owner returns false.
    const later = new Date(now.getTime() + 60_000);
    expect(await renewSystemFreeRunSlot("u1", "run-1", later)).toBe(true);
    expect(await renewSystemFreeRunSlot("u1", "run-other", later)).toBe(false);
    // Double-release is idempotent and clears hash cleanly.
    await release();
    await release();
    expect(hoisted.redisHashes.has("ovo:free:slots:u1")).toBe(false);

    // Dead/reaped run slot expires after SYSTEM_FREE_SLOT_TTL_MS and can be released by runId.
    await acquireSystemFreeRunSlot("u1", now, { runId: "run-crashed" });
    await expect(
      acquireSystemFreeRunSlot("u1", new Date(now.getTime() + SYSTEM_FREE_SLOT_TTL_MS - 1), {
        runId: "run-next",
      }),
    ).rejects.toMatchObject({ code: "free_model_busy", status: 429 });
    // Instant release on reap/shutdown unblocks follow-up immediately.
    await releaseSystemFreeRunSlotByRunId("u1", "run-crashed");
    const releaseNext = await acquireSystemFreeRunSlot("u1", now, { runId: "run-next" });
    await releaseNext();
    // Stale un-reaped slot is auto-pruned once expired.
    await acquireSystemFreeRunSlot("u1", now, { runId: "run-stale" });
    const releaseAfterExpiry = await acquireSystemFreeRunSlot(
      "u1",
      new Date(now.getTime() + SYSTEM_FREE_SLOT_TTL_MS + 1),
      { runId: "run-fresh" },
    );
    await releaseAfterExpiry();
    expect(hoisted.redisHashes.has("ovo:free:slots:u1")).toBe(false);
  });

  it("syncs real global provider_credentials + model_endpoints row on boot and cleans up when disabled", async () => {
    enableFreeModel();
    hoisted.endpoints.push({
      id: "ep-stale",
      credentialId: SYSTEM_FREE_CREDENTIAL_ID,
      modelId: "old-model",
      capability: "chat",
      contextWindow: 1000,
      maxOutputTokens: null,
      supportsVision: false,
      supportsTools: true,
      supportsReasoning: false,
      reasoningLevelsJson: null,
    });

    expect(await syncGlobalFreeProviderFromEnv()).toBe("synced");
    const row = hoisted.creds.get(SYSTEM_FREE_CREDENTIAL_ID)!;
    expect(row).toBeDefined();
    expect(isGlobalProviderCredential(row)).toBe(true);
    expect(row.userId).toBeNull();
    expect(row.orgId).toBeNull();
    expect(row.createdByUserId).toBeNull();
    expect(row.encryptedApiKey).not.toContain("sk-super-secret-free-key");
    expect(row.modelIdsJson).toEqual(["promo-flash-v1"]);
    expect(hoisted.endpoints).toHaveLength(1);
    expect(hoisted.endpoints[0]).toMatchObject({
      credentialId: SYSTEM_FREE_CREDENTIAL_ID,
      modelId: "promo-flash-v1",
      supportsVision: true,
      contextWindow: 131_072,
      supportsReasoning: true,
      reasoningLevelsJson: JSON.stringify(["low", "high"]),
    });

    hoisted.mockConfig.freeModel = undefined;
    expect(await syncGlobalFreeProviderFromEnv()).toBe("removed");
    expect(hoisted.creds.has(SYSTEM_FREE_CREDENTIAL_ID)).toBe(false);
    expect(hoisted.endpoints).toHaveLength(0);
    expect(await syncGlobalFreeProviderFromEnv()).toBe("absent");
  });

  it("exposes global rows via access.ts, hides them with includeGlobal:false, and blocks mutations", async () => {
    enableFreeModel();
    await syncGlobalFreeProviderFromEnv();
    const freeRow = hoisted.creds.get(SYSTEM_FREE_CREDENTIAL_ID)!;

    expect(await canAccessModelCredential("u1", freeRow)).toBe(true);
    expect(await resolveResourceRole("u1", "provider_credential", freeRow.id)).toBeNull();

    const withGlobal = await listAccessibleProviderCredentials("u1", {
      capability: "chat",
      includeShared: false,
    });
    expect(withGlobal.global.map((r) => r.id)).toEqual([SYSTEM_FREE_CREDENTIAL_ID]);
    expect(withGlobal.all.map((r) => r.id)).toEqual([SYSTEM_FREE_CREDENTIAL_ID]);

    const withoutGlobal = await listAccessibleProviderCredentials("u1", {
      capability: "chat",
      includeShared: false,
      includeGlobal: false,
    });
    expect(withoutGlobal.global).toHaveLength(0);
    expect(withoutGlobal.all).toHaveLength(0);

    // HTTP routes expose `global` with quota metadata (no apiKey) and reject PATCH/DELETE with 403.
    await recordSystemFreeTokenUsage("u1", 42_000);
    expect(await getGlobalFreeQuotaMetadata("u1")).toEqual({
      dailyTokenLimit: 10_000_000,
      dailyTokensUsed: 42_000,
    });
    const listRes = await app.request("/api/models/credentials");
    expect(listRes.status).toBe(200);
    const listText = await listRes.text();
    expect(listText).not.toContain("sk-super-secret-free-key");
    const body = JSON.parse(listText) as {
      global: Array<Record<string, unknown>>;
    };
    expect(body.global).toHaveLength(1);
    expect(body.global[0]).toMatchObject({
      id: SYSTEM_FREE_CREDENTIAL_ID,
      isGlobal: true,
      isSystemFree: true,
      dailyTokenLimit: 10_000_000,
      dailyTokensUsed: 42_000,
      hasApiKey: true,
      supportsVision: true,
    });

    const patchRes = await app.request(`/api/models/credentials/${encodeURIComponent(SYSTEM_FREE_CREDENTIAL_ID)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "Hijacked" }),
    });
    expect(patchRes.status).toBe(403);
    const delRes = await app.request(`/api/models/credentials/${encodeURIComponent(SYSTEM_FREE_CREDENTIAL_ID)}`, {
      method: "DELETE",
    });
    expect(delRes.status).toBe(403);

    // Disable at runtime -> access.ts immediately hides and denies.
    hoisted.mockConfig.freeModel = undefined;
    expect(await canAccessModelCredential("u1", freeRow)).toBe(false);
    const disabledList = await listAccessibleProviderCredentials("u1", {
      capability: "chat",
      includeShared: false,
    });
    expect(disabledList.global).toHaveLength(0);
  });

  it("resolves capabilities from real model_endpoints, falls back to global row, and keeps usage_ledger FK with costUsd=0", async () => {
    enableFreeModel();
    await syncGlobalFreeProviderFromEnv();

    const fallback = await resolveChatCredential("u1", null, { allowFallback: true });
    expect(fallback.credential.id).toBe(SYSTEM_FREE_CREDENTIAL_ID);
    expect(fallback.modelId).toBe("promo-flash-v1");

    const caps = await resolveChatModelCapabilities({
      credential: {
        id: SYSTEM_FREE_CREDENTIAL_ID,
        provider: "openai_compatible",
        baseUrl: "https://free.example.com/v1",
      },
      modelId: "promo-flash-v1",
      userId: "u1",
    });
    expect(caps).toMatchObject({
      isCustom: true,
      supportsVision: true,
      supportsPdf: false,
      contextWindow: 131_072,
      reasoningLevels: ["low", "high"],
    });

    await recordStepUsageLedger({
      userId: "u1",
      orgId: null,
      conversationId: "c1",
      runId: "r1",
      credentialId: SYSTEM_FREE_CREDENTIAL_ID,
      stepNumber: 0,
      provider: "openai_compatible",
      modelId: "promo-flash-v1",
      triggerSource: "web",
      metrics: {
        inputTokens: 100,
        outputTokens: 50,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
        costUsd: 0.42,
      },
    });
    expect(hoisted.insertedUsage[0]).toMatchObject({
      credentialId: SYSTEM_FREE_CREDENTIAL_ID,
      costUsd: 0,
    });
  });
});
