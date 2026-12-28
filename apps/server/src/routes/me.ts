import { Hono } from "hono";
import { and, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import { ModelRefSchema } from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  agentRuns,
  channelConnections,
  devices,
  members,
  organizations,
  providerCredentials,
  userPreferences,
  users,
  workspaces,
} from "../db/schema.js";
import { cancelRun } from "../agent/runtime.js";
import { evictSandboxesForUser } from "../agent/sandbox-registry.js";
import { channelManager } from "../channels/manager.js";
import { closeDeviceConnection } from "../mcp/device-gateway.js";
import { workspaceStorage } from "../storage/index.js";
import { canAccessModelCredential } from "../security/access.js";
import { getServerFingerprint } from "../security/server-identity.js";
import {
  getMemoryDocuments,
  rollbackMemoryDocument,
  updateMemoryDocument,
} from "../memory/service.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const meRoutes = new Hono();

const patchMeSchema = z.object({
  timezone: z.string().min(1).max(100).optional(),
  lastUsedModel: ModelRefSchema.optional(),
  subagentModel: ModelRefSchema.nullable().optional(),
  favoriteModels: z.array(z.string().min(1).max(300)).max(50).optional(),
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

async function hasAnyAccessibleChatModel(userId: string): Promise<boolean> {
  const memberRows = await db
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  const orgIds = memberRows.map((row) => row.orgId);
  const conditions = [
    eq(providerCredentials.userId, userId),
    ...(orgIds.length > 0 ? [inArray(providerCredentials.orgId, orgIds)] : []),
  ];
  const rows = await db
    .select({ id: providerCredentials.id })
    .from(providerCredentials)
    .where(and(eq(providerCredentials.capability, "chat"), or(...conditions)))
    .limit(1);
  return rows.length > 0;
}

meRoutes.get("/api/me", async (c) => {
  try {
    const user = await requireUser(c);
    const [userRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    if (!userRow) {
      return c.json({ error: { code: "unauthorized", message: "User not found" } }, 401);
    }
    const [prefs] = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, user.id))
      .limit(1);
    const memberRows = await db
      .select({ orgId: members.organizationId })
      .from(members)
      .where(eq(members.userId, user.id));
    const hasAnyOrg = memberRows.length > 0;
    const hasAnyModel = await hasAnyAccessibleChatModel(user.id);
    return c.json({
      user: {
        id: userRow.id,
        email: userRow.email,
        name: userRow.name,
        image: userRow.image,
      },
      timezone: prefs?.timezone ?? "UTC",
      language: prefs?.language ?? "en",
      lastUsedModel: prefs?.lastUsedModelJson ?? null,
      subagentModel: prefs?.subagentModelJson ?? null,
      favoriteModels: Array.isArray(prefs?.favoriteModelsJson)
        ? prefs.favoriteModelsJson
        : [],
      hasAnyModel,
      hasAnyOrg,
      needsSetup: !hasAnyModel && !hasAnyOrg,
      serverFingerprint: await getServerFingerprint(),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

meRoutes.patch("/api/me", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, patchMeSchema);
    if (body.name) {
      await db
        .update(users)
        .set({ name: body.name, updatedAt: new Date() })
        .where(eq(users.id, user.id));
    }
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
        return c.json({ error: { code: err.code, message: err.message } }, err.status);
      }
    }
    if (body.lastUsedModel) {
      const err = await validateChatModelCredential(
        body.lastUsedModel.credentialId,
        "Model",
      );
      if (err) {
        return c.json({ error: { code: err.code, message: err.message } }, err.status);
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
    await db
      .insert(userPreferences)
      .values({
        userId: user.id,
        timezone: body.timezone ?? "UTC",
        language: body.language ?? "en",
        lastUsedModelJson: body.lastUsedModel ?? null,
        subagentModelJson: body.subagentModel ?? null,
        favoriteModelsJson: dedupedFavorites ?? [],
      })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: update,
      });
    const [prefs] = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, user.id))
      .limit(1);
    const [userRow] = await db
      .select()
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    return c.json({
      user: userRow
        ? { id: userRow.id, email: userRow.email, name: userRow.name, image: userRow.image }
        : user,
      timezone: prefs?.timezone ?? "UTC",
      language: prefs?.language ?? "en",
      lastUsedModel: prefs?.lastUsedModelJson ?? null,
      subagentModel: prefs?.subagentModelJson ?? null,
      favoriteModels: Array.isArray(prefs?.favoriteModelsJson)
        ? prefs.favoriteModelsJson
        : [],
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

meRoutes.get("/api/me/memory", async (c) => {
  try {
    const user = await requireUser(c);
    const docs = await getMemoryDocuments(user.id);
    return c.json({
      soul: { content: docs.soul.content, version: docs.soul.version },
      memory: { content: docs.memory.content, version: docs.memory.version },
      versions: docs.versions.map((row) => ({
        id: row.id,
        docKey: row.docKey,
        version: row.version,
        createdBy: row.createdBy,
        createdAt: row.createdAt,
      })),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

meRoutes.put("/api/me/memory/soul", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, memoryPutSchema);
    const updated = await updateMemoryDocument({
      userId: user.id,
      docKey: "SOUL.md",
      content: body.content,
      createdBy: "user",
    });
    return c.json({ ok: true, content: updated.content, version: updated.version });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

meRoutes.put("/api/me/memory/memory", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, memoryPutSchema);
    const updated = await updateMemoryDocument({
      userId: user.id,
      docKey: "MEMORY.md",
      content: body.content,
      createdBy: "user",
    });
    return c.json({ ok: true, content: updated.content, version: updated.version });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

meRoutes.post("/api/me/memory/rollback", async (c) => {
  try {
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
  } catch (error) {
    return handleRouteError(c, error);
  }
});

meRoutes.delete("/api/me", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, deleteMeSchema);
    const [userRow] = await db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    if (!userRow) {
      return c.json({ error: { code: "unauthorized", message: "User not found" } }, 401);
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

    // Refuse deletion while the user is the sole owner of any organization.
    const ownedMemberships = await db
      .select({
        orgId: members.organizationId,
        orgName: organizations.name,
      })
      .from(members)
      .innerJoin(organizations, eq(organizations.id, members.organizationId))
      .where(and(eq(members.userId, user.id), eq(members.role, "owner")));
    if (ownedMemberships.length > 0) {
      const soleOwnedNames: string[] = [];
      for (const membership of ownedMemberships) {
        const owners = await db
          .select({ userId: members.userId })
          .from(members)
          .where(
            and(
              eq(members.organizationId, membership.orgId),
              eq(members.role, "owner"),
            ),
          );
        if (owners.length <= 1) {
          soleOwnedNames.push(membership.orgName);
        }
      }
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

    // Gather personal resources to clean up before cascading DB deletion.
    const [userDevices, personalChannels, activeRuns, personalWorkspaces] =
      await Promise.all([
        db
          .select({ id: devices.id })
          .from(devices)
          .where(eq(devices.ownerUserId, user.id)),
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
        db
          .select({ storagePrefix: workspaces.storagePrefix })
          .from(workspaces)
          .where(
            and(
              eq(workspaces.ownerUserId, user.id),
              isNull(workspaces.orgId),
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

    await db.delete(users).where(eq(users.id, user.id));

    // Best-effort cleanup of personal workspace / user objects in S3/R2.
    const prefixes = new Set<string>([
      `users/${user.id}/`,
      ...personalWorkspaces
        .map((ws) => ws.storagePrefix.replace(/\/+$/, "") + "/")
        .filter((p) => p.length > 1),
    ]);
    for (const prefix of prefixes) {
      try {
        const objects = await workspaceStorage.list(prefix, { limit: 1000 });
        await Promise.allSettled(
          objects.map((obj) => workspaceStorage.delete(obj.key)),
        );
      } catch {
        // Object cleanup is best-effort after account deletion succeeds.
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
  } catch (error) {
    return handleRouteError(c, error);
  }
});
