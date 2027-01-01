import type { TriggerSource } from "@helloovo/shared";
import { appendMessage, findConversationById } from "../db/conversation-repo.js";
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
  INTERNAL_DEVICE_RPC_TOOLS,
} from "../mcp/device-gateway.js";
import { AccessDeniedError } from "../security/access.js";
import { checkDevice, deviceGrants, selectDevice } from "./device-target.js";
import { searchCloudToolsForUser } from "./run-resources.js";
import { scoreToolSearchMatch } from "./tool-search.js";
import { workspaceStorage } from "../storage/index.js";
import {
  READ_CHANNEL_ATTACHMENT_TOOL,
  readChannelAttachment,
} from "../channels/attachments.js";
import { callSelfConfigTool, isSelfConfigTool, searchSelfConfigTools } from "./self-tools.js";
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
  isChannel?: boolean;
  boundOnly?: boolean;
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
  "bindDevice" | "callDeviceBuiltin" | "mcpSearchTools" | "resolveMcpTool" | "mcpCallTool" | "sendExternalMessage"
> {
  const { userId, conversationId, isGroupChannel = false } = opts;

  const privateOnly = () => {
    if (isGroupChannel) throw new AccessDeniedError("Private devices and connections are unavailable in group chats.");
  };
  return {
    bindDevice: async (selector, operation) => {
      privateOnly();
      return selectDevice(await deviceGrants(userId), userId, selector, operation, opts.boundOnly).binding;
    },
    callDeviceBuiltin: async (target, toolName, args) => {
      privateOnly();
      const device = await checkDevice(userId, target, toolName);
      return callDeviceTool(device.id, toolName, args, device.ownerUserId);
    },
    mcpSearchTools: async (query, target) => {
      const attachment = READ_CHANNEL_ATTACHMENT_TOOL;
      const channel = opts.isChannel && scoreToolSearchMatch(attachment.name + " " + attachment.description, query) > 0
        ? [attachment] : [];
      if (isGroupChannel) return channel;
      const grants = await deviceGrants(userId);
      const id = target ? selectDevice(grants, userId, target, "mcp").id : undefined;
      const allowed = new Set(grants.filter((g) => g.role === "admin" || g.role === "operator").map((g) => g.id));
      const local = (await listDeviceTools(query, id, allowed, userId)).map((tool) => ({
        name: tool.qualifiedName, description: tool.description, inputSchema: tool.inputSchema,
        deviceId: tool.deviceId, deviceName: tool.deviceName, ownerName: tool.ownerName,
      }));
      return target ? local : [
        ...searchSelfConfigTools(query), ...channel, ...local, ...await searchCloudToolsForUser(userId, query),
      ];
    },
    resolveMcpTool: async (toolName, targetDevice) => {
      if (isSelfConfigTool(toolName) || toolName === READ_CHANNEL_ATTACHMENT_TOOL.name) {
        if (targetDevice) throw new AccessDeniedError("This tool has no device target.");
        return null;
      }
      privateOnly();
      // Never turn an approved remote MCP call into a local one when a
      // matching device has connected during the wait.
      if (opts.boundOnly && !targetDevice) return null;
      const grants = await deviceGrants(userId);
      const allowed = new Set(grants.map((g) => g.id));
      // Handle qualified exec before scanning. Never forward hidden agent RPCs.
      if (toolName.endsWith("__exec") && !opts.boundOnly) {
        const device = selectDevice(grants, userId, toolName.slice(0, -6), "exec");
        if (targetDevice && selectDevice(grants, userId, targetDevice, "exec").id !== device.id) {
          throw new AccessDeniedError("Device target differs from the qualified tool.");
        }
        return { toolName: "exec", targetDevice: device.binding };
      }
      if (targetDevice) {
        const device = selectDevice(grants, userId, targetDevice, "mcp", opts.boundOnly);
        const catalog = await listDeviceTools(undefined, device.id, allowed, userId);
        const match = catalog.find((t) => t.name === toolName || t.qualifiedName === toolName ||
          t.ownerName + "/" + t.deviceName + "__" + t.name === toolName);
        if (!match && toolName !== "exec") throw new AccessDeniedError("Tool unavailable on selected device.");
        return { toolName: match?.name ?? "exec", targetDevice: device.binding };
      }
      const matched = await matchDeviceTool(userId, toolName, allowed);
      if (!matched) return null;
      return { toolName: matched.name, targetDevice: selectDevice(grants, userId, matched.deviceId, "mcp").binding };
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
        const result = await callSelfConfigTool(userId, toolName, args, secretValues, {
          isGroupChannel,
        });
        if (
          opts.onWorkspacesChanged &&
          (toolName === "ovo_folder" || toolName === "ovo_workspace_create" ||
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
          if (isGroupChannel) throw new AccessDeniedError("Only attachments from this chat are available.");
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
      privateOnly();
      if (targetDevice) {
        const device = await checkDevice(userId, targetDevice, "mcp");
        if (INTERNAL_DEVICE_RPC_TOOLS.has(toolName) && toolName !== "exec") {
          throw new AccessDeniedError("Use a public tool.");
        }
        const route = getDeviceLocalMcpRoute(device.id, toolName);
        if (route?.oauth && device.ownerUserId !== userId) {
          throw new AccessDeniedError("This OAuth connection is restricted to the device owner.");
        }
        return route
          ? callDeviceTool(device.id, "local_mcp_call", { server: route.serverName, tool: route.toolName, arguments: args }, device.ownerUserId)
          : callDeviceTool(device.id, toolName, args, device.ownerUserId);
      }
      // An unbound call was admitted as remote MCP. Do not resolve it against
      // a different device catalog after an approval wait.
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
      if (isGroupChannel && targetConversationId !== conversationId) {
        return { ok: false, message: "A group task cannot message a different audience." };
      }
      const target = await findConversationById(targetConversationId);
      if (!target) {
        return { ok: false, message: "Target conversation not found or forbidden" };
      }
      const allowedTarget = target.kind === "channel_mirror"
        ? await import("../channels/inbox.js").then(m => m.isChannelMemberAuthorized(target.id, userId))
        : target.ownerUserId === userId;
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
          sendToConversation: async (convId, text) => {
            const sent = await channelManager.sendToConversation(convId, text, userId);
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
