import { isDeepStrictEqual as same } from "node:util";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  DreamConfigSchema, HeartbeatConfigSchema, SettingsDocumentSchema,
  SETTINGS_KEY_PROMPT, settingsKeyField, settingsKeyReference,
  type SettingsDocument, type SettingsProvider,
} from "@helloovo/shared";
import { db, type DbSession } from "../db/index.js";
import { members, providerCredentials, userPreferences, users } from "../db/schema.js";
import { withRedisLock } from "../infra/redis.js";
import { encryptAtRest, sha256Hex } from "../lib/crypto.js";
import { assertSafeHttpsCredentialUrl } from "../lib/safe-fetch.js";
import { createProviderCredential } from "../models/credentials-service.js";
import { AccessDeniedError, isOrgAdminRole, listAccessibleProviderCredentials } from "../security/access.js";
import { readProviderSettings, resolveAccessibleChatModelRef } from "./providers.js";

export class SettingsError extends Error {
  constructor(message: string, readonly code = "validation_error") { super(message); }
}

export async function readSettings(userId: string, database: DbSession = db): Promise<SettingsDocument> {
  const [user] = await database.select({ name: users.name, updatedAt: users.updatedAt })
    .from(users).where(eq(users.id, userId)).limit(1);
  if (!user) throw new AccessDeniedError();
  const [prefs] = await database.select().from(userPreferences).where(eq(userPreferences.userId, userId)).limit(1);
  const { providers, managedOrganizations, versions } = await readProviderSettings(userId, database);
  const values = {
    name: user.name, timezone: prefs?.timezone ?? "UTC", language: prefs?.language === "zh" ? "zh" : "en",
    defaultModel: prefs?.lastUsedModelJson ?? null, subagentModel: prefs?.subagentModelJson ?? null,
    favorites: prefs?.favoriteModelsJson ?? [],
    heartbeat: HeartbeatConfigSchema.safeParse(prefs?.heartbeatJson).data ?? null,
    dream: DreamConfigSchema.safeParse(prefs?.dreamJson).data ?? null,
    managedOrganizations, providers: providers.map((row) => ({ ...row, apiKey: settingsKeyReference(row.id) })),
  };
  const revision = sha256Hex(JSON.stringify([userId, user.updatedAt, prefs?.updatedAt, values, versions]));
  return SettingsDocumentSchema.parse({ revision, ...values });
}

export function parseSettings(input: unknown) {
  const parsed = SettingsDocumentSchema.safeParse(input);
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path.join(".") || "document";
    throw new SettingsError(`Invalid settings at ${field}. Use {prompt} for new API keys and preserve the revision.`);
  }
  return parsed.data;
}

type Change = { before?: SettingsProvider; after: SettingsProvider; secretField?: string };
export function settingsChanges(current: SettingsDocument, next: SettingsDocument) {
  if (current.revision !== next.revision) {
    throw new SettingsError("Settings changed. Read settings.json again before editing.", "conflict");
  }
  if (!same(current.managedOrganizations, next.managedOrganizations)) {
    throw new SettingsError("The organization list is read-only.");
  }
  const byId = new Map(current.providers.map((row) => [row.id, row]));
  const providers: Change[] = [];
  for (const [index, after] of next.providers.entries()) {
    const before = after.id ? byId.get(after.id) : undefined;
    if (after.id && !before) throw new SettingsError("Unknown or repeated provider ID.");
    if (before) {
      byId.delete(before.id);
      if (same(before, after)) continue;
      if (!before.canManage) throw new AccessDeniedError("Provider is read-only.");
      for (const key of ["scope", "orgId", "orgName", "canManage", "provider", "capability", "modelIds"] as const) {
        if (!same(before[key], after[key])) throw new SettingsError(`Change ${key} through the provider manager.`);
      }
    } else {
      if (after.orgId && !current.managedOrganizations.some((o) => o.id === after.orgId)) {
        throw new AccessDeniedError("Organization admin required.");
      }
      if (after.orgName != null || after.canManage !== undefined ||
          (after.scope && after.scope !== (after.orgId ? "organization" : "personal"))) {
        throw new SettingsError("Use only orgId to specify a new provider's owner.");
      }
    }
    const secretField = after.apiKey === SETTINGS_KEY_PROMPT ? settingsKeyField(index) : undefined;
    if (!secretField && (!before || before.apiKey !== after.apiKey || before.baseUrl !== after.baseUrl)) {
      throw new SettingsError("Provide a new key via {prompt} when creating a provider or changing its endpoint.");
    }
    providers.push({ before, after, secretField });
  }
  if (byId.size) throw new SettingsError("Removing a provider requires an explicit delete operation.");
  const changed = (Object.keys(current) as (keyof SettingsDocument)[]).filter((k) =>
    k === "providers" ? providers.length > 0 : !same(current[k], next[k]));
  return {
    providers, changed, sensitive: changed.some((k) =>
      ["providers", "defaultModel", "subagentModel", "heartbeat", "dream"].includes(k)),
    secretFields: providers.flatMap((p) => p.secretField ? [p.secretField] : []),
  };
}

async function saveProvider(database: DbSession, userId: string, change: Change, secrets: Record<string, string>) {
  const { before, after, secretField } = change;
  if (before && (!before.canManage || before.scope !== (after.orgId ? "organization" : "personal") ||
      before.orgId !== after.orgId)) throw new AccessDeniedError("Provider ownership changed.");
  if (after.orgId) {
    const [membership] = await database.select({ role: members.role }).from(members)
      .where(and(eq(members.userId, userId), eq(members.organizationId, after.orgId))).for("share");
    if (!isOrgAdminRole(membership?.role ?? null)) throw new AccessDeniedError("Organization admin required.");
  }
  const apiKey = secretField && secrets[secretField]?.trim();
  if (secretField && !apiKey) throw new SettingsError("Secure API key input is required.");
  if (!before) {
    await createProviderCredential({
      ...after, userId, createdByUserId: userId, apiKey: apiKey!, endpointMode: "wildcard_only",
    }, database);
    return;
  }
  const [saved] = await database.update(providerCredentials).set({
    label: after.label, updatedAt: new Date(),
    ...(before.baseUrl !== after.baseUrl ? { baseUrl: after.baseUrl } : {}),
    ...(apiKey ? { encryptedApiKey: encryptAtRest(apiKey) } : {}),
  }).where(and(eq(providerCredentials.id, before.id!), after.orgId
    ? eq(providerCredentials.orgId, after.orgId) : and(eq(providerCredentials.userId, userId), isNull(providerCredentials.orgId))))
    .returning({ id: providerCredentials.id });
  if (!saved) throw new AccessDeniedError("Provider ownership changed.");
}

export async function saveSettings(
  userId: string, next: SettingsDocument, secrets: Record<string, string> = {},
): Promise<SettingsDocument> {
  const preview = settingsChanges(await readSettings(userId), next);
  if (Object.keys(secrets).some((k) => !preview.secretFields.includes(k))) throw new SettingsError("Unexpected secret field.");
  if (!preview.changed.length) return readSettings(userId);
  for (const { after, secretField } of preview.providers) {
    if (after.baseUrl && secretField) await assertSafeHttpsCredentialUrl(after.baseUrl);
  }
  return withRedisLock(`ovo:settings:${userId}`, async () => {
    const saved = await db.transaction(async (tx) => {
      await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
      await tx.select({ id: userPreferences.userId }).from(userPreferences)
        .where(eq(userPreferences.userId, userId)).for("update");
      const ids = preview.providers.flatMap(({ before }) => before?.id ? [before.id] : []);
      if (ids.length) await tx.select({ id: providerCredentials.id }).from(providerCredentials)
        .where(inArray(providerCredentials.id, ids)).orderBy(providerCredentials.id).for("update");
      const current = await readSettings(userId, tx);
      const { changed, providers } = settingsChanges(current, next);
      for (const key of ["defaultModel", "subagentModel", "heartbeat", "dream"] as const) {
        if (!changed.includes(key)) continue;
        const ref = key === "heartbeat" || key === "dream" ? next[key]?.model : next[key];
        if (!ref) continue;
        const checked = await resolveAccessibleChatModelRef(userId, ref.credentialId, ref.modelId, ref.reasoning, tx);
        if (!checked.ok) throw new SettingsError(checked.error.message, checked.error.code);
      }
      if (changed.includes("favorites")) {
        const visible = await listAccessibleProviderCredentials(userId, { capability: "chat", database: tx });
        const ids = [...visible.seenIds];
        if (next.favorites.some((k) => !ids.some((id) => k.startsWith(id + ":") && k.length > id.length + 1))) {
          throw new SettingsError("A favorite refers to an inaccessible model.");
        }
      }
      for (const change of providers) await saveProvider(tx, userId, change, secrets);
      if (changed.includes("name")) await tx.update(users).set({ name: next.name, updatedAt: new Date() }).where(eq(users.id, userId));
      const updates = {
        ...(changed.includes("timezone") && { timezone: next.timezone }),
        ...(changed.includes("language") && { language: next.language }),
        ...(changed.includes("defaultModel") && { lastUsedModelJson: next.defaultModel }),
        ...(changed.includes("subagentModel") && { subagentModelJson: next.subagentModel }),
        ...(changed.includes("favorites") && { favoriteModelsJson: [...new Set(next.favorites)] }),
        ...(changed.includes("heartbeat") && { heartbeatJson: next.heartbeat }),
        ...(changed.includes("dream") && { dreamJson: next.dream }),
      };
      if (Object.keys(updates).length) await tx.insert(userPreferences).values({ userId, ...updates })
        .onConflictDoUpdate({ target: userPreferences.userId, set: { ...updates, updatedAt: new Date() } });
      const saved = await readSettings(userId, tx);
      if (changed.some(k => ["timezone", "heartbeat", "dream"].includes(k))) {
        const scheduler = await import("../scheduler/boss.js");
        if (changed.includes("heartbeat")) await scheduler.syncHeartbeatSchedule(userId, saved.heartbeat?.interval ?? "off", tx);
        if (changed.includes("dream") || (changed.includes("timezone") && saved.dream?.enabled)) {
          await scheduler.syncDreamSchedule(userId, {
            enabled: saved.dream?.enabled ?? false, timeOfDay: saved.dream?.timeOfDay ?? "03:00", timezone: saved.timezone,
          }, tx);
        }
      }
      return saved;
    }, { isolationLevel: "serializable" }).catch((error: unknown) => {
      const cause = error instanceof Error && error.cause ? error.cause : error;
      if (typeof cause === "object" && cause && "code" in cause && ["40001", "40P01"].includes(String(cause.code))) {
        throw new SettingsError("Concurrent settings change. Read the file again.", "conflict");
      }
      throw error;
    });
    return saved;
  });
}
