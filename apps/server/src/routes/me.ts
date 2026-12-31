import { Hono } from "hono";
import { and, eq, exists, inArray, isNull, or, sql } from "drizzle-orm";
import { z } from "zod";
import { APIError } from "better-auth/api";
import { ErrorCodes, ModelRefSchema, SaveSettingsSchema } from "@helloovo/shared";
import { readSettings, saveSettings, SettingsError } from "../settings/service.js";
import type { AuthUser } from "../auth/context.js";
import { auth } from "../auth/index.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  accounts,
  agentRuns,
  channelConnections,
  devices,
  members,
  organizations,
  providerCredentials,
  sharedFolders,
  userPreferences,
  users,
  workspaces,
} from "../db/schema.js";
import { cancelRun } from "../agent/runtime.js";
import { evictSandboxesForUser, evictSandboxesForWorkspace } from "../agent/sandbox-registry.js";
import { channelManager } from "../channels/manager.js";
import { closeDeviceConnection } from "../mcp/device-gateway.js";
import { withWorkspaceMutation } from "../storage/quota.js";
import { workspaceStorage } from "../storage/index.js";
import { homeLock, homePrefix } from "../agent/computer-home.js";
import { withRedisLock } from "../infra/redis.js";
import { purgeStoragePrefix } from "../workspaces/service.js";
import { deleteWorkspaceArchiveCache } from "../agent/workspace-archive-cache.js";
import { canAccessModelCredential } from "../security/access.js";
import { getServerFingerprint } from "../security/server-identity.js";
import {
  isSystemFreeCredentialId,
  isSystemFreeModelEnabled,
} from "../models/system-free.js";
import {
  getMemoryDocuments,
  listMemoryVersions,
  rollbackMemoryDocument,
  updateMemoryDocument,
} from "../memory/service.js";
import { defaultWorkspacePrefix } from "../workspaces/default.js";
import { ApiHttpError, parseJsonBody, requireUser } from "./helpers.js";
import { resyncDreamForUserTimezone } from "../scheduler/boss.js";

export const meRoutes = new Hono();

meRoutes.get("/api/me/settings", async (c) => {
  const user = await requireUser(c);
  c.header("Cache-Control", "private, no-store");
  return c.json(await readSettings(user.id));
});

meRoutes.put("/api/me/settings", async (c) => {
  const user = await requireUser(c);
  c.header("Cache-Control", "private, no-store");
  const { document, secrets } = await parseJsonBody(c, SaveSettingsSchema);
  try {
    return c.json(await saveSettings(user.id, document, secrets));
  } catch (error) {
    if (error instanceof SettingsError) {
      const status = error.code === "conflict" ? 409 : error.code === "forbidden" ? 403 : 400;
      throw new ApiHttpError(status, error.code, error.message);
    }
    throw error;
  }
});

const AVATAR_MAX_BYTES = 2 * 1024 * 1024;
const AVATAR_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};
const AVATAR_FILENAME_RE = /^[a-f0-9-]{16,64}\.(png|jpg|webp|gif)$/i;
const AVATAR_USER_ID_RE = /^[a-zA-Z0-9_-]{1,128}$/;

function detectAvatarFormat(buf: Buffer): { ext: keyof typeof AVATAR_MIME_BY_EXT; mime: string } | null {
  let ext: string | null = null;
  if (buf.byteLength >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    ext = "png";
  } else if (buf.byteLength >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    ext = "jpg";
  } else if (buf.byteLength >= 6 && buf.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    ext = "gif";
  } else if (
    buf.byteLength >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    ext = "webp";
  }
  return ext ? { ext, mime: AVATAR_MIME_BY_EXT[ext]! } : null;
}

function avatarKeyFromUrl(userId: string, url: string | null | undefined): string | null {
  if (!url) return null;
  const prefix = `/api/avatars/${userId}/`;
  if (!url.startsWith(prefix)) return null;
  const filename = url.slice(prefix.length);
  if (!AVATAR_FILENAME_RE.test(filename)) return null;
  return `users/${userId}/avatar/${filename}`;
}

function mimeFromAvatarFilename(filename: string): string {
  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  return AVATAR_MIME_BY_EXT[ext] ?? "application/octet-stream";
}

meRoutes.put("/api/me/avatar", async (c) => {
  const user = await requireUser(c);
  const rawLen = c.req.header("content-length");
  if (rawLen) {
    const parsedLen = Number.parseInt(rawLen, 10);
    if (Number.isFinite(parsedLen) && parsedLen > AVATAR_MAX_BYTES) {
      return c.json(
        { error: { code: "validation_error", message: "Avatar must be 2 MB or smaller." } },
        413,
      );
    }
  }
  const buf = Buffer.from(await c.req.arrayBuffer());
  if (buf.byteLength === 0) {
    return c.json(
      { error: { code: "validation_error", message: "Avatar image is empty." } },
      400,
    );
  }
  if (buf.byteLength > AVATAR_MAX_BYTES) {
    return c.json(
      { error: { code: "validation_error", message: "Avatar must be 2 MB or smaller." } },
      413,
    );
  }
  const format = detectAvatarFormat(buf);
  if (!format) {
    return c.json(
      {
        error: {
          code: "validation_error",
          message: "Unsupported image format. Use PNG, JPEG, WebP, or GIF.",
        },
      },
      400,
    );
  }
  const [existing] = await db
    .select({ image: users.image })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const oldKey = avatarKeyFromUrl(user.id, existing?.image);
  const filename = `${crypto.randomUUID()}.${format.ext}`;
  const storageKey = `users/${user.id}/avatar/${filename}`;
  await workspaceStorage.write(storageKey, buf, format.mime);
  const imageUrl = `/api/avatars/${user.id}/${filename}`;
  await db
    .update(users)
    .set({ image: imageUrl, updatedAt: new Date() })
    .where(eq(users.id, user.id));
  if (oldKey && oldKey !== storageKey) {
    await workspaceStorage.delete(oldKey).catch(() => undefined);
  }
  return c.json({ image: imageUrl });
});

meRoutes.delete("/api/me/avatar", async (c) => {
  const user = await requireUser(c);
  const [existing] = await db
    .select({ image: users.image })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  const oldKey = avatarKeyFromUrl(user.id, existing?.image);
  await db
    .update(users)
    .set({ image: null, updatedAt: new Date() })
    .where(eq(users.id, user.id));
  if (oldKey) {
    await workspaceStorage.delete(oldKey).catch(() => undefined);
  }
  return c.json({ image: null });
});

meRoutes.get("/api/avatars/:userId/:filename", async (c) => {
  const viewer = await requireUser(c);
  const userId = c.req.param("userId");
  const filename = c.req.param("filename");
  if (!AVATAR_USER_ID_RE.test(userId) || !AVATAR_FILENAME_RE.test(filename)) {
    throw new ApiHttpError(404, "not_found", "Avatar not found");
  }
  if (viewer.id !== userId) {
    const viewerOrgs = await db
      .select({ orgId: members.organizationId })
      .from(members)
      .where(eq(members.userId, viewer.id));
    const orgIds = viewerOrgs.map((r) => r.orgId);
    if (orgIds.length === 0) {
      throw new ApiHttpError(403, "forbidden", "Forbidden");
    }
    const shared = await db
      .select({ userId: members.userId })
      .from(members)
      .where(
        and(eq(members.userId, userId), inArray(members.organizationId, orgIds)),
      )
      .limit(1);
    if (shared.length === 0) {
      throw new ApiHttpError(403, "forbidden", "Forbidden");
    }
  }
  const data = await workspaceStorage.read(`users/${userId}/avatar/${filename}`);
  if (!data) {
    throw new ApiHttpError(404, "not_found", "Avatar not found");
  }
  c.header("Content-Type", mimeFromAvatarFilename(filename));
  c.header("X-Content-Type-Options", "nosniff");
  c.header("Cache-Control", "private, max-age=86400");
  return c.body(new Uint8Array(data));
});

const patchMeSchema = z.object({
  timezone: z.string().min(1).max(100).optional(),
  lastUsedModel: ModelRefSchema.optional(),
  subagentModel: ModelRefSchema.nullable().optional(),
  favoriteModels: z.array(z.string().min(1).max(300)).max(50).optional(),
  telemetryOptIn: z.boolean().optional(),
  name: z.string().min(1).max(120).optional(),
  language: z.string().min(1).max(32).optional(),
});

const memoryPutSchema = z.object({ content: z.string() });
const rollbackSchema = z.object({
  doc: z.enum(["memory", "soul"]),
  version: z.number().int().min(1),
});
const deleteMeSchema = z.object({
  confirmEmail: z.string().email(),
});

const userFields = { id: users.id, email: users.email, name: users.name, image: users.image };
const preferenceFields = {
  timezone: userPreferences.timezone,
  language: userPreferences.language,
  lastUsedModelJson: userPreferences.lastUsedModelJson,
  subagentModelJson: userPreferences.subagentModelJson,
  favoriteModelsJson: userPreferences.favoriteModelsJson,
  telemetryOptIn: userPreferences.telemetryOptIn,
};

function profileResponse(
  user: AuthUser,
  prefs: Pick<typeof userPreferences.$inferSelect, keyof typeof preferenceFields> | null,
) {
  return {
    user,
    timezone: prefs?.timezone ?? "UTC",
    language: prefs?.language ?? "en",
    lastUsedModel: prefs?.lastUsedModelJson ?? null,
    subagentModel: prefs?.subagentModelJson ?? null,
    favoriteModels: Array.isArray(prefs?.favoriteModelsJson) ? prefs.favoriteModelsJson : [],
    telemetryOptIn: Boolean(prefs?.telemetryOptIn),
  };
}

meRoutes.get("/api/me", async (c) => {
  const user = await requireUser(c);
  const orgIds = db.select({ id: members.organizationId }).from(members).where(eq(members.userId, user.id));
  // Setup counts personal and joined-organization chat credentials only.
  const chatModels = db.select({ id: providerCredentials.id }).from(providerCredentials).where(and(
    eq(providerCredentials.capability, "chat"),
    or(eq(providerCredentials.userId, user.id), inArray(providerCredentials.orgId, orgIds)),
  ));
  const [profile] = await db
    .select({
      user: userFields,
      prefs: preferenceFields,
      hasAnyOrg: exists(orgIds),
      hasAnyModel: exists(chatModels),
    })
    .from(users)
    .leftJoin(userPreferences, eq(userPreferences.userId, users.id))
    .where(eq(users.id, user.id))
    .limit(1);
  if (!profile) throw new ApiHttpError(401, "unauthorized", "User not found");
  const { prefs, hasAnyOrg, hasAnyModel } = profile;
  const hasSelectedFreeModel =
    isSystemFreeModelEnabled(prefs?.lastUsedModelJson?.credentialId) &&
    isSystemFreeCredentialId(prefs?.lastUsedModelJson?.credentialId);
  return c.json({
    ...profileResponse(profile.user, prefs),
    hasAnyModel,
    hasAnyOrg,
    needsSetup: !hasAnyModel && !hasAnyOrg && !hasSelectedFreeModel,
    serverFingerprint: await getServerFingerprint(),
  });
});

meRoutes.patch("/api/me", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, patchMeSchema);
  const validateChatModelCredential = async (
    credentialId: string,
    label: string,
  ): Promise<{ status: 404 | 400 | 403; code: string; message: string } | null> => {
    const [cred] = await db
      .select({
        id: providerCredentials.id,
        userId: providerCredentials.userId,
        orgId: providerCredentials.orgId,
        capability: providerCredentials.capability,
      })
      .from(providerCredentials)
      .where(eq(providerCredentials.id, credentialId))
      .limit(1);
    if (!cred) {
      return { status: 404, code: "not_found", message: `${label} credential not found` };
    }
    if (cred.capability !== "chat") {
      return {
        status: 400,
        code: "capability_mismatch",
        message: `${label} credential capability is ${cred.capability}, expected chat`,
      };
    }
    if (!(await canAccessModelCredential(user.id, cred))) {
      return { status: 403, code: "forbidden", message: `${label} credential not accessible` };
    }
    return null;
  };
  if (body.subagentModel !== undefined && body.subagentModel !== null) {
    const err = await validateChatModelCredential(
      body.subagentModel.credentialId,
      "Subagent model",
    );
    if (err) {
      throw new ApiHttpError(err.status, err.code, err.message);
    }
  }
  if (body.lastUsedModel) {
    const err = await validateChatModelCredential(
      body.lastUsedModel.credentialId,
      "Model",
    );
    if (err) {
      throw new ApiHttpError(err.status, err.code, err.message);
    }
  }
  const dedupedFavorites =
    body.favoriteModels !== undefined
      ? [...new Set(body.favoriteModels.map((item) => item.trim()).filter(Boolean))]
      : undefined;
  const update: Record<string, unknown> = { updatedAt: new Date() };
  if (body.timezone) update.timezone = body.timezone;
  if (body.language) update.language = body.language;
  if (body.lastUsedModel) update.lastUsedModelJson = body.lastUsedModel;
  if (body.subagentModel !== undefined) update.subagentModelJson = body.subagentModel;
  if (dedupedFavorites !== undefined) update.favoriteModelsJson = dedupedFavorites;
  if (body.telemetryOptIn !== undefined) update.telemetryOptIn = body.telemetryOptIn;
  const [userRow] = body.name
    ? await db.update(users).set({ name: body.name, updatedAt: new Date() }).where(eq(users.id, user.id)).returning(userFields)
    : await db.select(userFields).from(users).where(eq(users.id, user.id)).limit(1);
  const [prefs] = await db
    .insert(userPreferences)
    .values({
      userId: user.id,
      timezone: body.timezone ?? "UTC",
      language: body.language ?? "en",
      lastUsedModelJson: body.lastUsedModel ?? null,
      subagentModelJson: body.subagentModel ?? null,
      favoriteModelsJson: dedupedFavorites ?? [],
      telemetryOptIn: body.telemetryOptIn ?? false,
    })
    .onConflictDoUpdate({
      target: userPreferences.userId,
      set: update,
    })
    .returning(preferenceFields);
  if (body.timezone) {
    await resyncDreamForUserTimezone(user.id, body.timezone).catch((err) => {
      console.warn(`[me] dream timezone resync failed user=${user.id}`, err);
    });
  }
  return c.json(profileResponse(userRow ?? user, prefs!));
});

meRoutes.get("/api/me/memory", async (c) => {
  const user = await requireUser(c);
  const [docs, versions] = await Promise.all([getMemoryDocuments(user.id), listMemoryVersions(user.id)]);
  return c.json({
    soul: { content: docs.soul.content, version: docs.soul.version },
    memory: { content: docs.memory.content, version: docs.memory.version },
    versions,
  });
});

meRoutes.put("/api/me/memory/soul", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, memoryPutSchema);
  const updated = await updateMemoryDocument({
    userId: user.id,
    docKey: "SOUL.md",
    content: body.content,
    createdBy: "user",
  });
  return c.json({ ok: true, content: updated.content, version: updated.version });
});

meRoutes.put("/api/me/memory/memory", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, memoryPutSchema);
  const updated = await updateMemoryDocument({
    userId: user.id,
    docKey: "MEMORY.md",
    content: body.content,
    createdBy: "user",
  });
  return c.json({ ok: true, content: updated.content, version: updated.version });
});

meRoutes.post("/api/me/memory/rollback", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, rollbackSchema);
  const docKey = body.doc === "soul" ? "SOUL.md" : "MEMORY.md";
  const updated = await rollbackMemoryDocument({
    userId: user.id,
    docKey,
    version: body.version,
  });
  if (!updated) {
    return c.json(
      { error: { code: "not_found", message: "Memory version not found" } },
      404,
    );
  }
  return c.json({
    ok: true,
    doc: body.doc,
    content: updated.content,
    version: updated.version,
  });
});

meRoutes.delete("/api/me", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, deleteMeSchema);
  const [userRow] = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, user.id))
    .limit(1);
  if (!userRow) {
    throw new ApiHttpError(401, "unauthorized", "User not found");
  }
  if (body.confirmEmail.trim().toLowerCase() !== userRow.email.trim().toLowerCase()) {
    return c.json(
      {
        error: {
          code: "validation_error",
          message: "Confirmation email does not match your account email.",
        },
      },
      400,
    );
  }

  // Refuse deletion while the user is the sole owner of any organization (single GROUP BY query).
  const ownedMemberships = await db
    .select({
      orgId: members.organizationId,
      orgName: organizations.name,
    })
    .from(members)
    .innerJoin(organizations, eq(organizations.id, members.organizationId))
    .where(and(eq(members.userId, user.id), eq(members.role, "owner")));
  if (ownedMemberships.length > 0) {
    const ownedOrgIds = ownedMemberships.map((m) => m.orgId);
    const ownerCounts = await db
      .select({
        orgId: members.organizationId,
        count: sql<number>`count(*)::int`,
      })
      .from(members)
      .where(
        and(
          inArray(members.organizationId, ownedOrgIds),
          eq(members.role, "owner"),
        ),
      )
      .groupBy(members.organizationId);
    const soleIds = new Set(
      ownerCounts.filter((r) => Number(r.count) <= 1).map((r) => r.orgId),
    );
    const soleOwnedNames = ownedMemberships
      .filter((m) => soleIds.has(m.orgId))
      .map((m) => m.orgName);
    if (soleOwnedNames.length > 0) {
      return c.json(
        {
          error: {
            code: "conflict",
            message: `Transfer ownership or delete organization(s) first: ${soleOwnedNames.join(", ")}`,
          },
        },
        409,
      );
    }
  }

  // Refuse deletion while the user still owns active devices or non-default workspaces.
  const [userDevices, personalWorkspaces] = await Promise.all([
    db
      .select({ id: devices.id, name: devices.name, revokedAt: devices.revokedAt })
      .from(devices)
      .where(eq(devices.ownerUserId, user.id)),
    db
      .select({
        id: workspaces.id,
        name: workspaces.name,
        storagePrefix: workspaces.storagePrefix,
      })
      .from(workspaces)
      .where(eq(workspaces.ownerUserId, user.id)),
  ]);
  const defaultPrefix = defaultWorkspacePrefix(user.id);
  const activeDevices = userDevices
    .filter((d) => d.revokedAt === null)
    .map((d) => ({ id: d.id, name: d.name }));
  const nonDefaultWorkspaces = personalWorkspaces
    .filter((ws) => ws.storagePrefix !== defaultPrefix)
    .map((ws) => ({ id: ws.id, name: ws.name }));
  if (activeDevices.length > 0 || nonDefaultWorkspaces.length > 0) {
    const parts: string[] = [];
    if (activeDevices.length > 0) {
      parts.push(`device(s): ${activeDevices.map((d) => d.name).join(", ")}`);
    }
    if (nonDefaultWorkspaces.length > 0) {
      parts.push(`workspace(s): ${nonDefaultWorkspaces.map((w) => w.name).join(", ")}`);
    }
    return c.json(
      {
        error: {
          code: "conflict",
          message: `Transfer ownership or delete the following first: ${parts.join("; ")}`,
          details: { devices: activeDevices, workspaces: nonDefaultWorkspaces },
        },
      },
      409,
    );
  }

  // Gather remaining personal resources to clean up before cascading DB deletion.
  const [personalChannels, activeRuns] = await Promise.all([
    db
      .select({ id: channelConnections.id })
      .from(channelConnections)
      .where(
        and(
          eq(channelConnections.userId, user.id),
          isNull(channelConnections.orgId),
        ),
      ),
    db
      .select({ id: agentRuns.id })
      .from(agentRuns)
      .where(
        and(
          eq(agentRuns.userId, user.id),
          inArray(agentRuns.status, ["queued", "running", "waiting_approval"]),
        ),
      ),
  ]);

  await Promise.allSettled([
    ...activeRuns.map((run) => cancelRun(run.id)),
    ...personalChannels.map((ch) => channelManager.stopConnection(ch.id)),
    evictSandboxesForUser(user.id),
  ]);
  for (const dev of userDevices) {
    closeDeviceConnection(dev.id, 4001, "account_deleted");
  }

  // Folder grants cascade with the owner. Collect their IDs and archive
  // prefixes now so we can retire recipients and remove the caches afterwards.
  const owned = new Map(personalWorkspaces.map(ws => [ws.id, ws.storagePrefix]));
  const folders = await withRedisLock(homeLock(user.id), () => withWorkspaceMutation(user.id, async () => {
    const sources = owned.size ? await db.select().from(sharedFolders)
      .where(inArray(sharedFolders.workspaceId, [...owned.keys()])) : [];
    await db.delete(users).where(eq(users.id, user.id));
    return sources;
  }), { renew: true, waitMs: 180_000 });

  for (const { id, workspaceId, path } of folders) {
    const prefix = owned.get(workspaceId);
    if (!prefix) continue;
    await evictSandboxesForWorkspace(id).catch(error => console.warn("[account] folder retirement failed", error));
    await deleteWorkspaceArchiveCache(prefix + "/" + path, workspaceStorage)
      .catch(error => console.warn("[account] folder cache cleanup failed", error));
  }

  // Best-effort cleanup of personal workspace / user objects in S3/R2.
  const prefixes = new Set<string>([
    homePrefix(user.id),
    `users/${user.id}/`,
    ...personalWorkspaces
      .map((ws) => ws.storagePrefix.replace(/\/+$/, "") + "/")
      .filter((p) => p.length > 1),
  ]);
  for (const ws of personalWorkspaces) {
    await deleteWorkspaceArchiveCache(ws.storagePrefix, workspaceStorage)
      .catch(error => console.warn("[account] workspace cache cleanup failed", error));
  }
  for (const prefix of prefixes) {
    try {
      const removed = await purgeStoragePrefix(prefix);
      if (removed.failed) console.warn("[account] file cleanup incomplete", removed.failed);
    } catch (error) {
      console.warn("[account] unable to clean up files after deletion", error);
    }
  }

  c.header(
    "Set-Cookie",
    "better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax",
    { append: true },
  );
  c.header(
    "Set-Cookie",
    "__Secure-better-auth.session_token=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    { append: true },
  );
  return c.json({ ok: true });
});

/* ── Account password management (reuses better-auth setPassword/changePassword) ── */

export const ACCOUNT_MIN_PASSWORD_LENGTH = 8;
export const ACCOUNT_MAX_PASSWORD_LENGTH = 128;

const accountPasswordBodySchema = z
  .object({
    newPassword: z.string(),
    currentPassword: z.string().optional(),
    revokeOtherSessions: z.boolean().optional(),
  })
  .strict();

function getTrustedAccountOrigins(): Set<string> {
  const origins = new Set<string>();
  for (const raw of [config.publicBaseUrl, config.desktopServerUrl]) {
    try {
      origins.add(new URL(raw).origin);
    } catch {
      // Ignore malformed env values here; auth/index.ts validates at boot.
    }
  }
  return origins;
}

export function isTrustedAccountMutationRequest(headers: Headers): boolean {
  const secFetchSite = headers.get("sec-fetch-site")?.trim().toLowerCase();
  if (secFetchSite === "cross-site") return false;
  const origin = headers.get("origin")?.trim();
  if (!origin) return true;
  let parsedOrigin: string;
  try {
    parsedOrigin = new URL(origin).origin;
  } catch {
    return false;
  }
  return getTrustedAccountOrigins().has(parsedOrigin);
}

function mapBetterAuthPasswordError(error: unknown): ApiHttpError | null {
  if (!(error instanceof APIError)) return null;
  const body = (error.body ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof body.code === "string" ? body.code : "";
  if (code === "INVALID_PASSWORD") {
    return new ApiHttpError(400, "invalid_password", "Current password is incorrect.");
  }
  if (code === "PASSWORD_TOO_SHORT") {
    return new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      `Password must be at least ${ACCOUNT_MIN_PASSWORD_LENGTH} characters.`,
    );
  }
  if (code === "PASSWORD_TOO_LONG") {
    return new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      `Password must be at most ${ACCOUNT_MAX_PASSWORD_LENGTH} characters.`,
    );
  }
  if (code === "PASSWORD_ALREADY_SET") {
    return new ApiHttpError(
      409,
      ErrorCodes.CONFLICT,
      "A password is already set. Provide your current password to change it.",
    );
  }
  if (code === "CREDENTIAL_ACCOUNT_NOT_FOUND") {
    return new ApiHttpError(
      409,
      ErrorCodes.CONFLICT,
      "No password is set yet. Refresh and use Set password.",
    );
  }
  if (error.status === "UNAUTHORIZED" || error.statusCode === 401) {
    return new ApiHttpError(401, ErrorCodes.UNAUTHORIZED, "Authentication required");
  }
  return new ApiHttpError(
    error.statusCode >= 400 && error.statusCode < 500 ? error.statusCode : 400,
    ErrorCodes.VALIDATION_ERROR,
    typeof body.message === "string" && body.message.trim()
      ? body.message
      : "Unable to update password.",
  );
}

async function getUserAccountPasswordStatus(userId: string): Promise<{
  hasPassword: boolean;
  providers: string[];
}> {
  const rows = await db
    .select({
      providerId: accounts.providerId,
      password: accounts.password,
    })
    .from(accounts)
    .where(eq(accounts.userId, userId));
  const providers = [...new Set(rows.map((row) => row.providerId))];
  const hasPassword = rows.some(
    (row) =>
      row.providerId === "credential" &&
      typeof row.password === "string" &&
      row.password.length > 0,
  );
  return { hasPassword, providers };
}

meRoutes.get("/api/account/password-status", async (c) => {
  const user = await requireUser(c);
  const { hasPassword, providers } = await getUserAccountPasswordStatus(user.id);
  return c.json({
    hasPassword,
    providers,
    minPasswordLength: ACCOUNT_MIN_PASSWORD_LENGTH,
    maxPasswordLength: ACCOUNT_MAX_PASSWORD_LENGTH,
  });
});

meRoutes.post("/api/account/password", async (c) => {
  if (!isTrustedAccountMutationRequest(c.req.raw.headers)) {
    throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Cross-origin password change rejected");
  }
  // Strictly require an interactive cookie session (PAT bearer tokens cannot change/set passwords).
  const session = await auth.api
    .getSession({ headers: c.req.raw.headers })
    .catch(() => null);
  if (!session?.user) {
    throw new ApiHttpError(401, ErrorCodes.UNAUTHORIZED, "Active session required");
  }

  const body = await parseJsonBody(c, accountPasswordBodySchema);
  if (body.newPassword.length < ACCOUNT_MIN_PASSWORD_LENGTH) {
    throw new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      `Password must be at least ${ACCOUNT_MIN_PASSWORD_LENGTH} characters.`,
    );
  }
  if (body.newPassword.length > ACCOUNT_MAX_PASSWORD_LENGTH) {
    throw new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      `Password must be at most ${ACCOUNT_MAX_PASSWORD_LENGTH} characters.`,
    );
  }

  const { hasPassword } = await getUserAccountPasswordStatus(session.user.id);
  try {
    if (!hasPassword) {
      await auth.api.setPassword({
        body: { newPassword: body.newPassword },
        headers: c.req.raw.headers,
      });
      return c.json({ ok: true, action: "set" as const, hasPassword: true });
    }

    if (!body.currentPassword) {
      throw new ApiHttpError(
        400,
        ErrorCodes.VALIDATION_ERROR,
        "Current password is required to change your password.",
      );
    }
    if (body.currentPassword.length > ACCOUNT_MAX_PASSWORD_LENGTH) {
      throw new ApiHttpError(
        400,
        ErrorCodes.VALIDATION_ERROR,
        `Current password must be at most ${ACCOUNT_MAX_PASSWORD_LENGTH} characters.`,
      );
    }

    const result = await auth.api.changePassword({
      body: {
        currentPassword: body.currentPassword,
        newPassword: body.newPassword,
        ...(body.revokeOtherSessions !== undefined
          ? { revokeOtherSessions: body.revokeOtherSessions }
          : {}),
      },
      headers: c.req.raw.headers,
      returnHeaders: true,
    });
    const setCookies =
      typeof result.headers?.getSetCookie === "function"
        ? result.headers.getSetCookie()
        : [];
    if (setCookies.length > 0) {
      for (const cookie of setCookies) {
        c.header("Set-Cookie", cookie, { append: true });
      }
    } else {
      const single = result.headers?.get("set-cookie");
      if (single) c.header("Set-Cookie", single, { append: true });
    }
    return c.json({ ok: true, action: "changed" as const, hasPassword: true });
  } catch (error) {
    if (error instanceof ApiHttpError) throw error;
    const mapped = mapBetterAuthPasswordError(error);
    if (mapped) throw mapped;
    throw error;
  }
});
