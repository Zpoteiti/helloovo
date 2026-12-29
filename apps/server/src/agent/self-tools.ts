import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  DreamConfigSchema,
  HeartbeatConfigSchema,
  ModelCapabilitySchema,
  PermissionModeSchema,
  ProviderKindSchema,
  ReasoningTierSchema,
  findProviderPresetForCredential,
} from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  automationJobs,
  channelConnections,
  channelConversationBindings,
  devices,
  invitations,
  mcpServers,
  members,
  modelEndpoints,
  orgGroups,
  organizations,
  providerCredentials,
  resourceShares,
  userPreferences,
  users,
  workspaces,
} from "../db/schema.js";
import { encryptAtRest, generateOpaqueCode } from "../lib/crypto.js";
import { assertSafeHttpsCredentialUrl } from "../lib/safe-fetch.js";
import { wechatQrManager } from "../channels/adapters/wechat-ilink.js";
import { requiredCredentialsForKind } from "../channels/types.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import {
  callDeviceTool,
  createAmbiguousDeviceError,
  getOnlineDeviceSnapshot,
  isDeviceOnline,
  refreshDeviceLocalMcpTools,
  resolveConnectedDevice,
  unwrapMcpJsonResult,
  updateLiveDeviceName,
} from "../mcp/device-gateway.js";
import { registerDeviceOAuthRelayState, startMcpOAuth } from "../mcp/oauth.js";
import { findCatalogEntry } from "../models/catalog.js";
import { parseReasoningLevelsJson } from "../models/connection-test.js";
import { scoreToolSearchMatch } from "./tool-search.js";
import {
  readConversation,
  searchConversations,
} from "./conversation-search.js";
import {
  syncCronSchedule,
  syncDreamSchedule,
  syncHeartbeatSchedule,
  unscheduleCron,
} from "../scheduler/boss.js";
import {
  CRON_SELF_TOOL_UPDATABLE_FIELDS,
  buildCronConfigJsonWithCancelCondition,
  buildCronUpdatePatch,
  computeNextCronRun,
  decorateCronJobForModel,
  decorateCronJobsForModel,
  normalizeTimezone,
  parseCronExpression,
} from "../scheduler/automation-helpers.js";
import {
  assertResourceAccess,
  canAccessModelCredential,
  canManageResourceShares,
  getOrgRole,
  listAccessibleDeviceIds,
  listAccessibleWorkspacesForUser,
  listResourceSharesDetailed,
  replaceResourceSharesInTx,
  requireOrgAdminRole,
  validateResourceShareTargets,
} from "../security/access.js";
import { isGlobalProviderCredential } from "../models/system-free.js";
import { workspaceStorage } from "../storage/index.js";
import {
  deleteWorkspaceArchiveCache,
} from "../agent/workspace-archive-cache.js";
import { evictSandboxesForWorkspace } from "./sandbox-registry.js";
import { resolveSandboxMountPlans } from "./sandbox-sync.js";
import {
  getOrCreateDefaultWorkspace,
  isDefaultWorkspace,
} from "../workspaces/default.js";
import {
  ResourceRoleSchema,
  ShareTargetTypeSchema,
} from "@helloovo/shared";

export interface SelfConfigToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

interface SelfToolContext {
  userId: string;
  secretValues?: Record<string, string>;
  isGroupChannel?: boolean;
}

interface SelfToolSpec<TSchema extends z.ZodTypeAny = z.ZodTypeAny> {
  name: string;
  description: string;
  schema: TSchema;
  /** Enforce org owner/admin on `args.orgId` after Zod validation. */
  requireOrgAdmin?: boolean;
  run: (ctx: SelfToolContext, args: z.output<TSchema>) => Promise<unknown>;
}

const EMPTY_SCHEMA = z.object({}).strict();
const ORG_MANAGEABLE_CHANNEL_KINDS = ["telegram", "discord", "slack", "wecom"] as const;
type OrgManageableChannelKind = (typeof ORG_MANAGEABLE_CHANNEL_KINDS)[number];
const OrgManageableChannelKindSchema = z.enum(ORG_MANAGEABLE_CHANNEL_KINDS);

function isOrgManageableChannelKind(kind: string): kind is OrgManageableChannelKind {
  return (ORG_MANAGEABLE_CHANNEL_KINDS as readonly string[]).includes(kind);
}

function toToolInputSchema(schema: z.ZodTypeAny): Record<string, unknown> {
  const json = z.toJSONSchema(schema, { io: "input" }) as Record<string, unknown>;
  delete json.$schema;
  return json;
}

function defineSelfTool<TSchema extends z.ZodTypeAny>(
  spec: SelfToolSpec<TSchema>,
): SelfToolSpec<z.ZodTypeAny> {
  return spec as unknown as SelfToolSpec<z.ZodTypeAny>;
}

function fail(code: string, message: string) {
  return { ok: false, error: { code, message } };
}

async function loadChannelManager() {
  // Lazy import breaks the circular module graph: ingress -> runtime -> self-tools -> manager.
  return (await import("../channels/manager.js")).channelManager;
}

async function listUserOrgIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  return rows.map((row) => row.orgId);
}

async function requireOwnedOrOrgAdmin(
  userId: string,
  ownerUserId: string | null,
  orgId: string | null,
  message: string,
): Promise<{ ok: true } | ReturnType<typeof fail>> {
  if (ownerUserId === userId) return { ok: true };
  if (orgId && (await requireOrgAdminRole(userId, orgId))) return { ok: true };
  return fail("forbidden", message);
}

async function requireOptionalOrgAdmin(
  userId: string,
  orgId?: string,
): Promise<{ ok: true } | ReturnType<typeof fail>> {
  if (!orgId) return { ok: true };
  if (await requireOrgAdminRole(userId, orgId)) return { ok: true };
  return fail("forbidden", "Organization owner/admin role required");
}

function validateModelReasoning(
  modelId: string,
  requested?: z.infer<typeof ReasoningTierSchema>,
  options?: {
    isCustom?: boolean;
    endpointReasoningLevels?: readonly Exclude<z.infer<typeof ReasoningTierSchema>, "provider-default">[] | null;
  },
):
  | { ok: true; reasoning: z.infer<typeof ReasoningTierSchema> }
  | ReturnType<typeof fail> {
  const reasoning = requested ?? "provider-default";
  if (reasoning === "provider-default") return { ok: true, reasoning };
  if (options?.endpointReasoningLevels && options.endpointReasoningLevels.length > 0) {
    if (!options.endpointReasoningLevels.includes(reasoning)) {
      return fail(
        "validation_error",
        `Reasoning "${reasoning}" not supported by ${modelId}. Allowed: ${options.endpointReasoningLevels.join(", ")}`,
      );
    }
    return { ok: true, reasoning };
  }
  if (options?.isCustom) {
    return fail(
      "validation_error",
      `Reasoning "${reasoning}" is not configured for custom model ${modelId}. Allowed: provider-default`,
    );
  }
  const allowed = findCatalogEntry(modelId)?.reasoningLevels ?? [];
  if (allowed.length > 0 && !allowed.includes(reasoning)) {
    return fail(
      "validation_error",
      `Reasoning "${reasoning}" not supported by ${modelId}. Allowed: ${allowed.join(", ")}`,
    );
  }
  return { ok: true, reasoning };
}

async function resolveAccessibleChatModelRef(
  userId: string,
  credentialId: string,
  modelId: string,
  requestedReasoning?: z.infer<typeof ReasoningTierSchema>,
) {
  const [cred] = await db
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.id, credentialId))
    .limit(1);
  if (!cred) return fail("not_found", "Credential not found");
  if (cred.capability !== "chat") {
    return fail("capability_mismatch", `Credential capability is ${cred.capability}, expected chat`);
  }
  if (!(await canAccessModelCredential(userId, cred))) {
    return fail("forbidden", "Credential is not accessible");
  }
  const isCustom = Boolean(
    findProviderPresetForCredential(cred.provider, cred.baseUrl)?.isCustom,
  );
  const [ep] = await db
    .select({ reasoningLevelsJson: modelEndpoints.reasoningLevelsJson })
    .from(modelEndpoints)
    .where(
      and(
        eq(modelEndpoints.credentialId, cred.id),
        eq(modelEndpoints.modelId, modelId),
      ),
    )
    .limit(1);
  const reasoningRes = validateModelReasoning(modelId, requestedReasoning, {
    isCustom,
    endpointReasoningLevels: parseReasoningLevelsJson(ep?.reasoningLevelsJson),
  });
  if (!reasoningRes.ok) return reasoningRes;
  return {
    ok: true as const,
    ref: {
      credentialId: cred.id,
      modelId,
      reasoning: (reasoningRes as { ok: true; reasoning: z.infer<typeof ReasoningTierSchema> }).reasoning,
    },
  };
}

function slugifyOrg(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "org"}-${generateOpaqueCode(6).toLowerCase()}`;
}

function mergeDeviceMcpPayload(
  body: {
    name: string;
    transport: "stdio" | "http" | "sse";
    command?: string;
    args?: string[];
    cwd?: string;
    env?: Record<string, string>;
    url?: string;
    headers?: Record<string, string>;
    oauth?: boolean;
    disabled?: boolean;
    secretKeys?: string[];
  },
  secretValues?: Record<string, string>,
): Record<string, unknown> {
  const mergedEnv = { ...(body.env ?? {}) };
  const mergedHeaders = { ...(body.headers ?? {}) };
  if (secretValues && body.secretKeys) {
    for (const key of body.secretKeys) {
      const val = secretValues[key];
      if (typeof val !== "string" || !val) continue;
      if (body.transport === "stdio") mergedEnv[key] = val;
      else mergedHeaders[key] = val;
    }
  }
  return {
    name: body.name,
    transport: body.transport,
    ...(body.command ? { command: body.command } : {}),
    ...(body.args ? { args: body.args } : {}),
    ...(body.cwd ? { cwd: body.cwd } : {}),
    ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    ...(body.url ? { url: body.url } : {}),
    ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
    ...(body.oauth !== undefined ? { oauth: body.oauth } : {}),
    ...(body.disabled !== undefined ? { disabled: body.disabled } : {}),
  };
}

async function resolveOwnedOnlineDevice(
  userId: string,
  targetDevice: string,
): Promise<{ ok: true; deviceId: string; deviceName: string } | { ok: false; code: string; message: string }> {
  const allowedDeviceIds = await listAccessibleDeviceIds(userId);
  const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, userId);
  if (resolved.status === "ambiguous") {
    return {
      ok: false,
      code: "device_ambiguous",
      message: createAmbiguousDeviceError(targetDevice, resolved.candidates).message,
    };
  }
  if (resolved.status !== "ok") {
    return {
      ok: false,
      code: "device_offline",
      message: `Device "${targetDevice}" is offline or not accessible`,
    };
  }
  const conn = getOnlineDeviceSnapshot(resolved.device.deviceId);
  if (!conn || conn.userId !== userId) {
    return {
      ok: false,
      code: "forbidden",
      message: "Only the device owner may inspect or modify local MCP servers",
    };
  }
  return { ok: true, deviceId: resolved.device.deviceId, deviceName: resolved.device.name };
}

const LOCAL_MCP_BASE_SHAPE = {
  command: z.string().min(1).optional().describe("Executable for local stdio MCP (e.g. 'uvx', 'npx', 'python3'). Requires targetDevice."),
  args: z.array(z.string()).optional().describe("Arguments for local stdio MCP command."),
  cwd: z.string().optional().describe("Optional working directory for local stdio MCP."),
  env: z.record(z.string(), z.string()).optional().describe("Non-secret environment variables for local stdio MCP."),
  headers: z.record(z.string(), z.string()).optional().describe("Non-secret headers for local http/sse MCP."),
  oauth: z.boolean().optional().describe("Enable loopback OAuth 2.1 for device-local http/sse MCP."),
  disabled: z.boolean().optional(),
  secretKeys: z.array(z.string()).optional().describe("Optional secret env/header names to collect via secure HITL password modal."),
};

const SELF_TOOL_REGISTRY: readonly SelfToolSpec[] = [
  defineSelfTool({
    name: "ovo_profile_get",
    description:
      "Read the current user's profile preferences (name, timezone, language, lastUsedModel, favoriteModels).",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      const [userRow] = await db
        .select({ id: users.id, name: users.name, email: users.email })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      const [prefs] = await db
        .select()
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);
      return {
        ok: true,
        user: userRow ?? null,
        timezone: prefs?.timezone ?? "UTC",
        language: prefs?.language ?? "en",
        lastUsedModel: prefs?.lastUsedModelJson ?? null,
        subagentModel: prefs?.subagentModelJson ?? null,
        favoriteModels: prefs?.favoriteModelsJson ?? [],
      };
    },
  }),

  defineSelfTool({
    name: "ovo_profile_update",
    description: "Update the user's name, timezone, or language (en/zh).",
    schema: z
      .object({
        name: z.string().trim().min(1).max(120).optional(),
        timezone: z.string().trim().min(1).max(100).optional().describe("IANA timezone, e.g. Asia/Shanghai or UTC."),
        language: z.enum(["en", "zh"]).optional(),
      })
      .strict(),
    run: async ({ userId }, body) => {
      if (body.name) {
        await db
          .update(users)
          .set({ name: body.name, updatedAt: new Date() })
          .where(eq(users.id, userId));
      }
      const update: Record<string, unknown> = { updatedAt: new Date() };
      if (body.timezone) update.timezone = body.timezone;
      if (body.language) update.language = body.language;
      await db
        .insert(userPreferences)
        .values({
          userId,
          timezone: body.timezone ?? "UTC",
          language: body.language ?? "en",
        })
        .onConflictDoUpdate({ target: userPreferences.userId, set: update });
      return { ok: true, updated: body };
    },
  }),

  defineSelfTool({
    name: "ovo_models_list",
    description:
      "List all accessible provider credentials across Personal and joined organizations (no API keys returned), plus lastUsedModel and favoriteModels.",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      const orgIds = await listUserOrgIds(userId);
      const cond = [eq(providerCredentials.userId, userId)];
      if (orgIds.length > 0) cond.push(inArray(providerCredentials.orgId, orgIds));
      const rows = await db
        .select({
          id: providerCredentials.id,
          label: providerCredentials.label,
          provider: providerCredentials.provider,
          capability: providerCredentials.capability,
          baseUrl: providerCredentials.baseUrl,
          modelIds: providerCredentials.modelIdsJson,
          orgId: providerCredentials.orgId,
        })
        .from(providerCredentials)
        .where(or(...cond))
        .orderBy(desc(providerCredentials.createdAt));
      const [prefs] = await db
        .select({
          lastUsedModelJson: userPreferences.lastUsedModelJson,
          subagentModelJson: userPreferences.subagentModelJson,
          favoriteModelsJson: userPreferences.favoriteModelsJson,
        })
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);
      return {
        ok: true,
        credentials: rows,
        lastUsedModel: prefs?.lastUsedModelJson ?? null,
        subagentModel: prefs?.subagentModelJson ?? null,
        favoriteModels: prefs?.favoriteModelsJson ?? [],
      };
    },
  }),

  defineSelfTool({
    name: "ovo_models_update",
    description:
      "Update the user's cross-channel default chat model, default delegate_subagent model (pass null to clear and inherit main model), and/or synced favorite model list ('<credentialId>:<modelId>').",
    schema: z
      .object({
        defaultModel: z
          .object({
            credentialId: z.string().min(1),
            modelId: z.string().trim().min(1),
            reasoning: ReasoningTierSchema.optional(),
          })
          .strict()
          .optional(),
        subagentModel: z
          .union([
            z.null(),
            z
              .object({
                credentialId: z.string().min(1),
                modelId: z.string().trim().min(1),
                reasoning: ReasoningTierSchema.optional(),
              })
              .strict(),
          ])
          .optional(),
        favorites: z
          .array(z.string().trim().min(1).max(300))
          .max(50)
          .optional()
          .describe("Replacement array of '<credentialId>:<modelId>' strings."),
      })
      .strict()
      .refine(
        (v) =>
          v.defaultModel !== undefined ||
          v.subagentModel !== undefined ||
          v.favorites !== undefined,
        { message: "Provide at least one of defaultModel, subagentModel, or favorites." },
      ),
    run: async ({ userId }, body) => {
      const insertVals: typeof userPreferences.$inferInsert = { userId };
      const updateSet: Record<string, unknown> = { updatedAt: new Date() };
      const out: Record<string, unknown> = { ok: true };

      if (body.defaultModel !== undefined) {
        const res = await resolveAccessibleChatModelRef(
          userId,
          body.defaultModel.credentialId,
          body.defaultModel.modelId,
          body.defaultModel.reasoning,
        );
        if (!("ref" in res)) return res;
        insertVals.lastUsedModelJson = res.ref;
        updateSet.lastUsedModelJson = res.ref;
        out.lastUsedModel = res.ref;
      }
      if (body.subagentModel !== undefined) {
        if (body.subagentModel === null) {
          insertVals.subagentModelJson = null;
          updateSet.subagentModelJson = null;
          out.subagentModel = null;
        } else {
          const res = await resolveAccessibleChatModelRef(
            userId,
            body.subagentModel.credentialId,
            body.subagentModel.modelId,
            body.subagentModel.reasoning,
          );
          if (!("ref" in res)) return res;
          insertVals.subagentModelJson = res.ref;
          updateSet.subagentModelJson = res.ref;
          out.subagentModel = res.ref;
        }
      }
      if (body.favorites !== undefined) {
        const deduped = [...new Set(body.favorites)];
        insertVals.favoriteModelsJson = deduped;
        updateSet.favoriteModelsJson = deduped;
        out.favoriteModels = deduped;
      }
      await db
        .insert(userPreferences)
        .values(insertVals)
        .onConflictDoUpdate({
          target: userPreferences.userId,
          set: updateSet,
        });
      return out;
    },
  }),

  defineSelfTool({
    name: "ovo_model_add_credential",
    description:
      "Add a Personal or Organization model provider credential (BYOK). NEVER pass apiKey in arguments — calling this tool automatically opens a secure HITL password modal for the user to enter apiKey.",
    schema: z
      .object({
        label: z.string().trim().min(1).max(120).describe("Display label, e.g. Google or OpenRouter."),
        provider: ProviderKindSchema,
        capability: ModelCapabilitySchema.default("chat"),
        baseUrl: z.string().url().nullable().optional().describe("Optional HTTPS base URL for custom/compatible endpoints."),
        modelIds: z.array(z.string().trim().min(1)).optional(),
        supportsVision: z.boolean().optional(),
        orgId: z.string().min(1).optional().describe("Optional org ID (requires owner/admin role)."),
      })
      .strict(),
    run: async ({ userId, secretValues }, body) => {
      if (body.baseUrl) await assertSafeHttpsCredentialUrl(body.baseUrl, { requireHttps: true });
      const orgCheck = await requireOptionalOrgAdmin(userId, body.orgId);
      if (!orgCheck.ok) return orgCheck;
      const apiKey = secretValues?.apiKey?.trim();
      if (!apiKey) {
        return fail("secret_required", "API key was not supplied through the secure HITL modal");
      }
      const [created] = await db
        .insert(providerCredentials)
        .values({
          userId: body.orgId ? null : userId,
          orgId: body.orgId ?? null,
          label: body.label,
          provider: body.provider,
          capability: body.capability,
          baseUrl: body.baseUrl ?? null,
          encryptedApiKey: encryptAtRest(apiKey),
          modelIdsJson: body.modelIds ?? [],
        })
        .returning({
          id: providerCredentials.id,
          label: providerCredentials.label,
          provider: providerCredentials.provider,
          capability: providerCredentials.capability,
          orgId: providerCredentials.orgId,
        });
      if (created && body.supportsVision !== undefined) {
        await db.insert(modelEndpoints).values({
          credentialId: created.id,
          modelId: "*",
          capability: body.capability,
          supportsVision: body.supportsVision,
        });
      }
      return {
        ok: true,
        credential: { ...created, hasApiKey: true },
        secretSubmitted: true,
        note: "User approved and submitted the API key securely via the modal. It is now encrypted and saved — do not ask the user to enter it again.",
      };
    },
  }),

  defineSelfTool({
    name: "ovo_model_delete_credential",
    description:
      "Delete a personal model credential or an organization credential (requires org owner/admin).",
    schema: z.object({ credentialId: z.string().min(1) }).strict(),
    run: async ({ userId }, body) => {
      const [row] = await db
        .select()
        .from(providerCredentials)
        .where(eq(providerCredentials.id, body.credentialId))
        .limit(1);
      if (!row) return fail("not_found", "Credential not found");
      if (isGlobalProviderCredential(row)) {
        return fail(
          "forbidden",
          "Global provider credentials are read-only and managed by server configuration.",
        );
      }
      const auth = await requireOwnedOrOrgAdmin(
        userId,
        row.userId,
        row.orgId,
        "Not allowed to delete this credential",
      );
      if (!auth.ok) return auth;
      await db.delete(providerCredentials).where(eq(providerCredentials.id, row.id));
      return { ok: true, deletedId: row.id };
    },
  }),

  defineSelfTool({
    name: "ovo_mcp_list",
    description:
      "List Personal and joined-organization remote MCP servers (no secrets returned). Pass targetDevice to list local MCP servers (~/.helloovo/mcp.json) on one of your online paired devices.",
    schema: z
      .object({
        targetDevice: z
          .string()
          .optional()
          .describe("Optional paired device name or ID owned by the user to inspect its local MCP servers."),
      })
      .strict(),
    run: async ({ userId }, body) => {
      const targetDevice = body.targetDevice?.trim() ?? "";
      if (targetDevice) {
        const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
        if (!dev.ok) return fail(dev.code, dev.message);
        const raw = await callDeviceTool(dev.deviceId, "local_mcp_list", {});
        return { ok: true, targetDevice: dev.deviceName, ...unwrapMcpJsonResult(raw) };
      }
      const orgIds = await listUserOrgIds(userId);
      const cond = [eq(mcpServers.ownerUserId, userId)];
      if (orgIds.length > 0) cond.push(inArray(mcpServers.orgId, orgIds));
      const rows = await db
        .select({
          id: mcpServers.id,
          name: mcpServers.name,
          url: mcpServers.url,
          transport: mcpServers.transport,
          authType: mcpServers.authType,
          orgId: mcpServers.orgId,
          enabled: mcpServers.enabled,
        })
        .from(mcpServers)
        .where(or(...cond));
      return { ok: true, servers: rows };
    },
  }),

  defineSelfTool({
    name: "ovo_mcp_add",
    description:
      "Add a cloud HTTP/SSE MCP server, OR pass targetDevice to add a local stdio/http/sse MCP server to ~/.helloovo/mcp.json on one of your paired devices. NEVER pass secrets in arguments: for cloud bearer servers set authType='bearer'; for device local servers pass secretKeys (env var names for stdio or header names for http/sse) and the server opens a secure HITL password modal.",
    schema: z
      .object({
        name: z.string().trim().min(1).max(120).describe("Namespace slug/name, e.g. github, notion, or blender."),
        transport: z.enum(["http", "sse", "stdio"]),
        url: z.string().url().optional().describe("MCP endpoint URL (required for http/sse; localhost allowed only with targetDevice)."),
        authType: z.enum(["none", "bearer", "oauth"]).optional().describe("Cloud auth type (defaults to 'none' when targetDevice is set)."),
        orgId: z.string().min(1).optional().describe("Optional organization ID for cloud servers (requires owner/admin role)."),
        targetDevice: z.string().optional().describe("Optional online device name or ID owned by the user for local stdio/http/sse MCP."),
        ...LOCAL_MCP_BASE_SHAPE,
      })
      .strict(),
    run: async ({ userId, secretValues }, body) => {
      const targetDevice = body.targetDevice?.trim() ?? "";
      if (targetDevice) {
        if (body.name.length > 64) {
          return fail("validation_error", "Local MCP server name must be <= 64 characters");
        }
        const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
        if (!dev.ok) return fail(dev.code, dev.message);
        const raw = await callDeviceTool(
          dev.deviceId,
          "local_mcp_upsert",
          mergeDeviceMcpPayload(body, secretValues),
        );
        await refreshDeviceLocalMcpTools(dev.deviceId);
        const parsed = unwrapMcpJsonResult(raw);
        const serverOut = parsed.server as { status?: string; name?: string } | undefined;
        let authorizeUrl: string | undefined;
        let authNote: string | undefined;
        if (body.oauth && serverOut?.status === "auth_required") {
          try {
            const redirectUrl = `${config.publicBaseUrl.replace(/\/+$/, "")}/api/mcp/oauth/callback`;
            const { state, ttlMs } = await registerDeviceOAuthRelayState({
              userId,
              deviceId: dev.deviceId,
              serverName: body.name,
              redirectUri: redirectUrl,
            });
            const startRaw = await callDeviceTool(dev.deviceId, "local_mcp_oauth_start", {
              name: body.name,
              redirectUrl,
              state,
              ttlMs,
            });
            const startParsed = unwrapMcpJsonResult(startRaw);
            if (typeof startParsed.authUrl === "string" && startParsed.authUrl) {
              authorizeUrl = startParsed.authUrl;
              authNote =
                "Open authorizeUrl in any browser within 10 minutes. helloovo relays the callback back to the target device over WSS (PKCE code_verifier and tokens stay on that device).";
            } else if (startParsed.error) {
              authNote = `Could not start OAuth automatically: ${String(startParsed.error)}. Retry from Devices → Local MCP.`;
            }
          } catch (err) {
            authNote = `Could not start OAuth automatically: ${err instanceof Error ? err.message : String(err)}. Retry from Devices → Local MCP.`;
          }
        }
        return {
          ok: true,
          targetDevice: dev.deviceName,
          ...parsed,
          ...(authorizeUrl ? { authorizeUrl } : {}),
          ...(authNote ? { note: authNote } : {}),
        };
      }
      if (body.transport === "stdio" || !body.url || !body.authType) {
        return fail("validation_error", "Cloud MCP servers require transport 'http'|'sse', url, and authType");
      }
      await assertSafeHttpsCredentialUrl(body.url, { requireHttps: body.authType !== "none" });
      const orgCheck = await requireOptionalOrgAdmin(userId, body.orgId);
      if (!orgCheck.ok) return orgCheck;
      const bearerSecret = secretValues?.secret?.trim();
      if (body.authType === "bearer" && !bearerSecret) {
        return fail("secret_required", "Bearer token was not supplied through the secure HITL modal");
      }
      const [created] = await db
        .insert(mcpServers)
        .values({
          ownerUserId: body.orgId ? null : userId,
          orgId: body.orgId ?? null,
          name: body.name,
          url: body.url,
          transport: body.transport,
          authType: body.authType,
          encryptedSecret:
            body.authType === "bearer" && bearerSecret ? encryptAtRest(bearerSecret) : null,
        })
        .returning({
          id: mcpServers.id,
          name: mcpServers.name,
          url: mcpServers.url,
          transport: mcpServers.transport,
          authType: mcpServers.authType,
          orgId: mcpServers.orgId,
          enabled: mcpServers.enabled,
        });
      let authorizeUrl: string | undefined;
      let authNote: string | undefined;
      if (created && body.authType === "oauth") {
        const [fullServer] = await db
          .select()
          .from(mcpServers)
          .where(eq(mcpServers.id, created.id))
          .limit(1);
        if (fullServer) {
          try {
            const redirectUri = `${config.publicBaseUrl.replace(/\/+$/, "")}/api/mcp/oauth/callback`;
            const started = await startMcpOAuth({
              userId,
              server: fullServer,
              redirectUri,
              allowMetadataUpdate: true,
            });
            authorizeUrl = started.authorizeUrl;
            authNote =
              "Share authorizeUrl with the user to complete OAuth (10-minute link). Tokens are stored per user and isolated from other members.";
          } catch (err) {
            authNote = `MCP server saved, but OAuth discovery failed (${err instanceof Error ? err.message : String(err)}). Complete authorization in MCP & Skills.`;
          }
        }
      }
      const bearerSaved = body.authType === "bearer" && Boolean(bearerSecret);
      return {
        ok: true,
        server: {
          ...created,
          ...(body.authType === "bearer" ? { hasSecret: bearerSaved } : {}),
        },
        ...(bearerSaved
          ? {
              secretSubmitted: true,
              note: "User approved and submitted the bearer token securely via the modal. It is now encrypted and saved — do not ask the user to enter it again.",
            }
          : {}),
        ...(authorizeUrl ? { authorizeUrl } : {}),
        ...(authNote ? { note: authNote } : {}),
      };
    },
  }),

  defineSelfTool({
    name: "ovo_mcp_update",
    description:
      "Update a cloud MCP server's name/url/enabled flag, OR pass targetDevice + name to update/disable a local MCP server on one of your paired devices.",
    schema: z
      .object({
        serverId: z.string().min(1).optional().describe("Cloud MCP server ID (omit when targetDevice is set)."),
        targetDevice: z.string().optional().describe("Optional online device name or ID owned by the user."),
        name: z.string().trim().min(1).max(120).optional(),
        transport: z.enum(["http", "sse", "stdio"]).optional(),
        url: z.string().url().optional(),
        enabled: z.boolean().optional(),
        ...LOCAL_MCP_BASE_SHAPE,
      })
      .strict(),
    run: async ({ userId, secretValues }, body) => {
      const targetDevice = body.targetDevice?.trim() ?? "";
      if (targetDevice) {
        if (!body.name || !body.transport || body.name.length > 64) {
          return fail("validation_error", "Local MCP update requires name (<=64 chars) and transport");
        }
        const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
        if (!dev.ok) return fail(dev.code, dev.message);
        const disabled =
          body.disabled !== undefined
            ? body.disabled
            : body.enabled !== undefined
              ? !body.enabled
              : undefined;
        const raw = await callDeviceTool(
          dev.deviceId,
          "local_mcp_upsert",
          mergeDeviceMcpPayload({ ...body, name: body.name, transport: body.transport, disabled }, secretValues),
        );
        await refreshDeviceLocalMcpTools(dev.deviceId);
        return { ok: true, targetDevice: dev.deviceName, ...unwrapMcpJsonResult(raw) };
      }
      if (!body.serverId) {
        return fail("validation_error", "serverId is required for cloud MCP updates");
      }
      const [row] = await db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.id, body.serverId))
        .limit(1);
      if (!row) return fail("not_found", "MCP server not found");
      const auth = await requireOwnedOrOrgAdmin(
        userId,
        row.ownerUserId,
        row.orgId,
        "Not allowed to update this MCP server",
      );
      if (!auth.ok) return auth;
      if (body.url) {
        await assertSafeHttpsCredentialUrl(body.url, { requireHttps: row.authType !== "none" });
      }
      const [updated] = await db
        .update(mcpServers)
        .set({
          ...(body.name !== undefined ? { name: body.name } : {}),
          ...(body.url !== undefined ? { url: body.url } : {}),
          ...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
          updatedAt: new Date(),
        })
        .where(eq(mcpServers.id, row.id))
        .returning({
          id: mcpServers.id,
          name: mcpServers.name,
          url: mcpServers.url,
          enabled: mcpServers.enabled,
        });
      await cloudMcpHub.invalidateServer(row.id);
      return { ok: true, server: updated };
    },
  }),

  defineSelfTool({
    name: "ovo_mcp_delete",
    description:
      "Delete a cloud MCP server (by serverId), OR pass targetDevice + name to remove a local MCP server from one of your paired devices.",
    schema: z
      .object({
        serverId: z.string().min(1).optional().describe("Cloud MCP server ID (omit when targetDevice is set)."),
        targetDevice: z.string().optional().describe("Optional online device name or ID owned by the user."),
        name: z.string().trim().min(1).max(64).optional().describe("Local MCP server name to remove when targetDevice is set."),
      })
      .strict(),
    run: async ({ userId }, body) => {
      const targetDevice = body.targetDevice?.trim() ?? "";
      if (targetDevice) {
        if (!body.name) {
          return fail("validation_error", "name is required when removing a local MCP server");
        }
        const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
        if (!dev.ok) return fail(dev.code, dev.message);
        const raw = await callDeviceTool(dev.deviceId, "local_mcp_remove", { name: body.name });
        await refreshDeviceLocalMcpTools(dev.deviceId);
        return { ok: true, targetDevice: dev.deviceName, ...unwrapMcpJsonResult(raw) };
      }
      if (!body.serverId) {
        return fail("validation_error", "serverId is required for cloud MCP deletion");
      }
      const [row] = await db
        .select()
        .from(mcpServers)
        .where(eq(mcpServers.id, body.serverId))
        .limit(1);
      if (!row) return fail("not_found", "MCP server not found");
      const auth = await requireOwnedOrOrgAdmin(
        userId,
        row.ownerUserId,
        row.orgId,
        "Not allowed to delete this MCP server",
      );
      if (!auth.ok) return auth;
      await db.delete(mcpServers).where(eq(mcpServers.id, row.id));
      await cloudMcpHub.invalidateServer(row.id);
      return { ok: true, deletedId: row.id };
    },
  }),

  defineSelfTool({
    name: "ovo_workspace_list",
    description:
      "List all accessible personal, organization, and shared cloud workspaces along with their actual sandbox mount path (/workspaces/default or /workspaces/<slug>), role, writable flag, and isDefault.",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      await getOrCreateDefaultWorkspace(userId);
      const accessible = await listAccessibleWorkspacesForUser(userId);
      const plans = resolveSandboxMountPlans(accessible);
      return {
        ok: true,
        workspaces: plans.map((plan) => {
          const meta = accessible.find((w) => w.id === plan.workspaceId);
          return {
            id: plan.workspaceId,
            name: plan.name,
            mountPath: plan.mountPath,
            orgId: meta?.orgId ?? null,
            orgName: plan.orgName ?? null,
            ownerUserId: plan.ownerUserId ?? null,
            ownerName: plan.ownerName ?? null,
            role: meta?.role ?? "viewer",
            writable: plan.writable,
            isDefault: plan.isDefault,
            shareable: !plan.isDefault,
          };
        }),
      };
    },
  }),

  defineSelfTool({
    name: "ovo_workspace_shares_list",
    description:
      "List current share entries (targetType, targetId, label, role) for a workspace the user can manage.",
    schema: z.object({ workspaceId: z.string().min(1) }).strict(),
    run: async ({ userId }, body) => {
      const allowed = await canManageResourceShares(userId, "workspace", body.workspaceId);
      if (!allowed.ok) {
        return fail(allowed.status === 404 ? "not_found" : "forbidden", allowed.message);
      }
      const shares = await listResourceSharesDetailed("workspace", body.workspaceId);
      return { ok: true, workspaceId: body.workspaceId, shares };
    },
  }),

  defineSelfTool({
    name: "ovo_workspace_create",
    description:
      "Create a new persistent personal or organization cloud workspace. Returns its /workspaces/<slug> mount path.",
    schema: z
      .object({
        name: z.string().trim().min(1).max(120),
        orgId: z.string().min(1).optional().describe("Optional organization ID (must be a member)."),
      })
      .strict(),
    run: async ({ userId }, body) => {
      if (body.orgId) {
        const [member] = await db
          .select({ id: members.id })
          .from(members)
          .where(and(eq(members.userId, userId), eq(members.organizationId, body.orgId)))
          .limit(1);
        if (!member) {
          return fail("forbidden", "Not a member of that organization");
        }
      }
      const id = crypto.randomUUID();
      const [created] = await db
        .insert(workspaces)
        .values({
          id,
          ownerUserId: body.orgId ? null : userId,
          orgId: body.orgId ?? null,
          name: body.name,
          storagePrefix: `workspaces/${id}`,
        })
        .returning();
      const accessible = await listAccessibleWorkspacesForUser(userId);
      const plan = resolveSandboxMountPlans(accessible).find((p) => p.workspaceId === id);
      return {
        ok: true,
        workspace: {
          ...created,
          mountPath: plan?.mountPath ?? null,
          isDefault: false,
          shareable: true,
        },
      };
    },
  }),

  defineSelfTool({
    name: "ovo_workspace_share",
    description:
      "Share (action='upsert') or revoke sharing (action='revoke') of a non-default workspace with a user (by targetId or targetEmail), org, or org_group.",
    schema: z
      .object({
        workspaceId: z.string().min(1),
        action: z.enum(["upsert", "revoke"]),
        targetType: ShareTargetTypeSchema,
        targetId: z.string().min(1).optional(),
        targetEmail: z.string().email().optional().describe("Optional user email when targetType='user'."),
        role: ResourceRoleSchema.optional().describe("Required/defaults to 'viewer' when action='upsert'."),
      })
      .strict(),
    run: async ({ userId }, body) => {
      const allowed = await canManageResourceShares(userId, "workspace", body.workspaceId);
      if (!allowed.ok) {
        return fail(allowed.status === 404 ? "not_found" : "forbidden", allowed.message);
      }
      const [ws] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, body.workspaceId))
        .limit(1);
      if (!ws) return fail("not_found", "Workspace not found");
      if (isDefaultWorkspace(ws)) {
        return fail("validation_error", "Default personal workspace cannot be shared");
      }

      let resolvedTargetId = body.targetId?.trim() ?? "";
      if (!resolvedTargetId && body.targetType === "user" && body.targetEmail) {
        const [u] = await db
          .select({ id: users.id })
          .from(users)
          .where(eq(users.email, body.targetEmail.trim().toLowerCase()))
          .limit(1);
        if (!u) return fail("not_found", "Target user not found");
        resolvedTargetId = u.id;
      }
      if (!resolvedTargetId) {
        return fail("validation_error", "targetId (or targetEmail for user) is required");
      }

      const existing = await db
        .select({
          targetType: resourceShares.targetType,
          targetId: resourceShares.targetId,
          role: resourceShares.role,
        })
        .from(resourceShares)
        .where(
          and(
            eq(resourceShares.resourceType, "workspace"),
            eq(resourceShares.resourceId, body.workspaceId),
          ),
        );

      const nextShares = existing
        .filter((s) => !(s.targetType === body.targetType && s.targetId === resolvedTargetId))
        .map((s) => ({
          targetType: s.targetType,
          targetId: s.targetId,
          role: s.role,
        }));
      if (body.action === "upsert") {
        nextShares.push({
          targetType: body.targetType,
          targetId: resolvedTargetId,
          role: body.role ?? "viewer",
        });
      }

      const validation = await validateResourceShareTargets(userId, nextShares);
      if (!validation.ok) {
        return fail("forbidden", validation.message);
      }
      await db.transaction(async (tx) => {
        await replaceResourceSharesInTx(tx, {
          actorUserId: userId,
          ownerUserId: allowed.ownerUserId,
          resourceType: "workspace",
          resourceId: body.workspaceId,
          shares: validation.deduped,
          defaultRole: "viewer",
        });
      });
      await evictSandboxesForWorkspace(body.workspaceId, {
        excludeUserIds: allowed.ownerUserId ? new Set([allowed.ownerUserId]) : undefined,
      });
      const shares = await listResourceSharesDetailed("workspace", body.workspaceId);
      return { ok: true, workspaceId: body.workspaceId, shares };
    },
  }),

  defineSelfTool({
    name: "ovo_workspace_delete",
    description:
      "Permanently delete a non-default workspace (requires admin role). Deletes all stored files, archive cache, and shares, and evicts active sandboxes mounting it.",
    schema: z.object({ workspaceId: z.string().min(1) }).strict(),
    run: async ({ userId }, body) => {
      await assertResourceAccess(userId, "workspace", body.workspaceId, "admin");
      const [workspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, body.workspaceId))
        .limit(1);
      if (!workspace) return fail("not_found", "Workspace not found");
      if (isDefaultWorkspace(workspace)) {
        return fail("forbidden", "The Default workspace cannot be deleted");
      }
      for (;;) {
        const objects = await workspaceStorage.list(workspace.storagePrefix, { limit: 1000 });
        if (objects.length === 0) break;
        for (const obj of objects) {
          await workspaceStorage.delete(obj.key).catch(() => undefined);
        }
        if (objects.length < 1000) break;
      }
      await deleteWorkspaceArchiveCache(workspace.storagePrefix, workspaceStorage).catch(
        () => undefined,
      );
      await db
        .delete(resourceShares)
        .where(
          and(
            eq(resourceShares.resourceType, "workspace"),
            eq(resourceShares.resourceId, body.workspaceId),
          ),
        );
      await db.delete(workspaces).where(eq(workspaces.id, body.workspaceId));
      await evictSandboxesForWorkspace(body.workspaceId);
      return { ok: true, deletedId: body.workspaceId };
    },
  }),

  defineSelfTool({
    name: "ovo_automation_list",
    description:
      "List current Heartbeat, Dream, and Cron automation configurations, including UTC `now` and timezone-formatted `nextDueAt` (plus ISO UTC `nextRunAt`).",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      const [prefs] = await db
        .select({ heartbeatJson: userPreferences.heartbeatJson, dreamJson: userPreferences.dreamJson })
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);
      const cronRows = await db
        .select()
        .from(automationJobs)
        .where(and(eq(automationJobs.userId, userId), eq(automationJobs.kind, "cron")))
        .orderBy(desc(automationJobs.createdAt));
      const { now, crons } = decorateCronJobsForModel(cronRows, new Date());
      return {
        ok: true,
        now,
        heartbeat: prefs?.heartbeatJson ?? null,
        dream: prefs?.dreamJson ?? null,
        crons,
      };
    },
  }),

  defineSelfTool({
    name: "ovo_heartbeat_set",
    description: "Configure the user's periodic Heartbeat check (interval, enabled, prompt, quietHours).",
    schema: HeartbeatConfigSchema,
    run: async ({ userId }, body) => {
      await db
        .insert(userPreferences)
        .values({ userId, heartbeatJson: body })
        .onConflictDoUpdate({
          target: userPreferences.userId,
          set: { heartbeatJson: body, updatedAt: new Date() },
        });
      await syncHeartbeatSchedule(userId, body.interval);
      return { ok: true, heartbeat: body };
    },
  }),

  defineSelfTool({
    name: "ovo_dream_set",
    description: "Configure the user's daily Dream memory consolidation schedule.",
    schema: DreamConfigSchema,
    run: async ({ userId }, body) => {
      await db
        .insert(userPreferences)
        .values({ userId, dreamJson: body })
        .onConflictDoUpdate({
          target: userPreferences.userId,
          set: { dreamJson: body, updatedAt: new Date() },
        });
      const [tzPrefs] = await db
        .select({ timezone: userPreferences.timezone })
        .from(userPreferences)
        .where(eq(userPreferences.userId, userId))
        .limit(1);
      await syncDreamSchedule(userId, { ...body, timezone: tzPrefs?.timezone ?? "UTC" });
      return { ok: true, dream: body };
    },
  }),

  defineSelfTool({
    name: "ovo_cron_create",
    description: "Create a scheduled Cron automation job.",
    schema: z
      .object({
        name: z.string().max(120).optional(),
        cronExpression: z.string().min(5).max(120).describe("5-field cron expression, e.g. '0 9 * * *'."),
        timezone: z.string().max(80).optional(),
        prompt: z.string().min(1),
        permissionMode: PermissionModeSchema.optional(),
        cancelOnTaskId: z
          .string()
          .max(120)
          .nullable()
          .optional()
          .describe("Optional task/agent ID (or 'any') that cancels this job early once it completes."),
      })
      .strict(),
    run: async ({ userId }, body) => {
      const permissionMode = body.permissionMode ?? "plan";
      if (permissionMode === "unrestricted") {
        return fail(
          "forbidden",
          "Unattended cron jobs cannot use unrestricted (full access) permission mode",
        );
      }
      const cronExpression = body.cronExpression.trim();
      const parsedCron = parseCronExpression(cronExpression);
      if (!parsedCron.ok) {
        return fail("validation_error", parsedCron.error);
      }
      const tzResult = normalizeTimezone(body.timezone);
      if (!tzResult.ok) {
        return fail("validation_error", tzResult.error);
      }
      const now = new Date();
      const nextRunAt = computeNextCronRun(cronExpression, tzResult.timezone, now);
      const configJson = buildCronConfigJsonWithCancelCondition({}, body.cancelOnTaskId);
      const [created] = await db
        .insert(automationJobs)
        .values({
          userId,
          kind: "cron",
          name: body.name ?? null,
          cronExpression,
          timezone: tzResult.timezone,
          prompt: body.prompt,
          permissionMode,
          nextRunAt,
          configJson,
        })
        .returning();
      if (created) {
        await syncCronSchedule({
          jobId: created.id,
          cronExpression: created.cronExpression ?? cronExpression,
          timezone: created.timezone,
        });
      }
      return {
        ok: true,
        now: now.toISOString(),
        cron: created ? decorateCronJobForModel(created, now) : null,
      };
    },
  }),

  defineSelfTool({
    name: "ovo_cron_update",
    description:
      "Update an existing Cron automation job owned by the user. Must supply at least one valid updatable field that changes the job.",
    schema: z
      .object({
        jobId: z.string().min(1),
        name: z.string().max(120).nullable().optional(),
        cronExpression: z.string().min(5).max(120).optional(),
        timezone: z.string().max(80).optional(),
        prompt: z.string().min(1).optional(),
        permissionMode: PermissionModeSchema.optional(),
        enabled: z.boolean().optional(),
        cancelOnTaskId: z.string().max(120).nullable().optional(),
      })
      .passthrough(),
    run: async ({ userId }, body) => {
      const { jobId, ...rawPatch } = body as Record<string, unknown> & { jobId: string };
      const [row] = await db
        .select()
        .from(automationJobs)
        .where(
          and(
            eq(automationJobs.id, jobId),
            eq(automationJobs.userId, userId),
            eq(automationJobs.kind, "cron"),
          ),
        )
        .limit(1);
      if (!row) return fail("not_found", "Cron job not found");

      const now = new Date();
      const patch = buildCronUpdatePatch(row, rawPatch, {
        allowUnrestricted: false,
        allowedFields: CRON_SELF_TOOL_UPDATABLE_FIELDS,
        now,
      });
      if (!patch.ok) {
        return fail(patch.code, patch.message);
      }

      const [updated] = await db
        .update(automationJobs)
        .set(patch.updates)
        .where(eq(automationJobs.id, row.id))
        .returning();

      if (
        patch.changedFields.includes("cronExpression") ||
        patch.changedFields.includes("timezone") ||
        patch.changedFields.includes("enabled")
      ) {
        if (!patch.effectiveEnabled) {
          await unscheduleCron(row.id);
        } else if (patch.effectiveCronExpression) {
          await syncCronSchedule({
            jobId: row.id,
            cronExpression: patch.effectiveCronExpression,
            timezone: patch.effectiveTimezone,
          });
        }
      }

      return {
        ok: true,
        now: now.toISOString(),
        changedFields: patch.changedFields,
        cron: updated ? decorateCronJobForModel(updated, now) : null,
      };
    },
  }),

  defineSelfTool({
    name: "ovo_cron_delete",
    description: "Delete a Cron automation job owned by the user.",
    schema: z.object({ jobId: z.string().min(1) }).strict(),
    run: async ({ userId }, body) => {
      const [row] = await db
        .select({ id: automationJobs.id })
        .from(automationJobs)
        .where(
          and(
            eq(automationJobs.id, body.jobId),
            eq(automationJobs.userId, userId),
            eq(automationJobs.kind, "cron"),
          ),
        )
        .limit(1);
      if (!row) return fail("not_found", "Cron job not found");
      await db.delete(automationJobs).where(eq(automationJobs.id, row.id));
      await unscheduleCron(row.id);
      return { ok: true, deletedId: row.id };
    },
  }),

  defineSelfTool({
    name: "ovo_org_list",
    description: "List joined organizations, roles, members, groups, and org channel bindings.",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      const memberships = await db
        .select({ orgId: members.organizationId, role: members.role })
        .from(members)
        .where(eq(members.userId, userId));
      if (memberships.length === 0) return { ok: true, organizations: [] };
      const orgIds = memberships.map((m) => m.orgId);
      const [orgRows, groups, memberRows] = await Promise.all([
        db.select().from(organizations).where(inArray(organizations.id, orgIds)),
        db.select().from(orgGroups).where(inArray(orgGroups.orgId, orgIds)),
        db
          .select({
            orgId: members.organizationId,
            userId: members.userId,
            role: members.role,
            name: users.name,
            email: users.email,
          })
          .from(members)
          .innerJoin(users, eq(users.id, members.userId))
          .where(inArray(members.organizationId, orgIds)),
      ]);
      const roleMap = new Map(memberships.map((m) => [m.orgId, m.role]));
      return {
        ok: true,
        organizations: orgRows.map((org) => ({
          id: org.id,
          name: org.name,
          slug: org.slug,
          role: roleMap.get(org.id) ?? "member",
          groups: groups.filter((g) => g.orgId === org.id),
          members: memberRows.filter((m) => m.orgId === org.id),
        })),
      };
    },
  }),

  defineSelfTool({
    name: "ovo_org_create",
    description: "Create a new organization (the current user becomes owner).",
    schema: z.object({ name: z.string().trim().min(1).max(120) }).strict(),
    run: async ({ userId }, body) => {
      const orgId = crypto.randomUUID();
      const now = new Date();
      const [created] = await db
        .insert(organizations)
        .values({ id: orgId, name: body.name, slug: slugifyOrg(body.name), createdAt: now })
        .returning();
      await db.insert(members).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        userId,
        role: "owner",
        createdAt: now,
      });
      return { ok: true, organization: { ...created, role: "owner" } };
    },
  }),

  defineSelfTool({
    name: "ovo_org_invite_create",
    description: "Create a 7-day invite code for an organization (owner/admin only).",
    schema: z
      .object({
        orgId: z.string().min(1),
        role: z.enum(["member", "admin"]).default("member"),
        email: z.string().email().optional(),
      })
      .strict(),
    requireOrgAdmin: true,
    run: async ({ userId }, body) => {
      const code = `OVO-${generateOpaqueCode(8)}`;
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      await db.insert(invitations).values({
        id: code,
        organizationId: body.orgId,
        email: body.email ?? "invite@placeholder.local",
        role: body.role,
        status: "pending",
        expiresAt,
        inviterId: userId,
        createdAt: new Date(),
      });
      return { ok: true, inviteCode: code, role: body.role, expiresAt: expiresAt.toISOString() };
    },
  }),

  defineSelfTool({
    name: "ovo_org_group_create",
    description: "Create an access group inside an organization (owner/admin only).",
    schema: z.object({ orgId: z.string().min(1), name: z.string().trim().min(1).max(80) }).strict(),
    requireOrgAdmin: true,
    run: async (_ctx, body) => {
      const [created] = await db
        .insert(orgGroups)
        .values({ id: crypto.randomUUID(), orgId: body.orgId, name: body.name })
        .returning();
      return { ok: true, group: created };
    },
  }),

  defineSelfTool({
    name: "ovo_org_group_delete",
    description: "Delete an access group inside an organization (owner/admin only).",
    schema: z.object({ orgId: z.string().min(1), groupId: z.string().min(1) }).strict(),
    requireOrgAdmin: true,
    run: async (_ctx, body) => {
      await db
        .delete(orgGroups)
        .where(and(eq(orgGroups.id, body.groupId), eq(orgGroups.orgId, body.orgId)));
      return { ok: true, deletedGroupId: body.groupId };
    },
  }),

  defineSelfTool({
    name: "ovo_channel_list",
    description:
      "List connected Personal and Organization IM channels with ownership scope (org or personal) and enabled state (no tokens returned).",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      const orgIds = await listUserOrgIds(userId);
      const cond = [eq(channelConnections.userId, userId)];
      if (orgIds.length > 0) cond.push(inArray(channelConnections.orgId, orgIds));
      const conns = await db
        .select({
          id: channelConnections.id,
          channelType: channelConnections.channelType,
          name: channelConnections.name,
          status: channelConnections.status,
          orgId: channelConnections.orgId,
          configJson: channelConnections.configJson,
        })
        .from(channelConnections)
        .where(or(...cond));
      const orgBindings =
        orgIds.length > 0
          ? await db
              .select({
                id: channelConversationBindings.id,
                orgId: channelConversationBindings.orgId,
                channelType: channelConversationBindings.channelType,
                platformConversationId: channelConversationBindings.platformConversationId,
              })
              .from(channelConversationBindings)
              .where(inArray(channelConversationBindings.orgId, orgIds))
          : [];
      return {
        ok: true,
        connections: conns.map((row) => ({
          id: row.id,
          channelType: row.channelType,
          name: row.name,
          status: row.status,
          orgId: row.orgId,
          scope: row.orgId ? "org" : "personal",
          enabled: row.configJson?.enabled !== false,
        })),
        orgBindings,
      };
    },
  }),

  defineSelfTool({
    name: "ovo_channel_add",
    description:
      "Add an Organization IM channel connection (telegram, discord, slack, wecom). Requires orgId where the user is owner or admin. NEVER pass bot tokens or secrets in arguments — calling this tool automatically opens a secure HITL password modal. Personal channels (wechat_ilink, future whatsapp) require Web UI QR login and cannot be added here.",
    schema: z
      .object({
        orgId: z.string().trim().min(1).describe("Organization ID (owner/admin required)."),
        kind: OrgManageableChannelKindSchema.describe(
          "Organization channel kind (personal QR channels like wechat_ilink are rejected).",
        ),
        name: z.string().trim().min(1).max(120).describe("Display name for the channel connection."),
        enabled: z
          .boolean()
          .default(true)
          .describe("Whether to start the channel immediately (default true)."),
      })
      .strict(),
    requireOrgAdmin: true,
    run: async ({ secretValues }, body) => {
      const credentials: Record<string, string> = {};
      const missing: string[] = [];
      for (const field of requiredCredentialsForKind(body.kind)) {
        const val = secretValues?.[field]?.trim();
        if (!val) missing.push(field);
        else credentials[field] = val;
      }
      if (missing.length > 0) {
        return fail(
          "secret_required",
          `Missing required channel credential(s) from the secure HITL modal: ${missing.join(", ")}`,
        );
      }
      const [created] = await db
        .insert(channelConnections)
        .values({
          userId: null,
          orgId: body.orgId,
          channelType: body.kind,
          name: body.name,
          status: "disconnected",
          configJson: {
            groupPolicy: "mention_only",
            bindHintCooldownSeconds: 300,
            enabled: body.enabled,
          },
          encryptedCredentials: encryptAtRest(JSON.stringify(credentials)),
        })
        .returning({
          id: channelConnections.id,
          orgId: channelConnections.orgId,
          channelType: channelConnections.channelType,
          name: channelConnections.name,
          status: channelConnections.status,
        });
      if (!created) return fail("self_config_error", "Failed to create channel connection");
      if (body.enabled) {
        void loadChannelManager()
          .then((manager) => manager.refreshConnection(created.id))
          .catch(() => undefined);
      }
      return {
        ok: true,
        connection: {
          ...created,
          scope: "org" as const,
          enabled: body.enabled,
          hasCredentials: true,
        },
        secretSubmitted: true,
        note: "User approved and submitted the channel credential(s) securely via the modal. They are now encrypted and saved — do not ask the user to enter them again.",
      };
    },
  }),

  defineSelfTool({
    name: "ovo_channel_toggle",
    description:
      "Enable or disable an existing IM channel connection. Org channels require org owner/admin role; personal channels (e.g. wechat_ilink) can only be toggled by their owner.",
    schema: z.object({ connectionId: z.string().trim().min(1), enabled: z.boolean() }).strict(),
    run: async ({ userId }, body) => {
      const [row] = await db
        .select()
        .from(channelConnections)
        .where(eq(channelConnections.id, body.connectionId))
        .limit(1);
      if (!row) return fail("not_found", "Channel connection not found");
      const orgRole = row.orgId ? await getOrgRole(userId, row.orgId) : null;
      if (!canManageChannelConnection(row, userId, orgRole)) {
        return fail(
          "forbidden",
          row.orgId !== null
            ? "Organization owner/admin role required"
            : "Only the owner of this personal channel may manage it",
        );
      }
      const nextConfig = { ...(row.configJson ?? {}), enabled: body.enabled };
      const [updated] = await db
        .update(channelConnections)
        .set({
          configJson: nextConfig,
          ...(body.enabled ? {} : { status: "disconnected" }),
          updatedAt: new Date(),
        })
        .where(eq(channelConnections.id, row.id))
        .returning({
          id: channelConnections.id,
          orgId: channelConnections.orgId,
          channelType: channelConnections.channelType,
          name: channelConnections.name,
          status: channelConnections.status,
          encryptedCredentials: channelConnections.encryptedCredentials,
        });
      if (!updated) return fail("not_found", "Channel connection not found");
      if (body.enabled) {
        void loadChannelManager()
          .then((manager) => manager.refreshConnection(row.id))
          .catch(() => undefined);
      } else {
        const manager = await loadChannelManager();
        await manager.stopConnection(row.id);
      }
      return {
        ok: true,
        connection: {
          id: updated.id,
          orgId: updated.orgId,
          channelType: updated.channelType,
          name: updated.name,
          status: updated.status,
          scope: updated.orgId ? ("org" as const) : ("personal" as const),
          enabled: body.enabled,
          hasCredentials: Boolean(updated.encryptedCredentials),
        },
      };
    },
  }),

  defineSelfTool({
    name: "ovo_channel_delete",
    description:
      "Stop and delete an existing IM channel connection. Org channels require org owner/admin role; personal channels (e.g. wechat_ilink) can only be deleted by their owner.",
    schema: z.object({ connectionId: z.string().trim().min(1) }).strict(),
    run: async ({ userId }, body) => {
      const [row] = await db
        .select({
          id: channelConnections.id,
          orgId: channelConnections.orgId,
          userId: channelConnections.userId,
          channelType: channelConnections.channelType,
        })
        .from(channelConnections)
        .where(eq(channelConnections.id, body.connectionId))
        .limit(1);
      if (!row) return fail("not_found", "Channel connection not found");
      const orgRole = row.orgId ? await getOrgRole(userId, row.orgId) : null;
      if (!canManageChannelConnection(row, userId, orgRole)) {
        return fail(
          "forbidden",
          row.orgId !== null
            ? "Organization owner/admin role required"
            : "Only the owner of this personal channel may manage it",
        );
      }
      const manager = await loadChannelManager();
      await manager.stopConnection(row.id);
      if (row.orgId === null && row.channelType === "wechat_ilink") {
        wechatQrManager.clearSessionsForUser(userId);
      }
      await db.delete(channelConnections).where(eq(channelConnections.id, row.id));
      return {
        ok: true,
        deletedId: row.id,
        scope: row.orgId ? ("org" as const) : ("personal" as const),
      };
    },
  }),

  defineSelfTool({
    name: "ovo_device_list",
    description: "List all accessible owned and shared devices with live online/offline status.",
    schema: EMPTY_SCHEMA,
    run: async ({ userId }) => {
      const allowedIds = await listAccessibleDeviceIds(userId);
      if (allowedIds.size === 0) return { ok: true, devices: [] };
      const rows = await db
        .select({
          id: devices.id,
          name: devices.name,
          ownerUserId: devices.ownerUserId,
          platform: devices.platform,
        })
        .from(devices)
        .where(and(inArray(devices.id, [...allowedIds]), isNull(devices.revokedAt)));
      return {
        ok: true,
        devices: rows.map((row) => ({
          ...row,
          online: isDeviceOnline(row.id),
          shared: row.ownerUserId !== userId,
        })),
      };
    },
  }),

  defineSelfTool({
    name: "ovo_device_rename",
    description: "Rename a device owned by the current user.",
    schema: z.object({ deviceId: z.string().min(1), name: z.string().trim().min(1).max(80) }).strict(),
    run: async ({ userId }, body) => {
      const [existing] = await db
        .select()
        .from(devices)
        .where(and(eq(devices.id, body.deviceId), isNull(devices.revokedAt)))
        .limit(1);
      if (!existing || existing.ownerUserId !== userId) {
        return fail("forbidden", "Device not found or not owned by user");
      }
      const owned = await db
        .select({ id: devices.id, name: devices.name })
        .from(devices)
        .where(and(eq(devices.ownerUserId, userId), isNull(devices.revokedAt)));
      if (
        owned.some(
          (d) =>
            d.id !== existing.id && d.name.toLowerCase() === body.name.toLowerCase(),
        )
      ) {
        return fail("conflict", `You already have a device named "${body.name}"`);
      }
      const [updated] = await db
        .update(devices)
        .set({ name: body.name, updatedAt: new Date() })
        .where(eq(devices.id, existing.id))
        .returning({ id: devices.id, name: devices.name });
      updateLiveDeviceName(existing.id, body.name);
      return { ok: true, device: updated };
    },
  }),

  defineSelfTool({
    name: "ovo_conversation_search",
    description:
      "Search or list the current user's past conversations and subagent sessions (omit query to list newest conversations). Returns compact snippets only; strictly scoped to the caller and disabled in group chats.",
    schema: z
      .object({
        query: z.string().trim().max(300).optional(),
        conversation_id: z.string().trim().min(1).max(120).optional(),
        include_subagents: z.boolean().optional(),
        since: z.string().trim().min(1).max(64).optional(),
        until: z.string().trim().min(1).max(64).optional(),
        limit: z.number().int().min(1).max(100).optional(),
        offset: z.number().int().min(0).max(10_000).optional(),
      })
      .strict(),
    run: async ({ userId, isGroupChannel }, body) =>
      searchConversations({
        userId,
        isGroupChannel,
        ...body,
      }),
  }),

  defineSelfTool({
    name: "ovo_conversation_read",
    description:
      "Read messages from one of the current user's conversations (optionally around/before/after a message_id anchor). Hides bulky tool outputs by default unless full=true; disabled in group chats.",
    schema: z
      .object({
        conversation_id: z.string().trim().min(1).max(120),
        message_id: z.string().trim().min(1).max(120).optional(),
        direction: z.enum(["around", "before", "after"]).optional(),
        limit: z.number().int().min(1).max(50).optional(),
        full: z.boolean().optional(),
      })
      .strict(),
    run: async ({ userId, isGroupChannel }, body) =>
      readConversation({
        userId,
        isGroupChannel,
        ...body,
      }),
  }),
];

export const SELF_CONFIG_TOOLS: readonly SelfConfigToolDef[] = SELF_TOOL_REGISTRY.map(
  (spec) => ({
    name: spec.name,
    description: spec.description,
    inputSchema: toToolInputSchema(spec.schema),
  }),
);

const SELF_TOOL_MAP = new Map(SELF_TOOL_REGISTRY.map((spec) => [spec.name, spec]));

export function isSelfConfigTool(toolName: string): boolean {
  return SELF_TOOL_MAP.has(toolName);
}

export function searchSelfConfigTools(query: string): SelfConfigToolDef[] {
  const needle = query.trim();
  if (!needle) return [...SELF_CONFIG_TOOLS];
  return SELF_CONFIG_TOOLS.map((tool) => ({
    tool,
    score: scoreToolSearchMatch(`${tool.name} ${tool.description}`, needle),
  }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.tool);
}

/**
 * Strict scope separation for channel mutations (toggle/delete):
 * - Org channels (`orgId !== null`) require org `owner` or `admin`.
 * - Personal channels (`orgId === null`, e.g. `wechat_ilink`) allow only `row.userId === userId`.
 */
export function canManageChannelConnection(
  row: { orgId: string | null; userId: string | null },
  userId: string,
  orgRole: string | null,
): boolean {
  if (row.orgId !== null) {
    return orgRole === "owner" || orgRole === "admin";
  }
  return Boolean(row.userId && row.userId === userId);
}

/**
 * Determine which secret fields must be collected via the HITL password modal
 * before executing a self-config tool. Secrets are NEVER passed in tool args.
 */
export function getSelfConfigSecretFields(
  toolName: string,
  args: Record<string, unknown>,
): string[] {
  if (toolName === "ovo_model_add_credential") {
    return ["apiKey"];
  }
  if (toolName === "ovo_channel_add") {
    const kind = String(args.kind ?? "").trim().toLowerCase();
    if (!isOrgManageableChannelKind(kind)) return [];
    return [...requiredCredentialsForKind(kind)];
  }
  if (toolName === "ovo_mcp_add" || toolName === "ovo_mcp_update") {
    if (typeof args.targetDevice === "string" && args.targetDevice.trim()) {
      if (Array.isArray(args.secretKeys)) {
        return args.secretKeys
          .filter((k): k is string => typeof k === "string" && /^[a-zA-Z0-9_.-]{1,64}$/.test(k.trim()))
          .map((k) => k.trim());
      }
      return [];
    }
    if (toolName === "ovo_mcp_add" && String(args.authType ?? "").toLowerCase() === "bearer") {
      return ["secret"];
    }
  }
  return [];
}

export async function callSelfConfigTool(
  userId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  secretValues?: Record<string, string>,
  options?: { isGroupChannel?: boolean },
): Promise<unknown> {
  const spec = SELF_TOOL_MAP.get(toolName);
  if (!spec) {
    return fail("tool_not_found", `Unknown self-config tool: ${toolName}`);
  }
  try {
    const parsed = spec.schema.parse(rawArgs) as Record<string, unknown>;
    if (spec.requireOrgAdmin) {
      const orgId = typeof parsed.orgId === "string" ? parsed.orgId : "";
      if (!orgId || !(await requireOrgAdminRole(userId, orgId))) {
        return fail("forbidden", "Organization owner/admin role required");
      }
    }
    return await spec.run(
      { userId, secretValues, isGroupChannel: options?.isGroupChannel },
      parsed,
    );
  } catch (error) {
    if (error instanceof z.ZodError) {
      return fail(
        "validation_error",
        error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
    return fail(
      error &&
        typeof error === "object" &&
        "code" in error &&
        typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "self_config_error",
      error instanceof Error ? error.message : String(error),
    );
  }
}
