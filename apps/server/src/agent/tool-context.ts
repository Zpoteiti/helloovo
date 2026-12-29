import { and, eq } from "drizzle-orm";
import type { TriggerSource } from "@helloovo/shared";
import { db } from "../db/index.js";
import { mcpServers, members } from "../db/schema.js";
import { appendMessage, findConversationById } from "../db/conversation-repo.js";
import { decryptAtRest } from "../lib/crypto.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import {
  listAccessibleMcpServers,
  resolveUserMcpBearerToken,
} from "../mcp/oauth.js";
import {
  callDeviceTool,
  createAmbiguousDeviceError,
  getDeviceLocalMcpRoute,
  getOnlineDeviceSnapshot,
  listDeviceTools,
  resolveConnectedDevice,
} from "../mcp/device-gateway.js";
import { listAccessibleDeviceIds } from "../security/access.js";
import { workspaceStorage } from "../storage/index.js";
import {
  READ_CHANNEL_ATTACHMENT_TOOL,
  readChannelAttachment,
} from "../channels/attachments.js";
import { callSelfConfigTool, isSelfConfigTool } from "./self-tools.js";
import type { ToolContext } from "./tools.js";

/** Whether a run trigger executes without a human interactively watching the session. */
export function isUnattendedTrigger(triggerSource: TriggerSource): boolean {
  return (
    triggerSource !== "web" &&
    triggerSource !== "im" &&
    triggerSource !== "approval_resume"
  );
}

/** Project DB `saved_approvals` rows into the permission engine / ToolContext shape. */
export function mapSavedApprovalRows(
  rows: ReadonlyArray<{
    toolPattern: string;
    commandPattern: string | null;
    targetDevice: string | null;
  }>,
): NonNullable<ToolContext["savedApprovals"]> {
  return rows.map((row) => ({
    toolPattern: row.toolPattern,
    commandPattern: row.commandPattern ?? undefined,
    targetDevice: row.targetDevice,
  }));
}

/**
 * Single source of truth for matching an unqualified/qualified device tool name
 * across the caller's accessible online devices (prefers owned device on tie).
 */
async function matchDeviceTool(
  userId: string,
  toolName: string,
  allowedDeviceIds: Set<string>,
): Promise<{ deviceId: string; name: string } | null> {
  const deviceTools = await listDeviceTools(
    undefined,
    undefined,
    allowedDeviceIds,
    userId,
  );
  const matches = deviceTools.filter(
    (tool) => tool.qualifiedName === toolName || tool.name === toolName,
  );
  if (matches.length === 0) return null;
  if (matches.length === 1) {
    return { deviceId: matches[0]!.deviceId, name: matches[0]!.name };
  }
  const owned = matches.filter(
    (m) => getOnlineDeviceSnapshot(m.deviceId)?.userId === userId,
  );
  if (owned.length === 1) {
    return { deviceId: owned[0]!.deviceId, name: owned[0]!.name };
  }
  throw createAmbiguousDeviceError(
    toolName,
    matches.map((m) => ({
      deviceId: m.deviceId,
      name: m.deviceName,
      ownerUserId: getOnlineDeviceSnapshot(m.deviceId)?.userId ?? "",
      ownerName: m.ownerName,
    })),
  );
}

interface SharedToolCallbacksOptions {
  userId: string;
  conversationId: string;
  isGroupChannel?: boolean;
  /** Optional override for durable approval resume secret decryption. */
  resolveSelfConfigSecrets?: (
    secretValues?: Record<string, string>,
  ) => Promise<Record<string, string> | undefined>;
  /** Optional hook invoked after workspace create/share/delete mutates accessible mounts. */
  onWorkspacesChanged?: () => Promise<void>;
}

/**
 * Shared ToolContext dispatch callbacks used by BOTH `runtime.ts` and
 * `approval-resume.ts` so device routing, disambiguation, MCP calls, and
 * outbound channel delivery never drift.
 */
export function createSharedToolCallbacks(
  opts: SharedToolCallbacksOptions,
): Pick<
  ToolContext,
  "callDeviceBuiltin" | "resolveMcpTool" | "mcpCallTool" | "sendExternalMessage"
> {
  const { userId, conversationId, isGroupChannel = false } = opts;

  return {
    callDeviceBuiltin: async (targetDevice, toolName, args) => {
      const allowedDeviceIds = await listAccessibleDeviceIds(userId);
      const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, userId);
      if (resolved.status === "ambiguous") {
        throw createAmbiguousDeviceError(targetDevice, resolved.candidates);
      }
      if (resolved.status !== "ok") {
        throw Object.assign(
          new Error(`Device "${targetDevice}" is offline or not accessible`),
          { code: "device_offline" },
        );
      }
      return callDeviceTool(resolved.device.deviceId, toolName, args);
    },

    resolveMcpTool: async (toolName, targetDevice) => {
      const allowedDeviceIds = await listAccessibleDeviceIds(userId);
      if (targetDevice) {
        const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, userId);
        if (resolved.status === "ambiguous") {
          throw createAmbiguousDeviceError(targetDevice, resolved.candidates);
        }
        if (resolved.status === "ok") {
          const deviceTools = await listDeviceTools(
            undefined,
            resolved.device.deviceId,
            allowedDeviceIds,
            userId,
          );
          const match = deviceTools.find(
            (tool) => tool.qualifiedName === toolName || tool.name === toolName,
          );
          if (match) {
            return { toolName: match.name, targetDevice: resolved.device.deviceId };
          }
        }
        return { toolName, targetDevice };
      }
      const matched = await matchDeviceTool(userId, toolName, allowedDeviceIds);
      return matched ? { toolName: matched.name, targetDevice: matched.deviceId } : null;
    },

    mcpCallTool: async (toolName, args, targetDevice, secretValues) => {
      if (isSelfConfigTool(toolName)) {
        if (isGroupChannel) {
          return {
            ok: false,
            error: {
              code: "forbidden",
              message: "Self-config tools are disabled in group chats.",
            },
          };
        }
        const resolvedSecrets = opts.resolveSelfConfigSecrets
          ? await opts.resolveSelfConfigSecrets(secretValues)
          : secretValues;
        const result = await callSelfConfigTool(userId, toolName, args, resolvedSecrets, {
          isGroupChannel,
        });
        if (
          opts.onWorkspacesChanged &&
          (toolName === "ovo_workspace_create" ||
            toolName === "ovo_workspace_share" ||
            toolName === "ovo_workspace_delete") &&
          result &&
          typeof result === "object" &&
          (result as { ok?: unknown }).ok === true
        ) {
          await opts.onWorkspacesChanged().catch((err) => console.warn("[tool-context] workspace refresh failed", err));
        }
        return result;
      }
      if (toolName === READ_CHANNEL_ATTACHMENT_TOOL.name) {
        const requestedConversationId =
          typeof args.conversation_id === "string" && args.conversation_id
            ? args.conversation_id
            : conversationId;
        if (requestedConversationId !== conversationId) {
          const targetConv = await findConversationById(requestedConversationId);
          if (!targetConv || targetConv.ownerUserId !== userId) {
            return {
              ok: false,
              error: {
                code: "forbidden",
                message: "Conversation is not accessible from this run",
              },
            };
          }
        }
        const messageId =
          typeof args.message_id === "string" && args.message_id
            ? args.message_id
            : undefined;
        const attachmentIndex =
          typeof args.attachment_index === "number" &&
          Number.isFinite(args.attachment_index)
            ? args.attachment_index
            : 0;
        return readChannelAttachment({
          conversationId: requestedConversationId,
          messageId,
          attachmentIndex,
          storage: workspaceStorage,
          userId,
        });
      }
      const allowedDeviceIds = await listAccessibleDeviceIds(userId);
      if (targetDevice) {
        const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, userId);
        if (resolved.status === "ambiguous") {
          throw createAmbiguousDeviceError(targetDevice, resolved.candidates);
        }
        if (resolved.status !== "ok") {
          throw Object.assign(
            new Error(`Device "${targetDevice}" is offline or not accessible`),
            { code: "device_offline" },
          );
        }
        const localRoute = getDeviceLocalMcpRoute(resolved.device.deviceId, toolName, userId);
        if (localRoute) {
          return callDeviceTool(resolved.device.deviceId, "local_mcp_call", {
            server: localRoute.serverName,
            tool: localRoute.toolName,
            arguments: args,
          });
        }
        const rawRoute = getDeviceLocalMcpRoute(resolved.device.deviceId, toolName);
        if (rawRoute?.oauth && getOnlineDeviceSnapshot(resolved.device.deviceId)?.userId !== userId) {
          throw Object.assign(
            new Error("This OAuth-authenticated local MCP server is restricted to the device owner."),
            { code: "forbidden" },
          );
        }
        return callDeviceTool(resolved.device.deviceId, toolName, args);
      }
      const matched = await matchDeviceTool(userId, toolName, allowedDeviceIds);
      if (matched) {
        const localRoute = getDeviceLocalMcpRoute(matched.deviceId, matched.name, userId);
        if (localRoute) {
          return callDeviceTool(matched.deviceId, "local_mcp_call", {
            server: localRoute.serverName,
            tool: localRoute.toolName,
            arguments: args,
          });
        }
        return callDeviceTool(matched.deviceId, matched.name, args);
      }
      const servers = await listAccessibleMcpServers(userId);
      for (const server of servers) {
        const prefix = `${server.name}__`;
        if (!toolName.startsWith(prefix)) continue;
        const bearerToken = await resolveUserMcpBearerToken(userId, server);
        if (server.authType === "oauth" && !bearerToken) {
          throw Object.assign(
            new Error(`OAuth authorization required for MCP server "${server.name}". Connect it in MCP & Skills.`),
            { code: "oauth_required" },
          );
        }
        return cloudMcpHub.callTool(
          {
            userId,
            serverId: server.id,
            url: server.url,
            transport: server.transport === "sse" ? "sse" : "http",
            bearerToken,
          },
          toolName.slice(prefix.length),
          args,
        );
      }
      throw Object.assign(new Error(`Tool not found: ${toolName}`), {
        code: "tool_not_found",
      });
    },

    sendExternalMessage: async (message) => {
      const targetConversationId = message.conversationId ?? conversationId;
      const target = await findConversationById(targetConversationId);
      if (!target) {
        return { ok: false, message: "Target conversation not found or forbidden" };
      }
      let allowedTarget = target.ownerUserId === userId;
      if (!allowedTarget && target.kind === "channel_mirror") {
        if (target.id === conversationId) {
          allowedTarget = true;
        } else if (target.orgId) {
          const [member] = await db
            .select({ id: members.id })
            .from(members)
            .where(
              and(
                eq(members.userId, userId),
                eq(members.organizationId, target.orgId),
              ),
            )
            .limit(1);
          allowedTarget = Boolean(member);
        }
      }
      if (!allowedTarget) {
        return { ok: false, message: "Target conversation not found or forbidden" };
      }
      if (target.kind === "channel_mirror") {
        const { channelManager } = await import("../channels/manager.js");
        const { persistProactiveChannelMessage } = await import(
          "../channels/outbound.js"
        );
        const result = await persistProactiveChannelMessage({
          targetConversationId: target.id,
          userId,
          channel: message.channel,
          text: message.text,
          appendMessage: async (input) =>
            appendMessage({
              conversationId: input.conversationId,
              role: input.role,
              partsJson: input.partsJson,
              userId: input.userId,
            }),
          sendToConversation: async (convId, text, channel) => {
            const sent = await channelManager.sendToConversation(convId, text, channel);
            return { ok: sent.ok, error: sent.error };
          },
        });
        return { ok: result.ok, message: result.message };
      }
      await appendMessage({
        conversationId: target.id,
        role: "assistant",
        partsJson: [{ type: "text", text: message.text }],
        userId,
      });
      return { ok: true, message: `Delivered via ${message.channel}` };
    },
  };
}
