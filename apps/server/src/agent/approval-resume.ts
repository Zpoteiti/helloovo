import { and, eq, isNull, lt, or } from "drizzle-orm";
import {
  OVO_TARGET_DEVICE_PARAM,
  type ModelRef,
  type PermissionMode,
  type TriggerSource,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  agentRuns,
  mcpServers,
  members,
  pendingApprovals,
  savedApprovals,
  type PendingApproval,
} from "../db/schema.js";
import {
  appendMessage,
  findActiveRun,
  findConversationById,
  listMessages,
} from "../db/conversation-repo.js";
import { decryptAtRest, verifyApprovalSignature } from "../lib/crypto.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import {
  callDeviceTool,
  createAmbiguousDeviceError,
  getDeviceConnections,
  listDeviceTools,
  resolveConnectedDevice,
} from "../mcp/device-gateway.js";
import { listAccessibleDeviceIds } from "../security/access.js";
import { workspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { approvalSignaturePayload } from "./approvals.js";
import { eventBus } from "./event-bus.js";
import { createSandboxProvider, type SandboxInstance } from "./sandbox.js";
import {
  FROZEN_TOOL_NAMES,
  executeFrozenTool,
  type ToolContext,
} from "./tools.js";
import { callSelfConfigTool, isSelfConfigTool } from "./self-tools.js";
import { startApprovalResumeRun } from "./runtime.js";

function isFrozenToolName(name: string): boolean {
  return (FROZEN_TOOL_NAMES as readonly string[]).includes(name);
}

export type ApprovalResumeOutcome =
  | "executed"
  | "rejected"
  | "skipped"
  | "cancelled";

function toolResultOutput(result: unknown): Record<string, unknown> {
  if (typeof result === "string") {
    return { type: "text", value: result };
  }
  if (
    result &&
    typeof result === "object" &&
    "type" in result &&
    typeof (result as { type?: unknown }).type === "string" &&
    ["text", "json", "error-text", "error-json", "content", "execution-denied"].includes(
      (result as { type: string }).type,
    )
  ) {
    return result as Record<string, unknown>;
  }
  return { type: "json", value: result ?? null };
}

export function buildSyntheticApprovalToolResult(
  approval: Pick<PendingApproval, "toolCallId" | "toolName">,
  text: string,
): Record<string, unknown> {
  return {
    type: "tool-result",
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    output: { type: "text", value: text },
  };
}

export function isApprovalSupersededByNewerMessage(
  approvalCreatedAt: Date,
  messages: Array<{ role: string; createdAt: Date }>,
): boolean {
  return messages.some(
    (message) =>
      message.role === "user" &&
      message.createdAt.getTime() > approvalCreatedAt.getTime(),
  );
}

function hasAssistantToolCall(
  rows: Array<{ role: string; partsJson: unknown[] }>,
  toolCallId: string,
): boolean {
  return rows.some((row) => {
    if (row.role !== "assistant") return false;
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    return parts.some(
      (part) =>
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "tool-call" &&
        (part as { toolCallId?: unknown }).toolCallId === toolCallId,
    );
  });
}

async function ensureAssistantToolCallMessage(
  approval: PendingApproval,
  userId: string,
  messages: Array<{ role: string; partsJson: unknown[] }>,
): Promise<void> {
  if (hasAssistantToolCall(messages, approval.toolCallId)) return;
  await appendMessage({
    conversationId: approval.conversationId,
    role: "assistant",
    partsJson: [
      {
        type: "tool-call",
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        input: approval.argumentsJson ?? {},
      },
    ],
    userId,
  });
}

async function hasToolResultForCall(
  conversationId: string,
  toolCallId: string,
): Promise<boolean> {
  const rows = await listMessages(conversationId);
  for (const row of rows) {
    if (row.role !== "tool") continue;
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    for (const part of parts) {
      if (
        part &&
        typeof part === "object" &&
        (part as { type?: unknown }).type === "tool-result" &&
        (part as { toolCallId?: unknown }).toolCallId === toolCallId
      ) {
        return true;
      }
    }
  }
  return false;
}

async function executeApprovedTool(
  approval: PendingApproval,
  run: {
    id: string;
    conversationId: string;
    userId: string;
    permissionMode: PermissionMode;
    triggerSource: TriggerSource;
  },
): Promise<unknown> {
  const defaultWs = await getOrCreateDefaultWorkspace(run.userId);
  const workspacePrefix = defaultWs.storagePrefix;
  const savedApprovalRows = await db
    .select({
      toolPattern: savedApprovals.toolPattern,
      commandPattern: savedApprovals.commandPattern,
      targetDevice: savedApprovals.targetDevice,
    })
    .from(savedApprovals)
    .where(eq(savedApprovals.userId, run.userId));

  const sandboxProvider = createSandboxProvider();
  let sandbox: SandboxInstance | null = null;
  let sandboxPromise: Promise<SandboxInstance> | null = null;
  const cleanupSandbox = async () => {
    if (!sandbox) return;
    try {
      await sandbox.kill();
    } catch {
      // best effort
    }
    try {
      await sandbox.close();
    } catch {
      // best effort
    }
    sandbox = null;
  };

  const ctx: ToolContext = {
    runId: run.id,
    conversationId: approval.conversationId,
    userId: run.userId,
    permissionMode: run.permissionMode,
    unattended:
      run.triggerSource !== "web" &&
      run.triggerSource !== "im" &&
      run.triggerSource !== "approval_resume",
    triggerSource: run.triggerSource,
    workspaceId: defaultWs.id,
    workspacePrefix,
    storage: workspaceStorage,
    sandboxProvider,
    getSandbox: async () => {
      if (sandbox) return sandbox;
      if (!sandboxPromise) {
        sandboxPromise = sandboxProvider
          .create({
            workspaceId: workspacePrefix,
            env: { OVO_WORKSPACE: "/workspace" },
          })
          .then((instance) => {
            sandbox = instance;
            return instance;
          })
          .catch((error) => {
            sandboxPromise = null;
            throw error;
          });
      }
      return sandboxPromise;
    },
    emit: (payload) => eventBus.append(run.id, payload),
    requestApproval: async () => ({
      approved: false,
      reason: "approval_resume_requires_new_approval",
    }),
    preApprovedToolCallIds: new Set([approval.toolCallId]),
    savedApprovals: savedApprovalRows.map((row) => ({
      toolPattern: row.toolPattern,
      commandPattern: row.commandPattern ?? undefined,
      targetDevice: row.targetDevice,
    })),
    callDeviceBuiltin: async (targetDevice, toolName, args) => {
      const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
      const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, run.userId);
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
    mcpSearchTools: async (query, targetDevice) => {
      const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
      const deviceTools = await listDeviceTools(
        query,
        targetDevice,
        allowedDeviceIds,
        run.userId,
      );
      return deviceTools.map((tool) => ({
        name: tool.qualifiedName,
        description: tool.description,
        inputSchema: tool.inputSchema,
        deviceId: tool.deviceId,
        deviceName: tool.deviceName,
        ownerName: tool.ownerName,
      }));
    },
    resolveMcpTool: async (toolName, targetDevice) => {
      const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
      if (targetDevice) {
        const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, run.userId);
        if (resolved.status === "ambiguous") {
          throw createAmbiguousDeviceError(targetDevice, resolved.candidates);
        }
        if (resolved.status === "ok") {
          const deviceTools = await listDeviceTools(
            undefined,
            resolved.device.deviceId,
            allowedDeviceIds,
            run.userId,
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
      const deviceTools = await listDeviceTools(
        undefined,
        undefined,
        allowedDeviceIds,
        run.userId,
      );
      const deviceMatches = deviceTools.filter(
        (tool) => tool.qualifiedName === toolName || tool.name === toolName,
      );
      if (deviceMatches.length === 1) {
        return { toolName: deviceMatches[0]!.name, targetDevice: deviceMatches[0]!.deviceId };
      }
      if (deviceMatches.length > 1) {
        const owned = deviceMatches.filter(
          (m) => getDeviceConnections().get(m.deviceId)?.userId === run.userId,
        );
        if (owned.length === 1) {
          return { toolName: owned[0]!.name, targetDevice: owned[0]!.deviceId };
        }
        throw createAmbiguousDeviceError(
          toolName,
          deviceMatches.map((m) => ({
            deviceId: m.deviceId,
            name: m.deviceName,
            ownerUserId: getDeviceConnections().get(m.deviceId)?.userId ?? "",
            ownerName: m.ownerName,
          })),
        );
      }
      return null;
    },
    mcpCallTool: async (toolName, args, targetDevice, secretValues) => {
      if (isSelfConfigTool(toolName)) {
        let resolvedSecrets = secretValues;
        if (!resolvedSecrets && approval.secretValuesEncrypted) {
          try {
            resolvedSecrets = JSON.parse(
              decryptAtRest(approval.secretValuesEncrypted),
            ) as Record<string, string>;
          } catch {
            resolvedSecrets = undefined;
          }
          await db
            .update(pendingApprovals)
            .set({ secretValuesEncrypted: null })
            .where(eq(pendingApprovals.id, approval.id))
            .catch(() => undefined);
        }
        return callSelfConfigTool(run.userId, toolName, args, resolvedSecrets);
      }
      const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
      if (targetDevice) {
        const resolved = resolveConnectedDevice(targetDevice, allowedDeviceIds, run.userId);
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
      }
      const deviceTools = await listDeviceTools(
        undefined,
        undefined,
        allowedDeviceIds,
        run.userId,
      );
      const deviceMatches = deviceTools.filter(
        (tool) => tool.qualifiedName === toolName || tool.name === toolName,
      );
      if (deviceMatches.length === 1) {
        return callDeviceTool(deviceMatches[0]!.deviceId, deviceMatches[0]!.name, args);
      }
      if (deviceMatches.length > 1) {
        const owned = deviceMatches.filter(
          (m) => getDeviceConnections().get(m.deviceId)?.userId === run.userId,
        );
        if (owned.length === 1) {
          return callDeviceTool(owned[0]!.deviceId, owned[0]!.name, args);
        }
        throw createAmbiguousDeviceError(
          toolName,
          deviceMatches.map((m) => ({
            deviceId: m.deviceId,
            name: m.deviceName,
            ownerUserId: getDeviceConnections().get(m.deviceId)?.userId ?? "",
            ownerName: m.ownerName,
          })),
        );
      }
      const servers = await db
        .select()
        .from(mcpServers)
        .where(and(eq(mcpServers.ownerUserId, run.userId), eq(mcpServers.enabled, true)));
      for (const server of servers) {
        const prefix = `${server.name}__`;
        if (!toolName.startsWith(prefix)) continue;
        const bearerToken = server.encryptedSecret
          ? decryptAtRest(server.encryptedSecret)
          : undefined;
        return cloudMcpHub.callTool(
          {
            userId: run.userId,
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
      const targetConversationId = message.conversationId ?? approval.conversationId;
      const target = await findConversationById(targetConversationId);
      if (!target) {
        return { ok: false, message: "Target conversation not found or forbidden" };
      }
      let allowedTarget = target.ownerUserId === run.userId;
      if (!allowedTarget && target.kind === "channel_mirror") {
        if (target.id === approval.conversationId) {
          allowedTarget = true;
        } else if (target.orgId) {
          const [member] = await db
            .select({ id: members.id })
            .from(members)
            .where(
              and(
                eq(members.userId, run.userId),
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
          userId: run.userId,
          channel: message.channel,
          text: message.text,
          appendMessage: async (input) =>
            appendMessage({
              conversationId: input.conversationId,
              role: input.role,
              partsJson: input.partsJson,
              userId: input.userId,
            }),
          sendToConversation: async (conversationId, text, channel) => {
            const sent = await channelManager.sendToConversation(
              conversationId,
              text,
              channel,
            );
            return { ok: sent.ok, error: sent.error };
          },
        });
        return { ok: result.ok, message: result.message };
      }
      await appendMessage({
        conversationId: target.id,
        role: "assistant",
        partsJson: [{ type: "text", text: message.text }],
        userId: run.userId,
      });
      return { ok: true, message: `Delivered via ${message.channel}` };
    },
  };

  const targetDevice = approval.targetDevice ?? null;
  const storedArgs =
    approval.argumentsJson && typeof approval.argumentsJson === "object"
      ? approval.argumentsJson
      : {};
  const isFrozenBuiltin = isFrozenToolName(approval.toolName);
  const toolName = isFrozenBuiltin ? approval.toolName : "call_tool";
  const input = isFrozenBuiltin
    ? {
        ...storedArgs,
        ...(targetDevice ? { [OVO_TARGET_DEVICE_PARAM]: targetDevice } : {}),
      }
    : {
        tool_name: approval.toolName,
        arguments: storedArgs,
        ...(targetDevice ? { [OVO_TARGET_DEVICE_PARAM]: targetDevice } : {}),
      };

  try {
    return await executeFrozenTool(ctx, toolName, input, approval.toolCallId);
  } catch (error) {
    return {
      ok: false,
      error: {
        code:
          error && typeof error === "object" && "code" in error
            ? String((error as { code?: unknown }).code)
            : "tool_error",
        message: error instanceof Error ? error.message : String(error),
      },
    };
  } finally {
    await cleanupSandbox();
  }
}

/**
 * Durable cross-restart approval resume. Idempotent: if a tool-result for the
 * approval's toolCallId already exists, or the approval was superseded by a
 * newer user message, the job becomes a no-op.
 */
export async function processApprovalResume(
  approvalId: string,
): Promise<ApprovalResumeOutcome> {
  const [approval] = await db
    .select()
    .from(pendingApprovals)
    .where(eq(pendingApprovals.id, approvalId))
    .limit(1);
  if (!approval) return "skipped";
  if (
    !verifyApprovalSignature(
      approvalSignaturePayload(approval),
      approval.hmacSignature,
    )
  ) {
    return "skipped";
  }

  let status = approval.status;
  if (status === "pending") {
    if (approval.expiresAt.getTime() > Date.now()) return "skipped";
    status = "expired";
    await db
      .update(pendingApprovals)
      .set({
        status,
        decisionReason: approval.decisionReason ?? "approval_expired",
        secretValuesEncrypted: null,
        resolvedAt: new Date(),
      })
      .where(
        and(
          eq(pendingApprovals.id, approval.id),
          eq(pendingApprovals.status, "pending"),
        ),
      );
  }

  if (
    status === "approved" &&
    approval.decidedByUserId !== approval.requiredApproverUserId
  ) {
    return "skipped";
  }

  const [run] = await db
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, approval.runId))
    .limit(1);
  if (!run) return "skipped";
  const conversation = await findConversationById(approval.conversationId);
  if (!conversation) return "skipped";
  if (await hasToolResultForCall(approval.conversationId, approval.toolCallId)) {
    return "skipped";
  }

  // Atomically claim the run lease before executing side-effectful tools so
  // concurrent workers or pg-boss retries cannot execute the same approval twice.
  const now = new Date();
  const resumeLeaseOwner = `approval_resume:${approval.id}:${crypto.randomUUID()}`;
  const resumeLeaseUntil = new Date(now.getTime() + 5 * 60_000);
  const [claimedRun] = await db
    .update(agentRuns)
    .set({
      leaseOwner: resumeLeaseOwner,
      leaseExpiresAt: resumeLeaseUntil,
      updatedAt: now,
    })
    .where(
      and(
        eq(agentRuns.id, run.id),
        or(
          isNull(agentRuns.leaseOwner),
          lt(agentRuns.leaseExpiresAt, now),
        ),
      ),
    )
    .returning({ id: agentRuns.id });
  if (!claimedRun) return "skipped";

  try {
    if (await hasToolResultForCall(approval.conversationId, approval.toolCallId)) {
      return "skipped";
    }

    const messages = await listMessages(approval.conversationId);
    const superseded =
      isApprovalSupersededByNewerMessage(approval.createdAt, messages) ||
      run.status === "cancelled" ||
      run.status === "interrupted";
    if (superseded) {
      if (run.status === "waiting_approval" || run.status === "running" || run.status === "queued") {
        await db
          .update(agentRuns)
          .set({
            status: "cancelled",
            finishedAt: new Date(),
            leaseOwner: null,
            leaseExpiresAt: null,
            updatedAt: new Date(),
          })
          .where(eq(agentRuns.id, run.id));
      }
      await ensureAssistantToolCallMessage(approval, run.userId, messages);
      await appendMessage({
        conversationId: approval.conversationId,
        role: "tool",
        partsJson: [
          buildSyntheticApprovalToolResult(
            approval,
            "Approval resume cancelled because a newer message arrived; no action was taken.",
          ),
        ],
        userId: run.userId,
      });
      return "cancelled";
    }

    let resultPart: Record<string, unknown>;
    if (status === "approved") {
      const result = await executeApprovedTool(approval, run);
      resultPart = {
        type: "tool-result",
        toolCallId: approval.toolCallId,
        toolName: approval.toolName,
        output: toolResultOutput(result),
      };
    } else {
      const reason = approval.decisionReason ? ` (${approval.decisionReason})` : "";
      resultPart = buildSyntheticApprovalToolResult(
        approval,
        `Approval ${status}${reason}; no action was taken.`,
      );
    }

    await ensureAssistantToolCallMessage(approval, run.userId, messages);
    await appendMessage({
      conversationId: approval.conversationId,
      role: "tool",
      partsJson: [resultPart],
      userId: run.userId,
    });

    if (["waiting_approval", "running", "queued"].includes(run.status)) {
      await db
        .update(agentRuns)
        .set({
          status: "completed",
          finishedAt: new Date(),
          leaseOwner: null,
          leaseExpiresAt: null,
          updatedAt: new Date(),
        })
        .where(eq(agentRuns.id, run.id));
    }
    eventBus.appendDone(run.id, "completed");

    const active = await findActiveRun(approval.conversationId);
    if (!active) {
      await startApprovalResumeRun({
        conversationId: approval.conversationId,
        userId: run.userId,
        model: (run.modelJson as ModelRef | null) ?? conversation.lastUsedModelJson,
        permissionMode: run.permissionMode ?? conversation.permissionMode,
      });
    }
    return status === "approved" ? "executed" : "rejected";
  } finally {
    await db
      .update(agentRuns)
      .set({
        leaseOwner: null,
        leaseExpiresAt: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(agentRuns.id, run.id),
          eq(agentRuns.leaseOwner, resumeLeaseOwner),
        ),
      )
      .catch(() => undefined);
  }
}

/**
 * Queue the durable resume job. When pg-boss is unavailable (single-node/dev
 * fallback), process the approval directly in the background.
 */
export async function queueApprovalResume(
  approvalId: string,
  enqueue: (approvalId: string) => Promise<string | null>,
  fallback: (approvalId: string) => Promise<unknown>,
): Promise<"queued" | "fallback"> {
  const jobId = await enqueue(approvalId);
  if (jobId) return "queued";
  void fallback(approvalId).catch((error) => {
    console.error("[approvals] durable fallback resume failed", error);
  });
  return "fallback";
}
