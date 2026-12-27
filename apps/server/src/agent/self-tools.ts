import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";
import { z } from "zod";
import {
  DreamConfigSchema,
  HeartbeatConfigSchema,
  ModelCapabilitySchema,
  PermissionModeSchema,
  ProviderKindSchema,
  ReasoningTierSchema,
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
  userPreferences,
  users,
} from "../db/schema.js";
import { encryptAtRest, generateOpaqueCode } from "../lib/crypto.js";
import { assertSafeHttpsCredentialUrl } from "../lib/safe-fetch.js";
import { wechatQrManager } from "../channels/adapters/wechat-ilink.js";
import { requiredCredentialsForKind } from "../channels/types.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import {
  callDeviceTool,
  createAmbiguousDeviceError,
  getDeviceConnections,
  refreshDeviceLocalMcpTools,
  resolveConnectedDevice,
  unwrapMcpJsonResult,
  updateLiveDeviceName,
} from "../mcp/device-gateway.js";
import { registerDeviceOAuthRelayState, startMcpOAuth } from "../mcp/oauth.js";
import { findCatalogEntry } from "../models/catalog.js";
import { scoreToolSearchMatch } from "./tool-search.js";
import {
  syncCronSchedule,
  syncDreamSchedule,
  syncHeartbeatSchedule,
  unscheduleCron,
} from "../scheduler/boss.js";
import {
  getOrgRole,
  listAccessibleDeviceIds,
  requireOrgAdminRole,
} from "../security/access.js";
import {
  SKILLS_DIR,
  invalidateSkillsIndex,
  listWorkspaceSkills,
  markBuiltinSkillDeleted,
  parseSkillFrontmatter,
  slugifySkillId,
} from "../skills/registry.js";
import { workspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";

export interface SelfConfigToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const EMPTY_OBJ = {
  type: "object",
  properties: {},
  additionalProperties: false,
};

export const SELF_CONFIG_TOOLS: readonly SelfConfigToolDef[] = [
  {
    name: "ovo_profile_get",
    description:
      "Read the current user's profile preferences (name, timezone, language, lastUsedModel, favoriteModels).",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_profile_update",
    description: "Update the user's name, timezone, or language (en/zh).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        timezone: { type: "string", description: "IANA timezone, e.g. Asia/Shanghai or UTC." },
        language: { type: "string", enum: ["en", "zh"] },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ovo_models_list",
    description:
      "List all accessible provider credentials across Personal and joined organizations (no API keys returned), plus lastUsedModel and favoriteModels.",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_models_set_default",
    description:
      "Set the user's global cross-channel default chat model (and optional validated reasoning tier).",
    inputSchema: {
      type: "object",
      properties: {
        credentialId: { type: "string" },
        modelId: { type: "string" },
        reasoning: { type: "string" },
      },
      required: ["credentialId", "modelId"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_models_set_subagent",
    description:
      "Set the user's default model for delegate_subagent (e.g. a faster/cheaper model). Pass credentialId=null or modelId=null to clear and inherit the main chat model.",
    inputSchema: {
      type: "object",
      properties: {
        credentialId: { type: ["string", "null"] },
        modelId: { type: ["string", "null"] },
        reasoning: { type: "string" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ovo_models_set_favorites",
    description:
      "Replace the user's synced favorite model list (format: '<credentialId>:<modelId>').",
    inputSchema: {
      type: "object",
      properties: {
        favorites: {
          type: "array",
          items: { type: "string" },
          description: "Array of '<credentialId>:<modelId>' strings.",
        },
      },
      required: ["favorites"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_model_add_credential",
    description:
      "Add a Personal or Organization model provider credential (BYOK). NEVER pass apiKey in arguments — calling this tool automatically opens a secure HITL password modal for the user to enter apiKey.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "Display label, e.g. Google or OpenRouter." },
        provider: {
          type: "string",
          enum: ["openai", "anthropic", "google", "openai_compatible"],
        },
        capability: {
          type: "string",
          enum: ["chat", "voice_realtime"],
        },
        baseUrl: { type: "string", description: "Optional HTTPS base URL for custom/compatible endpoints." },
        modelIds: { type: "array", items: { type: "string" } },
        supportsVision: { type: "boolean" },
        orgId: { type: "string", description: "Optional org ID (requires owner/admin role)." },
      },
      required: ["label", "provider"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_model_delete_credential",
    description:
      "Delete a personal model credential or an organization credential (requires org owner/admin).",
    inputSchema: {
      type: "object",
      properties: {
        credentialId: { type: "string" },
      },
      required: ["credentialId"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_mcp_list",
    description:
      "List Personal and joined-organization remote MCP servers (no secrets returned). Pass targetDevice to list local MCP servers (~/.helloovo/mcp.json) on one of your online paired devices.",
    inputSchema: {
      type: "object",
      properties: {
        targetDevice: {
          type: "string",
          description: "Optional paired device name or ID owned by the user to inspect its local MCP servers.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ovo_mcp_add",
    description:
      "Add a cloud HTTP/SSE MCP server, OR pass targetDevice to add a local stdio/http/sse MCP server to ~/.helloovo/mcp.json on one of your paired devices. NEVER pass secrets in arguments: for cloud bearer servers set authType='bearer'; for device local servers pass secretKeys (env var names for stdio or header names for http/sse) and the server opens a secure HITL password modal.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Namespace slug/name, e.g. github, notion, or blender." },
        transport: { type: "string", enum: ["http", "sse", "stdio"] },
        url: { type: "string", description: "MCP endpoint URL (required for http/sse; localhost allowed only with targetDevice)." },
        authType: { type: "string", enum: ["none", "bearer", "oauth"], description: "Cloud auth type (defaults to 'none' when targetDevice is set)." },
        orgId: { type: "string", description: "Optional organization ID for cloud servers (requires owner/admin role)." },
        targetDevice: { type: "string", description: "Optional online device name or ID owned by the user for local stdio/http/sse MCP." },
        command: { type: "string", description: "Executable for local stdio MCP (e.g. 'uvx', 'npx', 'python3'). Requires targetDevice." },
        args: { type: "array", items: { type: "string" }, description: "Arguments for local stdio MCP command." },
        cwd: { type: "string", description: "Optional working directory for local stdio MCP." },
        env: { type: "object", additionalProperties: { type: "string" }, description: "Non-secret environment variables for local stdio MCP." },
        headers: { type: "object", additionalProperties: { type: "string" }, description: "Non-secret headers for local http/sse MCP." },
        oauth: { type: "boolean", description: "Enable loopback OAuth 2.1 for device-local http/sse MCP." },
        disabled: { type: "boolean" },
        secretKeys: { type: "array", items: { type: "string" }, description: "Optional secret env/header names to collect via secure HITL password modal." },
      },
      required: ["name", "transport"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_mcp_update",
    description:
      "Update a cloud MCP server's name/url/enabled flag, OR pass targetDevice + name to update/disable a local MCP server on one of your paired devices.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Cloud MCP server ID (omit when targetDevice is set)." },
        targetDevice: { type: "string", description: "Optional online device name or ID owned by the user." },
        name: { type: "string" },
        transport: { type: "string", enum: ["http", "sse", "stdio"] },
        url: { type: "string" },
        command: { type: "string" },
        args: { type: "array", items: { type: "string" } },
        cwd: { type: "string" },
        env: { type: "object", additionalProperties: { type: "string" } },
        headers: { type: "object", additionalProperties: { type: "string" } },
        oauth: { type: "boolean" },
        enabled: { type: "boolean" },
        disabled: { type: "boolean" },
        secretKeys: { type: "array", items: { type: "string" } },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ovo_mcp_delete",
    description:
      "Delete a cloud MCP server (by serverId), OR pass targetDevice + name to remove a local MCP server from one of your paired devices.",
    inputSchema: {
      type: "object",
      properties: {
        serverId: { type: "string", description: "Cloud MCP server ID (omit when targetDevice is set)." },
        targetDevice: { type: "string", description: "Optional online device name or ID owned by the user." },
        name: { type: "string", description: "Local MCP server name to remove when targetDevice is set." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ovo_skill_list",
    description: "List all built-in and custom user skills (including enabled flag and source).",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_skill_upsert",
    description:
      "Create or update a reusable skill inside the user's Default Workspace (skills/<id>/SKILL.md) so it becomes readable via read_file.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string", description: "Optional skill directory ID (slug)." },
        name: { type: "string" },
        description: { type: "string" },
        category: { type: "string" },
        content: { type: "string", description: "Full Markdown instructions for the skill." },
        enabled: { type: "boolean" },
      },
      required: ["name", "description", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_skill_toggle",
    description: "Enable or disable a custom user skill.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["id", "enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_skill_delete",
    description: "Delete a custom user skill.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_automation_list",
    description: "List current Heartbeat, Dream, and Cron automation configurations.",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_heartbeat_set",
    description: "Configure the user's periodic Heartbeat check (interval, enabled, prompt, quietHours).",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        interval: { type: "string", enum: ["15m", "30m", "1h", "2h", "4h", "6h", "12h", "24h"] },
        prompt: { type: "string" },
        quietHours: {
          type: "object",
          properties: {
            start: { type: "string" },
            end: { type: "string" },
          },
          additionalProperties: false,
        },
        targetChannel: { type: "string" },
      },
      required: ["enabled", "interval"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_dream_set",
    description: "Configure the user's daily Dream memory consolidation schedule.",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean" },
        timeOfDay: { type: "string", description: "HH:MM 24h format, e.g. 03:00." },
        timezone: { type: "string" },
      },
      required: ["enabled", "timeOfDay"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_cron_create",
    description: "Create a scheduled Cron automation job.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        cronExpression: { type: "string", description: "5-field cron expression, e.g. '0 9 * * *'." },
        timezone: { type: "string" },
        prompt: { type: "string" },
        permissionMode: { type: "string", enum: ["read_only", "ask", "turbo"] },
      },
      required: ["cronExpression", "prompt"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_cron_delete",
    description: "Delete a Cron automation job owned by the user.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string" },
      },
      required: ["jobId"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_org_list",
    description: "List joined organizations, roles, members, groups, and org channel bindings.",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_org_create",
    description: "Create a new organization (the current user becomes owner).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_org_invite_create",
    description: "Create a 7-day invite code for an organization (owner/admin only).",
    inputSchema: {
      type: "object",
      properties: {
        orgId: { type: "string" },
        role: { type: "string", enum: ["member", "admin"] },
        email: { type: "string" },
      },
      required: ["orgId"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_org_group_create",
    description: "Create an access group inside an organization (owner/admin only).",
    inputSchema: {
      type: "object",
      properties: {
        orgId: { type: "string" },
        name: { type: "string" },
      },
      required: ["orgId", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_org_group_delete",
    description: "Delete an access group inside an organization (owner/admin only).",
    inputSchema: {
      type: "object",
      properties: {
        orgId: { type: "string" },
        groupId: { type: "string" },
      },
      required: ["orgId", "groupId"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_channel_list",
    description:
      "List connected Personal and Organization IM channels with ownership scope (org or personal) and enabled state (no tokens returned).",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_channel_add",
    description:
      "Add an Organization IM channel connection (telegram, discord, slack, wecom). Requires orgId where the user is owner or admin. NEVER pass bot tokens or secrets in arguments — calling this tool automatically opens a secure HITL password modal. Personal channels (wechat_ilink, future whatsapp) require Web UI QR login and cannot be added here.",
    inputSchema: {
      type: "object",
      properties: {
        orgId: { type: "string", description: "Organization ID (owner/admin required)." },
        kind: {
          type: "string",
          enum: ["telegram", "discord", "slack", "wecom"],
          description: "Organization channel kind (personal QR channels like wechat_ilink are rejected).",
        },
        name: { type: "string", description: "Display name for the channel connection." },
        enabled: { type: "boolean", description: "Whether to start the channel immediately (default true)." },
      },
      required: ["orgId", "kind", "name"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_channel_toggle",
    description:
      "Enable or disable an existing IM channel connection. Org channels require org owner/admin role; personal channels (e.g. wechat_ilink) can only be toggled by their owner.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
        enabled: { type: "boolean" },
      },
      required: ["connectionId", "enabled"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_channel_delete",
    description:
      "Stop and delete an existing IM channel connection. Org channels require org owner/admin role; personal channels (e.g. wechat_ilink) can only be deleted by their owner.",
    inputSchema: {
      type: "object",
      properties: {
        connectionId: { type: "string" },
      },
      required: ["connectionId"],
      additionalProperties: false,
    },
  },
  {
    name: "ovo_device_list",
    description: "List all accessible owned and shared devices with live online/offline status.",
    inputSchema: EMPTY_OBJ,
  },
  {
    name: "ovo_device_rename",
    description: "Rename a device owned by the current user.",
    inputSchema: {
      type: "object",
      properties: {
        deviceId: { type: "string" },
        name: { type: "string" },
      },
      required: ["deviceId", "name"],
      additionalProperties: false,
    },
  },
];

const SELF_CONFIG_TOOL_NAMES = new Set(SELF_CONFIG_TOOLS.map((tool) => tool.name));

export function isSelfConfigTool(toolName: string): boolean {
  return SELF_CONFIG_TOOL_NAMES.has(toolName);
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

const ORG_MANAGEABLE_CHANNEL_KINDS = ["telegram", "discord", "slack", "wecom"] as const;
type OrgManageableChannelKind = (typeof ORG_MANAGEABLE_CHANNEL_KINDS)[number];
const OrgManageableChannelKindSchema = z.enum(ORG_MANAGEABLE_CHANNEL_KINDS);

function isOrgManageableChannelKind(kind: string): kind is OrgManageableChannelKind {
  return (ORG_MANAGEABLE_CHANNEL_KINDS as readonly string[]).includes(kind);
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

const unwrapDeviceJson = unwrapMcpJsonResult;

async function resolveOwnedOnlineDevice(
  userId: string,
  targetDevice: string,
): Promise<{ ok: true; deviceId: string; deviceName: string } | { ok: false; code: string; message: string }> {
  const allowedDeviceIds = await listAccessibleDeviceIds(userId);
  const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, userId);
  if (resolved.status === "ambiguous") {
    return { ok: false, code: "device_ambiguous", message: createAmbiguousDeviceError(targetDevice, resolved.candidates).message };
  }
  if (resolved.status !== "ok") {
    return { ok: false, code: "device_offline", message: `Device "${targetDevice}" is offline or not accessible` };
  }
  const conn = getDeviceConnections().get(resolved.device.deviceId);
  if (!conn || conn.userId !== userId) {
    return { ok: false, code: "forbidden", message: "Only the device owner may inspect or modify local MCP servers" };
  }
  return { ok: true, deviceId: resolved.device.deviceId, deviceName: resolved.device.name };
}

function slugifyOrg(name: string): string {
  const base = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `${base || "org"}-${generateOpaqueCode(6).toLowerCase()}`;
}

async function listUserOrgIds(userId: string): Promise<string[]> {
  const rows = await db
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  return rows.map((row) => row.orgId);
}

function fail(code: string, message: string) {
  return { ok: false, error: { code, message } };
}

async function loadChannelManager() {
  // Lazy import breaks the circular module graph: ingress -> runtime -> self-tools -> manager.
  return (await import("../channels/manager.js")).channelManager;
}

export async function callSelfConfigTool(
  userId: string,
  toolName: string,
  rawArgs: Record<string, unknown>,
  secretValues?: Record<string, string>,
): Promise<unknown> {
  try {
    switch (toolName) {
      case "ovo_profile_get": {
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
      }

      case "ovo_profile_update": {
        const body = z
          .object({
            name: z.string().trim().min(1).max(120).optional(),
            timezone: z.string().trim().min(1).max(100).optional(),
            language: z.enum(["en", "zh"]).optional(),
          })
          .parse(rawArgs);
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
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: update,
          });
        return { ok: true, updated: body };
      }

      case "ovo_models_list": {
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
      }

      case "ovo_models_set_default": {
        const body = z
          .object({
            credentialId: z.string().min(1),
            modelId: z.string().trim().min(1),
            reasoning: ReasoningTierSchema.optional(),
          })
          .parse(rawArgs);
        const [cred] = await db
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, body.credentialId))
          .limit(1);
        if (!cred) return fail("not_found", "Credential not found");
        if (cred.capability !== "chat") {
          return fail("capability_mismatch", `Credential capability is ${cred.capability}, expected chat`);
        }
        if (cred.userId !== userId) {
          const role = cred.orgId ? await getOrgRole(userId, cred.orgId) : null;
          if (!role) return fail("forbidden", "Credential is not accessible");
        }
        const allowed = findCatalogEntry(body.modelId)?.reasoningLevels ?? [];
        const reasoning = body.reasoning ?? "provider-default";
        if (reasoning !== "provider-default" && allowed.length > 0 && !allowed.includes(reasoning)) {
          return fail(
            "validation_error",
            `Reasoning "${reasoning}" not supported by ${body.modelId}. Allowed: ${allowed.join(", ")}`,
          );
        }
        const ref = { credentialId: cred.id, modelId: body.modelId, reasoning };
        await db
          .insert(userPreferences)
          .values({ userId, lastUsedModelJson: ref })
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: { lastUsedModelJson: ref, updatedAt: new Date() },
          });
        return { ok: true, lastUsedModel: ref };
      }

      case "ovo_models_set_subagent": {
        const body = z
          .object({
            credentialId: z.string().min(1).nullable().optional(),
            modelId: z.string().trim().min(1).nullable().optional(),
            reasoning: ReasoningTierSchema.optional(),
          })
          .parse(rawArgs);
        if (!body.credentialId || !body.modelId) {
          await db
            .insert(userPreferences)
            .values({ userId, subagentModelJson: null })
            .onConflictDoUpdate({
              target: userPreferences.userId,
              set: { subagentModelJson: null, updatedAt: new Date() },
            });
          return { ok: true, subagentModel: null };
        }
        const [cred] = await db
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, body.credentialId))
          .limit(1);
        if (!cred) return fail("not_found", "Credential not found");
        if (cred.capability !== "chat") {
          return fail("capability_mismatch", `Credential capability is ${cred.capability}, expected chat`);
        }
        if (cred.userId !== userId) {
          const role = cred.orgId ? await getOrgRole(userId, cred.orgId) : null;
          if (!role) return fail("forbidden", "Credential is not accessible");
        }
        const allowed = findCatalogEntry(body.modelId)?.reasoningLevels ?? [];
        const reasoning = body.reasoning ?? "provider-default";
        if (reasoning !== "provider-default" && allowed.length > 0 && !allowed.includes(reasoning)) {
          return fail(
            "validation_error",
            `Reasoning "${reasoning}" not supported by ${body.modelId}. Allowed: ${allowed.join(", ")}`,
          );
        }
        const ref = { credentialId: cred.id, modelId: body.modelId, reasoning };
        await db
          .insert(userPreferences)
          .values({ userId, subagentModelJson: ref })
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: { subagentModelJson: ref, updatedAt: new Date() },
          });
        return { ok: true, subagentModel: ref };
      }

      case "ovo_models_set_favorites": {
        const body = z
          .object({
            favorites: z.array(z.string().trim().min(1).max(300)).max(50),
          })
          .parse(rawArgs);
        const deduped = [...new Set(body.favorites)];
        await db
          .insert(userPreferences)
          .values({ userId, favoriteModelsJson: deduped })
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: { favoriteModelsJson: deduped, updatedAt: new Date() },
          });
        return { ok: true, favoriteModels: deduped };
      }

      case "ovo_model_add_credential": {
        const body = z
          .object({
            label: z.string().trim().min(1).max(120),
            provider: ProviderKindSchema,
            capability: ModelCapabilitySchema.default("chat"),
            baseUrl: z.string().url().nullable().optional(),
            modelIds: z.array(z.string().trim().min(1)).optional(),
            supportsVision: z.boolean().optional(),
            orgId: z.string().min(1).optional(),
          })
          .parse(rawArgs);
        if (body.baseUrl) await assertSafeHttpsCredentialUrl(body.baseUrl, { requireHttps: true });
        if (body.orgId) {
          const role = await getOrgRole(userId, body.orgId);
          if (!role || !["owner", "admin"].includes(role)) {
            return fail("forbidden", "Organization owner/admin role required");
          }
        }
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
        return { ok: true, credential: created };
      }

      case "ovo_model_delete_credential": {
        const body = z.object({ credentialId: z.string().min(1) }).parse(rawArgs);
        const [row] = await db
          .select()
          .from(providerCredentials)
          .where(eq(providerCredentials.id, body.credentialId))
          .limit(1);
        if (!row) return fail("not_found", "Credential not found");
        if (row.userId !== userId) {
          const role = row.orgId ? await getOrgRole(userId, row.orgId) : null;
          if (!role || !["owner", "admin"].includes(role)) {
            return fail("forbidden", "Not allowed to delete this credential");
          }
        }
        await db.delete(providerCredentials).where(eq(providerCredentials.id, row.id));
        return { ok: true, deletedId: row.id };
      }

      case "ovo_mcp_list": {
        const targetDevice =
          typeof rawArgs.targetDevice === "string" ? rawArgs.targetDevice.trim() : "";
        if (targetDevice) {
          const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
          if (!dev.ok) return fail(dev.code, dev.message);
          const raw = await callDeviceTool(dev.deviceId, "local_mcp_list", {});
          const parsed = unwrapDeviceJson(raw);
          return { ok: true, targetDevice: dev.deviceName, ...parsed };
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
      }

      case "ovo_mcp_add": {
        const targetDevice =
          typeof rawArgs.targetDevice === "string" ? rawArgs.targetDevice.trim() : "";
        if (targetDevice) {
          const body = z
            .object({
              name: z.string().trim().min(1).max(64),
              transport: z.enum(["stdio", "http", "sse"]),
              command: z.string().min(1).optional(),
              args: z.array(z.string()).optional(),
              cwd: z.string().optional(),
              env: z.record(z.string(), z.string()).optional(),
              url: z.string().url().optional(),
              headers: z.record(z.string(), z.string()).optional(),
              oauth: z.boolean().optional(),
              disabled: z.boolean().optional(),
              secretKeys: z.array(z.string()).optional(),
            })
            .parse(rawArgs);
          const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
          if (!dev.ok) return fail(dev.code, dev.message);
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
          const raw = await callDeviceTool(dev.deviceId, "local_mcp_upsert", {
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
          });
          await refreshDeviceLocalMcpTools(dev.deviceId);
          const parsed = unwrapDeviceJson(raw);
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
              const startParsed = unwrapDeviceJson(startRaw);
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
        const body = z
          .object({
            name: z.string().trim().min(1).max(120),
            url: z.string().url(),
            transport: z.enum(["http", "sse"]),
            authType: z.enum(["none", "bearer", "oauth"]),
            orgId: z.string().min(1).optional(),
          })
          .parse(rawArgs);
        await assertSafeHttpsCredentialUrl(body.url, {
          requireHttps: body.authType !== "none",
        });
        if (body.orgId) {
          const role = await getOrgRole(userId, body.orgId);
          if (!role || !["owner", "admin"].includes(role)) {
            return fail("forbidden", "Organization owner/admin role required");
          }
        }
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
              body.authType === "bearer" && bearerSecret
                ? encryptAtRest(bearerSecret)
                : null,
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
        return {
          ok: true,
          server: created,
          ...(authorizeUrl ? { authorizeUrl } : {}),
          ...(authNote ? { note: authNote } : {}),
        };
      }

      case "ovo_mcp_update": {
        const targetDevice =
          typeof rawArgs.targetDevice === "string" ? rawArgs.targetDevice.trim() : "";
        if (targetDevice) {
          const body = z
            .object({
              name: z.string().trim().min(1).max(64),
              transport: z.enum(["stdio", "http", "sse"]),
              command: z.string().min(1).optional(),
              args: z.array(z.string()).optional(),
              cwd: z.string().optional(),
              env: z.record(z.string(), z.string()).optional(),
              url: z.string().url().optional(),
              headers: z.record(z.string(), z.string()).optional(),
              oauth: z.boolean().optional(),
              enabled: z.boolean().optional(),
              disabled: z.boolean().optional(),
              secretKeys: z.array(z.string()).optional(),
            })
            .parse(rawArgs);
          const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
          if (!dev.ok) return fail(dev.code, dev.message);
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
          const disabled =
            body.disabled !== undefined
              ? body.disabled
              : body.enabled !== undefined
                ? !body.enabled
                : undefined;
          const raw = await callDeviceTool(dev.deviceId, "local_mcp_upsert", {
            name: body.name,
            transport: body.transport,
            ...(body.command ? { command: body.command } : {}),
            ...(body.args ? { args: body.args } : {}),
            ...(body.cwd ? { cwd: body.cwd } : {}),
            ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
            ...(body.url ? { url: body.url } : {}),
            ...(Object.keys(mergedHeaders).length > 0 ? { headers: mergedHeaders } : {}),
            ...(body.oauth !== undefined ? { oauth: body.oauth } : {}),
            ...(disabled !== undefined ? { disabled } : {}),
          });
          await refreshDeviceLocalMcpTools(dev.deviceId);
          return { ok: true, targetDevice: dev.deviceName, ...unwrapDeviceJson(raw) };
        }
        const body = z
          .object({
            serverId: z.string().min(1),
            name: z.string().trim().min(1).max(120).optional(),
            url: z.string().url().optional(),
            enabled: z.boolean().optional(),
          })
          .parse(rawArgs);
        const [row] = await db
          .select()
          .from(mcpServers)
          .where(eq(mcpServers.id, body.serverId))
          .limit(1);
        if (!row) return fail("not_found", "MCP server not found");
        if (row.ownerUserId !== userId) {
          const role = row.orgId ? await getOrgRole(userId, row.orgId) : null;
          if (!role || !["owner", "admin"].includes(role)) {
            return fail("forbidden", "Not allowed to update this MCP server");
          }
        }
        if (body.url) {
          await assertSafeHttpsCredentialUrl(body.url, {
            requireHttps: row.authType !== "none",
          });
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
      }

      case "ovo_mcp_delete": {
        const targetDevice =
          typeof rawArgs.targetDevice === "string" ? rawArgs.targetDevice.trim() : "";
        if (targetDevice) {
          const body = z.object({ name: z.string().trim().min(1).max(64) }).parse(rawArgs);
          const dev = await resolveOwnedOnlineDevice(userId, targetDevice);
          if (!dev.ok) return fail(dev.code, dev.message);
          const raw = await callDeviceTool(dev.deviceId, "local_mcp_remove", {
            name: body.name,
          });
          await refreshDeviceLocalMcpTools(dev.deviceId);
          return { ok: true, targetDevice: dev.deviceName, ...unwrapDeviceJson(raw) };
        }
        const body = z.object({ serverId: z.string().min(1) }).parse(rawArgs);
        const [row] = await db
          .select()
          .from(mcpServers)
          .where(eq(mcpServers.id, body.serverId))
          .limit(1);
        if (!row) return fail("not_found", "MCP server not found");
        if (row.ownerUserId !== userId) {
          const role = row.orgId ? await getOrgRole(userId, row.orgId) : null;
          if (!role || !["owner", "admin"].includes(role)) {
            return fail("forbidden", "Not allowed to delete this MCP server");
          }
        }
        await db.delete(mcpServers).where(eq(mcpServers.id, row.id));
        await cloudMcpHub.invalidateServer(row.id);
        return { ok: true, deletedId: row.id };
      }

      case "ovo_skill_list": {
        const defaultWs = await getOrCreateDefaultWorkspace(userId);
        const all = await listWorkspaceSkills(userId, workspaceStorage, defaultWs.storagePrefix, {
          ensureBuiltins: true,
        });
        return {
          ok: true,
          builtin: all.filter((s) => s.source === "builtin"),
          custom: all.filter((s) => s.source !== "builtin"),
        };
      }

      case "ovo_skill_upsert": {
        const body = z
          .object({
            id: z.string().min(1).max(64).optional(),
            name: z.string().trim().min(1).max(80),
            description: z.string().trim().max(500).default(""),
            category: z.string().trim().max(40).default("Custom"),
            content: z.string().max(100_000),
            enabled: z.boolean().optional(),
          })
          .parse(rawArgs);
        const id = slugifySkillId(body.id ?? body.name);
        const defaultWs = await getOrCreateDefaultWorkspace(userId);
        const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
        const markdown = [
          "---",
          `name: ${JSON.stringify(body.name)}`,
          `description: ${JSON.stringify(body.description)}`,
          `category: ${JSON.stringify(body.category || "Custom")}`,
          ...(body.enabled === false ? ["disabled: true"] : []),
          "---",
          "",
          body.content.trim(),
          "",
        ].join("\n");
        await workspaceStorage.write(key, markdown, "text/markdown");
        await invalidateSkillsIndex(userId, workspaceStorage, defaultWs.storagePrefix);
        return {
          ok: true,
          skill: {
            id,
            name: body.name,
            description: body.description,
            category: body.category || "Custom",
            path: `${SKILLS_DIR}/${id}/SKILL.md`,
            enabled: body.enabled ?? true,
          },
        };
      }

      case "ovo_skill_toggle": {
        const body = z.object({ id: z.string().min(1), enabled: z.boolean() }).parse(rawArgs);
        const id = slugifySkillId(body.id);
        const defaultWs = await getOrCreateDefaultWorkspace(userId);
        const key = `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}/SKILL.md`;
        const buf = await workspaceStorage.read(key);
        if (!buf) return fail("not_found", "Skill not found");
        const parsed = parseSkillFrontmatter(buf.toString("utf8"), id);
        const markdown = [
          "---",
          `name: ${JSON.stringify(parsed.name)}`,
          `description: ${JSON.stringify(parsed.description)}`,
          `category: ${JSON.stringify(parsed.category)}`,
          ...(!body.enabled ? ["disabled: true"] : []),
          "---",
          "",
          parsed.body.trim(),
          "",
        ].join("\n");
        await workspaceStorage.write(key, markdown, "text/markdown");
        await invalidateSkillsIndex(userId, workspaceStorage, defaultWs.storagePrefix);
        return { ok: true, skill: { id, name: parsed.name, enabled: body.enabled } };
      }

      case "ovo_skill_delete": {
        const body = z.object({ id: z.string().min(1) }).parse(rawArgs);
        const id = slugifySkillId(body.id);
        const defaultWs = await getOrCreateDefaultWorkspace(userId);
        const objects = await workspaceStorage.list(
          `${defaultWs.storagePrefix}/${SKILLS_DIR}/${id}`,
          { limit: 1000 },
        );
        if (objects.length === 0) return fail("not_found", "Skill not found");
        for (const obj of objects) {
          await workspaceStorage.delete(obj.key);
        }
        await markBuiltinSkillDeleted(id, workspaceStorage, defaultWs.storagePrefix);
        await invalidateSkillsIndex(userId, workspaceStorage, defaultWs.storagePrefix);
        return { ok: true, deletedId: id };
      }

      case "ovo_automation_list": {
        const [prefs] = await db
          .select({ heartbeatJson: userPreferences.heartbeatJson, dreamJson: userPreferences.dreamJson })
          .from(userPreferences)
          .where(eq(userPreferences.userId, userId))
          .limit(1);
        const crons = await db
          .select()
          .from(automationJobs)
          .where(and(eq(automationJobs.userId, userId), eq(automationJobs.kind, "cron")))
          .orderBy(desc(automationJobs.createdAt));
        return {
          ok: true,
          heartbeat: prefs?.heartbeatJson ?? null,
          dream: prefs?.dreamJson ?? null,
          crons,
        };
      }

      case "ovo_heartbeat_set": {
        const body = HeartbeatConfigSchema.parse(rawArgs);
        await db
          .insert(userPreferences)
          .values({ userId, heartbeatJson: body })
          .onConflictDoUpdate({
            target: userPreferences.userId,
            set: { heartbeatJson: body, updatedAt: new Date() },
          });
        await syncHeartbeatSchedule(userId, body.interval);
        return { ok: true, heartbeat: body };
      }

      case "ovo_dream_set": {
        const body = DreamConfigSchema.parse(rawArgs);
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
      }

      case "ovo_cron_create": {
        const body = z
          .object({
            name: z.string().max(120).optional(),
            cronExpression: z.string().min(5).max(120),
            timezone: z.string().max(80).optional(),
            prompt: z.string().min(1),
            permissionMode: PermissionModeSchema.optional(),
          })
          .parse(rawArgs);
        const permissionMode = body.permissionMode ?? "read_only";
        if (permissionMode === "turbo") {
          return fail(
            "forbidden",
            "Unattended cron jobs cannot use turbo (full access) permission mode",
          );
        }
        const [created] = await db
          .insert(automationJobs)
          .values({
            userId,
            kind: "cron",
            name: body.name ?? null,
            cronExpression: body.cronExpression,
            timezone: body.timezone ?? "UTC",
            prompt: body.prompt,
            permissionMode,
          })
          .returning();
        if (created) {
          await syncCronSchedule({
            jobId: created.id,
            cronExpression: created.cronExpression ?? body.cronExpression,
            timezone: created.timezone,
          });
        }
        return { ok: true, cron: created };
      }

      case "ovo_cron_delete": {
        const body = z.object({ jobId: z.string().min(1) }).parse(rawArgs);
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
      }

      case "ovo_org_list": {
        const memberships = await db
          .select({ orgId: members.organizationId, role: members.role })
          .from(members)
          .where(eq(members.userId, userId));
        if (memberships.length === 0) return { ok: true, organizations: [] };
        const orgIds = memberships.map((m) => m.orgId);
        const orgRows = await db
          .select()
          .from(organizations)
          .where(inArray(organizations.id, orgIds));
        const groups = await db
          .select()
          .from(orgGroups)
          .where(inArray(orgGroups.orgId, orgIds));
        const memberRows = await db
          .select({
            orgId: members.organizationId,
            userId: members.userId,
            role: members.role,
            name: users.name,
            email: users.email,
          })
          .from(members)
          .innerJoin(users, eq(users.id, members.userId))
          .where(inArray(members.organizationId, orgIds));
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
      }

      case "ovo_org_create": {
        const body = z.object({ name: z.string().trim().min(1).max(120) }).parse(rawArgs);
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
      }

      case "ovo_org_invite_create": {
        const body = z
          .object({
            orgId: z.string().min(1),
            role: z.enum(["member", "admin"]).default("member"),
            email: z.string().email().optional(),
          })
          .parse(rawArgs);
        const role = await getOrgRole(userId, body.orgId);
        if (!role || !["owner", "admin"].includes(role)) {
          return fail("forbidden", "Organization owner/admin role required");
        }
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
      }

      case "ovo_org_group_create": {
        const body = z
          .object({
            orgId: z.string().min(1),
            name: z.string().trim().min(1).max(80),
          })
          .parse(rawArgs);
        const role = await getOrgRole(userId, body.orgId);
        if (!role || !["owner", "admin"].includes(role)) {
          return fail("forbidden", "Organization owner/admin role required");
        }
        const [created] = await db
          .insert(orgGroups)
          .values({ id: crypto.randomUUID(), orgId: body.orgId, name: body.name })
          .returning();
        return { ok: true, group: created };
      }

      case "ovo_org_group_delete": {
        const body = z
          .object({
            orgId: z.string().min(1),
            groupId: z.string().min(1),
          })
          .parse(rawArgs);
        const role = await getOrgRole(userId, body.orgId);
        if (!role || !["owner", "admin"].includes(role)) {
          return fail("forbidden", "Organization owner/admin role required");
        }
        await db
          .delete(orgGroups)
          .where(and(eq(orgGroups.id, body.groupId), eq(orgGroups.orgId, body.orgId)));
        return { ok: true, deletedGroupId: body.groupId };
      }

      case "ovo_channel_list": {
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
        const bindingCond =
          orgIds.length > 0
            ? inArray(channelConversationBindings.orgId, orgIds)
            : undefined;
        const orgBindings = bindingCond
          ? await db
              .select({
                id: channelConversationBindings.id,
                orgId: channelConversationBindings.orgId,
                channelType: channelConversationBindings.channelType,
                platformConversationId: channelConversationBindings.platformConversationId,
              })
              .from(channelConversationBindings)
              .where(bindingCond)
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
      }

      case "ovo_channel_add": {
        const body = z
          .object({
            orgId: z.string().trim().min(1),
            kind: OrgManageableChannelKindSchema,
            name: z.string().trim().min(1).max(120),
            enabled: z.boolean().default(true),
          })
          .parse(rawArgs);
        if (!(await requireOrgAdminRole(userId, body.orgId))) {
          return fail("forbidden", "Organization owner/admin role required");
        }
        const requiredFields = requiredCredentialsForKind(body.kind);
        const credentials: Record<string, string> = {};
        const missing: string[] = [];
        for (const field of requiredFields) {
          const val = secretValues?.[field]?.trim();
          if (!val) {
            missing.push(field);
          } else {
            credentials[field] = val;
          }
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
        if (!created) {
          return fail("self_config_error", "Failed to create channel connection");
        }
        if (body.enabled) {
          void loadChannelManager()
            .then((manager) => manager.refreshConnection(created.id))
            .catch(() => undefined);
        }
        return {
          ok: true,
          connection: {
            id: created.id,
            orgId: created.orgId,
            channelType: created.channelType,
            name: created.name,
            status: created.status,
            scope: "org" as const,
            enabled: body.enabled,
            hasCredentials: true,
          },
        };
      }

      case "ovo_channel_toggle": {
        const body = z
          .object({
            connectionId: z.string().trim().min(1),
            enabled: z.boolean(),
          })
          .parse(rawArgs);
        const [row] = await db
          .select()
          .from(channelConnections)
          .where(eq(channelConnections.id, body.connectionId))
          .limit(1);
        if (!row) {
          return fail("not_found", "Channel connection not found");
        }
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
        if (!updated) {
          return fail("not_found", "Channel connection not found");
        }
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
      }

      case "ovo_channel_delete": {
        const body = z
          .object({
            connectionId: z.string().trim().min(1),
          })
          .parse(rawArgs);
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
        if (!row) {
          return fail("not_found", "Channel connection not found");
        }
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
      }

      case "ovo_device_list": {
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
        const live = getDeviceConnections();
        return {
          ok: true,
          devices: rows.map((row) => ({
            ...row,
            online: live.has(row.id),
            shared: row.ownerUserId !== userId,
          })),
        };
      }

      case "ovo_device_rename": {
        const body = z
          .object({
            deviceId: z.string().min(1),
            name: z.string().trim().min(1).max(80),
          })
          .parse(rawArgs);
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
              d.id !== existing.id &&
              d.name.toLowerCase() === body.name.toLowerCase(),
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
      }

      default:
        return fail("tool_not_found", `Unknown self-config tool: ${toolName}`);
    }
  } catch (error) {
    if (error instanceof z.ZodError) {
      return fail(
        "validation_error",
        error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
      );
    }
    return fail(
      error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
        ? (error as { code: string }).code
        : "self_config_error",
      error instanceof Error ? error.message : String(error),
    );
  }
}
