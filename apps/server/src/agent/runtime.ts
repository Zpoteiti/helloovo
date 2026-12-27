import { and, desc, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import { ToolLoopAgent, stepCountIs, type ModelMessage } from "ai";
import {
  OVO_TARGET_DEVICE_PARAM,
  findProviderPresetForCredential,
  isReservedCloudTarget,
  type ModelRef,
  type PermissionMode,
  type ProviderKind,
  type RunStreamEvent,
  type SendMessageInput,
  type ToolResultImage,
  type TriggerSource,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  agentRuns,
  backgroundTasks,
  conversations,
  deviceStatusEvents,
  devices,
  mcpServers,
  members,
  modelEndpoints,
  pendingApprovals,
  pendingMessages,
  resourceShares,
  savedApprovals,
  userPreferences,
  usageLedger,
  users,
  workspaces,
} from "../db/schema.js";
import {
  appendMessage,
  appendMessagesAtomic,
  findActiveRun,
  findConversationById,
  listMessages,
} from "../db/conversation-repo.js";
import {
  approvalManager,
  approvalSignaturePayload,
  cancelPendingApprovalsForConversation,
} from "./approvals.js";
import { eventBus, type RunEventInput } from "./event-bus.js";
import {
  createFrozenTools,
  extractCobrowserScreenshot,
  type ToolContext,
} from "./tools.js";
import { createSharedToolCallbacks } from "./tool-context.js";
import { extractReadImage, extractReadPdf } from "./read-format.js";
import {
  BACKGROUND_EXEC_TIMEOUT_MS,
  MAX_BACKGROUND_WAKEUP_DEPTH,
  cancelBackgroundTasksForParentRun,
  clearRunWakeups,
  countWakeupDepth,
  drainRunWakeups,
  enqueueRunWakeup,
  formatBackgroundTaskNotice,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";
import {
  createManageTasksHandler,
  createRunSubagentHandler,
  resolvePdfSupport,
  resolveVisionSupport,
  unwrapMcpPayload,
} from "./subagent-runner.js";
import { hasActiveVoiceCall } from "../voice/registry.js";
import {
  SELF_CONFIG_TOOLS,
  isSelfConfigTool,
  searchSelfConfigTools,
} from "./self-tools.js";
import {
  filterSkillsForPrompt,
  invalidateSkillsIndex,
  listWorkspaceSkills,
  shouldInvalidateSkillsForPath,
} from "../skills/registry.js";
import { createSandboxProvider, type SandboxInstance } from "./sandbox.js";
import {
  SandboxSyncSession,
  resolveSandboxMountPlans,
  type SandboxMountPlan,
} from "./sandbox-sync.js";
import {
  registerActiveSandbox,
  unregisterActiveSandbox,
} from "./sandbox-registry.js";
import { normalizeMessagesForProvider, resolveReasoningOption } from "./message-normalizer.js";
import { computeUsageCost, findCatalogEntry, resolveUsageRates } from "../models/catalog.js";
import { createLanguageModel } from "../models/registry.js";
import { workspaceStorage } from "../storage/index.js";
import { decryptAtRest, signApprovalPayload } from "../lib/crypto.js";
import {
  INTERNAL_DEVICE_RPC_TOOLS,
  getDeviceConnections,
  listDeviceTools,
} from "../mcp/device-gateway.js";
import {
  buildTrailingDynamicContext,
  type DeviceStatusEventLike,
} from "./device-updates.js";
import { listAccessibleDeviceIds, listAccessibleWorkspacesForUser } from "../security/access.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import { getMemoryDocuments } from "../memory/service.js";
import {
  buildApprovalDeepLink,
  buildConversationDeepLink,
  sendPushToUser,
} from "../notifications/web-push.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { withLangfuseTrace } from "../observability/langfuse.js";
import {
  activeRunCount as countActiveRuns,
  getActiveRunHandle,
  hasActiveRunHandle,
  registerActiveRun,
  unregisterActiveRun,
} from "./active-runs.js";
import {
  appendTrailingUserContext,
  buildSystemInstructions,
  hydrateModelMessages,
} from "./message-mapping.js";
import { isGroupChannelConversation } from "../channels/formatting.js";
import { READ_CHANNEL_ATTACHMENT_TOOL } from "../channels/attachments.js";
import {
  fetchPricingOverride,
  resolveChatCredential,
  resolveModelRef,
  searchCloudToolsForUser,
  validateReasoningForModel,
} from "./run-resources.js";
import { reapStaleRuns } from "./reaper.js";
import { scoreToolSearchMatch } from "./tool-search.js";

const REPLICA_ID = `replica_${crypto.randomUUID()}`;
const LEASE_DURATION_MS = 60_000;
const LEASE_HEARTBEAT_MS = 20_000;
const APPROVAL_TIMEOUT_MS = 10 * 60_000;

function serializeToolOutputForPersistence(
  output: unknown,
  images?: ToolResultImage[],
): unknown {
  const shot = extractCobrowserScreenshot(output);
  if (shot) {
    return {
      type: "json",
      value: {
        ok: true,
        result: { ...shot.metadata, dataOmitted: true },
        ...(images && images.length > 0 ? { images } : {}),
      },
    };
  }
  const readImg = extractReadImage(output);
  if (readImg) {
    return {
      type: "json",
      value: {
        ok: true,
        type: "image",
        path: readImg.path,
        mime: readImg.mime,
        sizeBytes: readImg.sizeBytes,
        dataOmitted: true,
      },
    };
  }
  const readPdf = extractReadPdf(output);
  if (readPdf) {
    return {
      type: "json",
      value: {
        ok: true,
        type: "pdf",
        path: readPdf.path,
        mime: readPdf.mime,
        sizeBytes: readPdf.sizeBytes,
        dataOmitted: true,
      },
    };
  }
  if (output && typeof output === "object" && "type" in (output as object)) {
    return output;
  }
  return { type: "json", value: output ?? null };
}

export function resolveMirrorFallbackReply(input: {
  conversationKind: string;
  triggerSource: TriggerSource;
  sourceRef?: string | null;
  status: "completed" | "failed" | "cancelled" | "interrupted";
  lastAssistantText: string;
  error?: { code: string; message: string };
}): string | null {
  if (input.conversationKind !== "channel_mirror") return null;
  const isDetachedRun =
    input.triggerSource === "approval_resume" ||
    input.triggerSource === "heartbeat" ||
    input.sourceRef === "restart_resume";
  if (!isDetachedRun) {
    return null;
  }
  if (input.status === "cancelled" || input.status === "interrupted") return null;
  const trimmed = input.lastAssistantText.trim();
  if (trimmed && trimmed !== "NO_ACTION" && trimmed !== "no_reply") {
    return trimmed;
  }
  if (input.status === "failed") {
    if (input.error?.message?.trim()) {
      return `Sorry, I hit an error (${input.error.code}): ${input.error.message.trim().slice(0, 300)}`;
    }
    return "Sorry, I couldn't complete that request. Please check the model configuration and try again.";
  }
  return null;
}

function emit(runId: string, payload: RunEventInput): RunStreamEvent {
  return eventBus.append(runId, payload);
}

async function attachDynamicTrailingContext(input: {
  history: ModelMessage[];
  conversationId: string;
  userId: string;
  lastDeviceEventAt: Date | null;
  timezone: string;
  isGroupChannel?: boolean;
  defaultSubagentModel?: string | null;
  sandboxWorkspaces?: SandboxMountPlan[];
}): Promise<ModelMessage[]> {
  try {
    const eventWindowEnd = new Date();
    const allowedDeviceIds = await listAccessibleDeviceIds(input.userId);
    let deviceEvents: DeviceStatusEventLike[] = [];
    if (input.lastDeviceEventAt && allowedDeviceIds.size > 0) {
      const rows = await db
        .select({
          deviceId: deviceStatusEvents.deviceId,
          deviceName: deviceStatusEvents.deviceName,
          eventType: deviceStatusEvents.eventType,
          occurredAt: deviceStatusEvents.occurredAt,
        })
        .from(deviceStatusEvents)
        .where(
          and(
            inArray(deviceStatusEvents.deviceId, [...allowedDeviceIds]),
            gt(deviceStatusEvents.occurredAt, input.lastDeviceEventAt),
            lte(deviceStatusEvents.occurredAt, eventWindowEnd),
          ),
        )
        .orderBy(deviceStatusEvents.occurredAt);
      deviceEvents = rows;
    }
    await db
      .update(conversations)
      .set({ lastDeviceEventAt: eventWindowEnd })
      .where(eq(conversations.id, input.conversationId));

    const accessibleDevices =
      allowedDeviceIds.size > 0
        ? await db
            .select({
              id: devices.id,
              name: devices.name,
              ownerUserId: devices.ownerUserId,
              ownerName: users.name,
              ownerEmail: users.email,
            })
            .from(devices)
            .leftJoin(users, eq(devices.ownerUserId, users.id))
            .where(
              and(
                inArray(devices.id, [...allowedDeviceIds]),
                isNull(devices.revokedAt),
              ),
            )
        : [];
    const connections = getDeviceConnections();
    const deviceSummaries = accessibleDevices
      .map((device) => {
        const ownerLabel =
          device.ownerName?.trim() ||
          device.ownerEmail?.split("@")[0]?.trim() ||
          "member";
        const conn = connections.get(device.id);
        const groupCounts = new Map<string, number>();
        if (conn) {
          for (const tool of conn.tools) {
            if (INTERNAL_DEVICE_RPC_TOOLS.has(tool.name)) continue;
            const group = tool.name.startsWith("cobrowser_")
              ? "cobrowser"
              : tool.name.startsWith("local_mcp_")
                ? "local_mcp"
                : tool.name.includes("__")
                  ? tool.name.split("__")[0] || tool.name
                  : tool.name.split("_")[0] || tool.name;
            groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
          }
          if (conn.localMcpTools) {
            for (const route of conn.localMcpTools.values()) {
              groupCounts.set(
                route.serverName,
                (groupCounts.get(route.serverName) ?? 0) + 1,
              );
            }
          }
        }
        const deferredToolGroups = [...groupCounts.entries()]
          .map(([name, count]) => ({ name, count }))
          .sort((a, b) => a.name.localeCompare(b.name));
        return {
          id: device.id,
          name: device.name,
          online: Boolean(conn),
          ownerName: ownerLabel,
          shared: device.ownerUserId !== input.userId,
          deferredToolGroups,
        };
      })
      .sort(
        (a, b) =>
          Number(a.shared) - Number(b.shared) ||
          a.name.localeCompare(b.name) ||
          a.ownerName.localeCompare(b.ownerName),
      );

    const serverRows = await db
      .select({
        id: mcpServers.id,
        name: mcpServers.name,
        url: mcpServers.url,
        transport: mcpServers.transport,
      })
      .from(mcpServers)
      .where(
        and(
          eq(mcpServers.ownerUserId, input.userId),
          eq(mcpServers.enabled, true),
        ),
      );
    const mcpNamespaces = serverRows
      .map((server) => ({
        name: server.name,
        toolCount: cloudMcpHub.cachedToolCount({
          userId: input.userId,
          serverId: server.id,
          url: server.url,
          transport: server.transport === "sse" ? "sse" : "http",
        }),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const hasCobrowser = deviceSummaries.some(
      (device) =>
        device.online &&
        device.deferredToolGroups.some((group) => group.name === "cobrowser"),
    );
    const defaultWs = await getOrCreateDefaultWorkspace(input.userId);
    const workspaceSkills = await listWorkspaceSkills(
      input.userId,
      workspaceStorage,
      defaultWs.storagePrefix,
      { ensureBuiltins: true },
    ).catch(() => []);
    const availableSkills = filterSkillsForPrompt({
      skills: workspaceSkills,
      hasCobrowser,
      isGroupChannel: input.isGroupChannel,
    });

    const dynamicContext = buildTrailingDynamicContext({
      deviceEvents,
      timezone: input.timezone,
      mcpNamespaces,
      devices: deviceSummaries,
      skills: availableSkills,
      selfConfigToolCount: input.isGroupChannel ? 0 : SELF_CONFIG_TOOLS.length,
      defaultSubagentModel: input.defaultSubagentModel,
      sandboxWorkspaces: input.sandboxWorkspaces?.map((plan) => ({
        mountPath: plan.mountPath,
        name: plan.name,
        writable: plan.writable,
      })),
    });
    return appendTrailingUserContext(input.history, dynamicContext);
  } catch (error) {
    console.warn("[runtime] failed to build trailing dynamic context", error);
    return input.history;
  }
}

async function executeRun(runId: string): Promise<void> {
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!run) return;
  if (run.status === "cancelled" || run.status === "interrupted") return;
  const conversation = await findConversationById(run.conversationId);
  if (!conversation) return;

  const abort = new AbortController();
  const leaseTimer = setInterval(() => {
    void db
      .update(agentRuns)
      .set({ leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.leaseOwner, REPLICA_ID)))
      .catch(() => undefined);
  }, LEASE_HEARTBEAT_MS);
  leaseTimer.unref?.();

  let sandbox: SandboxInstance | null = null;
  let sandboxEvicted = false;
  let syncSession: SandboxSyncSession | null = null;
  let sandboxPromise: Promise<SandboxInstance> | null = null;
  let lastAssistantText = "";
  const sandboxProvider = createSandboxProvider();
  const cleanupSandbox = async () => {
    unregisterActiveSandbox(runId);
    if (syncSession && !sandboxEvicted) {
      try {
        const finalPush = await syncSession.pushAll();
        if (finalPush.skillsChanged) {
          const defaultPlan = syncSession.plans.find((p) => p.isDefault);
          if (defaultPlan) {
            await invalidateSkillsIndex(run.userId, workspaceStorage, defaultPlan.storagePrefix);
          }
        }
      } catch (err) {
        console.warn("[sandbox-sync] final push failed", err);
      }
      syncSession = null;
    } else {
      syncSession = null;
    }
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
    sandboxPromise = null;
  };
  registerActiveRun(runId, {
    abort,
    leaseTimer,
    killSandbox: cleanupSandbox,
  });

  const finish = async (
    status: "completed" | "failed" | "cancelled" | "interrupted",
    error?: { code: string; message: string },
  ) => {
    unregisterActiveRun(runId);
    clearRunWakeups(runId);
    await cleanupSandbox();
    await db
      .update(agentRuns)
      .set({
        status,
        leaseOwner: null,
        leaseExpiresAt: null,
        finishedAt: new Date(),
        errorCode: error?.code ?? null,
        errorMessage: error?.message ?? null,
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId))
      .catch(() => undefined);
    if (error) {
      emit(runId, { type: "error", code: error.code, message: error.message });
    }
    eventBus.appendDone(runId, status);
    // Notify only for completed web conversations (including when the user left
    // a browser tab open); IM channels, heartbeat, cron, and Dream stay quiet
    // unless an action requires HITL approval (handled separately below).
    if (status === "completed" && run.triggerSource === "web") {
      void sendPushToUser(run.userId, {
        title: conversation.title?.trim() || "OvO",
        body: "New reply from OvO",
        url: buildConversationDeepLink(run.conversationId),
        tag: `conv:${run.conversationId}`,
        kind: "message",
        conversationId: run.conversationId,
      });
    }
    // Deliver replies back to IM channels when the run was not started by
    // ingress.ts (e.g. durable approval_resume or post-restart wakeup runs).
    const mirrorReply = resolveMirrorFallbackReply({
      conversationKind: conversation.kind,
      triggerSource: run.triggerSource,
      sourceRef: run.sourceRef,
      status,
      lastAssistantText,
      error,
    });
    if (mirrorReply) {
      void import("../channels/manager.js")
        .then(({ channelManager }) =>
          channelManager.sendToConversation(run.conversationId, mirrorReply),
        )
        .catch((err) => {
          console.warn("[runtime] failed to deliver channel_mirror resume reply", err);
        });
    }
  };

  try {
    await db
      .update(agentRuns)
      .set({
        status: "running",
        leaseOwner: REPLICA_ID,
        leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS),
        startedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, runId));

    const [preference] = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, run.userId))
      .limit(1);
    const [userRow] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, run.userId))
      .limit(1);
    const isGroupChannel = isGroupChannelConversation(conversation);
    const isDreamRun =
      conversation.kind === "automation" && conversation.title === "Dream";
    const memoryDocs = isGroupChannel
      ? null
      : await getMemoryDocuments(run.userId).catch(() => null);
    const modelRef = resolveModelRef({
      requested: run.modelJson,
      conversation,
      preference: preference?.lastUsedModelJson ?? null,
    });
    const { credential, modelId } = await resolveChatCredential(
      run.userId,
      modelRef,
      { allowFallback: !run.modelJson },
    );
    const languageModel = createLanguageModel(
      {
        id: credential.id,
        provider: credential.provider,
        capability: credential.capability,
        baseUrl: credential.baseUrl,
        encryptedApiKey: credential.encryptedApiKey,
      },
      modelId,
      { capability: "chat" },
    );
    const catalogEntry = findCatalogEntry(modelId);
    const preset = findProviderPresetForCredential(credential.provider, credential.baseUrl);
    const endpointRows = await db
      .select({
        modelId: modelEndpoints.modelId,
        supportsVision: modelEndpoints.supportsVision,
      })
      .from(modelEndpoints)
      .where(eq(modelEndpoints.credentialId, credential.id));
    const endpointExact = endpointRows.find((row) => row.modelId === modelId);
    const endpointWildcard = endpointRows.find((row) => row.modelId === "*");
    const explicitEndpoint = endpointExact ?? endpointWildcard;
    const supportsVision = resolveVisionSupport({
      isCustom: Boolean(preset?.isCustom),
      catalogSupportsVision: catalogEntry?.supportsVision,
      endpointSupportsVision: explicitEndpoint?.supportsVision,
    });
    const supportsPdf = resolvePdfSupport({
      provider: credential.provider,
      isCustom: Boolean(preset?.isCustom),
      supportsVision,
      catalogSupportsPdf: catalogEntry?.supportsPdf,
    });
    const override = await fetchPricingOverride(modelId, run.userId);

    const defaultWs = await getOrCreateDefaultWorkspace(run.userId);
    const workspacePrefix = defaultWs.storagePrefix;
    const accessibleWorkspaces = await listAccessibleWorkspacesForUser(run.userId);
    const accessiblePrefixes = accessibleWorkspaces.map((ws) => ws.storagePrefix);
    const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
    const savedApprovalRows = await db
      .select({
        toolPattern: savedApprovals.toolPattern,
        commandPattern: savedApprovals.commandPattern,
        targetDevice: savedApprovals.targetDevice,
      })
      .from(savedApprovals)
      .where(eq(savedApprovals.userId, run.userId));
    const hydratedHistory = await hydrateModelMessages(
      await listMessages(run.conversationId),
      {
        storage: workspaceStorage,
        supportsVision,
        canReadKey: (key) =>
          accessiblePrefixes.some((prefix) => key.startsWith(`${prefix}/`)),
      },
    );
    const effectiveReasoning = validateReasoningForModel(
      modelId,
      modelRef?.reasoning,
    );
    const defaultSubagentModelLabel = preference?.subagentModelJson
      ? `${preference.subagentModelJson.modelId}${
          preference.subagentModelJson.reasoning &&
          preference.subagentModelJson.reasoning !== "provider-default"
            ? ` (reasoning: ${preference.subagentModelJson.reasoning})`
            : ""
        }`
      : null;
    const history = await attachDynamicTrailingContext({
      history: hydratedHistory,
      conversationId: run.conversationId,
      userId: run.userId,
      lastDeviceEventAt: conversation.lastDeviceEventAt,
      timezone: preference?.timezone ?? "UTC",
      isGroupChannel,
      defaultSubagentModel: defaultSubagentModelLabel,
      sandboxWorkspaces: sandboxProvider.enabled && sandboxPlans.length > 0 ? sandboxPlans : undefined,
    });
    const toolImagesByCallId = new Map<string, ToolResultImage[]>();
    const sharedCallbacks = createSharedToolCallbacks({
      userId: run.userId,
      conversationId: run.conversationId,
      isGroupChannel,
    });
    const ctx: ToolContext = {
      runId,
      conversationId: run.conversationId,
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
      isVisionModel: supportsVision,
      supportsPdf,
      isGroupChannel,
      isDreamRun,
      savedApprovals: savedApprovalRows.map((row) => ({
        toolPattern: row.toolPattern,
        commandPattern: row.commandPattern ?? undefined,
        targetDevice: row.targetDevice,
      })),
      getSandbox: async () => {
        if (sandbox) return sandbox;
        if (!sandboxPromise) {
          sandboxPromise = sandboxProvider
            .create({
              workspaceId: defaultWs.id,
              env: { OVO_WORKSPACE: "/workspace" },
            })
            .then(async (instance) => {
              sandbox = instance;
              registerActiveSandbox({
                runId,
                userId: run.userId,
                mountedWorkspaceIds: new Set(sandboxPlans.map((p) => p.workspaceId)),
                evict: async () => {
                  sandboxEvicted = true;
                  syncSession = null;
                  const current = sandbox;
                  sandbox = null;
                  if (current) {
                    await current.kill().catch(() => undefined);
                    await current.close().catch(() => undefined);
                  }
                },
              });
              const session = new SandboxSyncSession(
                instance,
                workspaceStorage,
                sandboxPlans,
              );
              syncSession = session;
              try {
                const pulled = await session.pullAll();
                if (pulled.warnings.length > 0) {
                  console.warn("[sandbox-sync] pull warnings", pulled.warnings);
                }
              } catch (err) {
                console.warn("[sandbox-sync] initial pull failed", err);
              }
              return instance;
            })
            .catch((error) => {
              sandboxPromise = null;
              throw error;
            });
        }
        return sandboxPromise;
      },
      onCloudFileWrite: async (relPath, data) => {
        if (syncSession) {
          await syncSession.mirrorWrite(workspacePrefix, relPath, data);
          if (shouldInvalidateSkillsForPath(relPath)) {
            await invalidateSkillsIndex(run.userId, workspaceStorage, workspacePrefix);
          }
        }
      },
      afterSandboxExec: async () => {
        if (syncSession) {
          const pushed = await syncSession.pushAll();
          if (pushed.skillsChanged) {
            await invalidateSkillsIndex(run.userId, workspaceStorage, workspacePrefix);
          }
          if (pushed.warnings.length > 0) {
            console.warn("[sandbox-sync] push warnings", pushed.warnings);
          }
        }
      },
      emit: (payload) => emit(runId, payload),
      recordToolImages: (toolCallId, images) => {
        toolImagesByCallId.set(toolCallId, images);
      },
      requestApproval: async (approvalInput) => {
        const approvalId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + APPROVAL_TIMEOUT_MS);
        const argsWithSecretMeta: Record<string, unknown> = approvalInput.requiresSecret
          ? {
              ...approvalInput.args,
              requiresSecret: true,
              secretFields: approvalInput.secretFields ?? ["apiKey"],
            }
          : approvalInput.args;
        const payload = approvalSignaturePayload({
          runId,
          toolCallId: approvalInput.toolCallId,
          toolName: approvalInput.toolName,
          targetDevice: approvalInput.targetDevice ?? null,
          argumentsJson: argsWithSecretMeta,
          requiredApproverUserId: run.userId,
          expiresAt,
        });
        const signature = signApprovalPayload(payload);
        await db.insert(pendingApprovals).values({
          id: approvalId,
          runId,
          conversationId: run.conversationId,
          toolCallId: approvalInput.toolCallId,
          toolName: approvalInput.toolName,
          targetDevice: approvalInput.targetDevice ?? null,
          argumentsJson: argsWithSecretMeta,
          requiredApproverUserId: run.userId,
          hmacSignature: signature,
          status: "pending",
          expiresAt,
        });
        await db
          .update(agentRuns)
          .set({ status: "waiting_approval", updatedAt: new Date() })
          .where(eq(agentRuns.id, runId));
        emit(runId, {
          type: "approval_required",
          approvalId,
          toolCallId: approvalInput.toolCallId,
          toolName: approvalInput.toolName,
          targetDevice: approvalInput.targetDevice ?? null,
          argsSummary: argsWithSecretMeta,
          requiredApproverUserId: run.userId,
          expiresAt: expiresAt.toISOString(),
        });
        void sendPushToUser(run.userId, {
          title: "OvO · Approval required",
          body: approvalInput.requiresSecret
            ? `Tap to enter secret for ${approvalInput.toolName}`
            : approvalInput.targetDevice
              ? `${approvalInput.toolName} on ${approvalInput.targetDevice}`
              : approvalInput.toolName,
          url: buildApprovalDeepLink(run.conversationId, approvalId),
          tag: `approval:${approvalId}`,
          kind: "approval",
          approvalId,
          conversationId: run.conversationId,
          requireInteraction: true,
        });
        void (async () => {
          try {
            const { channelManager } = await import("../channels/manager.js");
            await channelManager.notifyApproval({
              id: approvalId,
              runId,
              conversationId: run.conversationId,
              toolCallId: approvalInput.toolCallId,
              toolName: approvalInput.toolName,
              targetDevice: approvalInput.targetDevice ?? null,
              argumentsJson: approvalInput.args,
              requiredApproverUserId: run.userId,
              hmacSignature: signature,
              status: "pending",
              decidedByUserId: null,
              decisionReason: null,
              secretValuesEncrypted: null,
              expiresAt,
              resolvedAt: null,
              createdAt: new Date(),
            });
          } catch {
            // IM approval dispatch is best-effort; Web approval always works.
          }
        })();
        const decision = await approvalManager.waitForDecision(
          approvalId,
          run.conversationId,
          APPROVAL_TIMEOUT_MS,
          abort.signal,
        );
        const cancelledOrSuperseded =
          abort.signal.aborted ||
          decision.reason === "superseded_by_new_message" ||
          decision.reason === "run_interrupted";
        const status = decision.approved
          ? "approved"
          : cancelledOrSuperseded
            ? "cancelled"
            : decision.reason === "approval_timeout"
              ? "expired"
              : "rejected";
        await db
          .update(pendingApprovals)
          .set({
            status,
            decisionReason: decision.reason ?? null,
            secretValuesEncrypted: null,
            resolvedAt: new Date(),
          })
          .where(and(eq(pendingApprovals.id, approvalId), eq(pendingApprovals.status, "pending")));
        if (decision.secretValues) {
          await db
            .update(pendingApprovals)
            .set({ secretValuesEncrypted: null })
            .where(eq(pendingApprovals.id, approvalId));
        }
        if (!cancelledOrSuperseded) {
          await db
            .update(agentRuns)
            .set({ status: "running", updatedAt: new Date() })
            .where(
              and(
                eq(agentRuns.id, runId),
                eq(agentRuns.status, "waiting_approval"),
                eq(agentRuns.cancelRequested, false),
              ),
            );
          emit(runId, {
            type: "approval_resolved",
            approvalId,
            status,
            decidedByUserId: decision.approved ? run.userId : null,
          });
        }
        return {
          approved: decision.approved,
          reason: decision.reason,
          secretValues: decision.secretValues,
        };
      },
      callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
      mcpSearchTools: async (query, targetDevice) => {
        const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
        const deviceTools = await listDeviceTools(
          query,
          targetDevice,
          allowedDeviceIds,
          run.userId,
        );
        const cloudTools = await searchCloudToolsForUser(run.userId, query);
        const channelTools: Array<{
          name: string;
          description?: string;
          inputSchema?: unknown;
        }> = [];
        if (conversation.kind === "channel_mirror") {
          const haystack = `${READ_CHANNEL_ATTACHMENT_TOOL.name} ${READ_CHANNEL_ATTACHMENT_TOOL.description}`;
          if (scoreToolSearchMatch(haystack, query) > 0) {
            channelTools.push({
              name: READ_CHANNEL_ATTACHMENT_TOOL.name,
              description: READ_CHANNEL_ATTACHMENT_TOOL.description,
              inputSchema: READ_CHANNEL_ATTACHMENT_TOOL.inputSchema,
            });
          }
        }
        const selfConfigTools = isGroupChannel
          ? []
          : searchSelfConfigTools(query).map((tool) => ({
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema,
            }));
        return [
          ...selfConfigTools,
          ...channelTools,
          ...deviceTools.map((tool) => ({
            name: tool.qualifiedName,
            description: tool.description,
            inputSchema: tool.inputSchema,
            deviceId: tool.deviceId,
            deviceName: tool.deviceName,
            ownerName: tool.ownerName,
          })),
          ...cloudTools,
        ];
      },
      resolveMcpTool: sharedCallbacks.resolveMcpTool,
      mcpCallTool: sharedCallbacks.mcpCallTool,
      sendExternalMessage: sharedCallbacks.sendExternalMessage,
      runSubagent: createRunSubagentHandler({
        conversationId: run.conversationId,
        userId: run.userId,
        runId,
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
        savedApprovals: savedApprovalRows.map((row) => ({
          toolPattern: row.toolPattern,
          commandPattern: row.commandPattern ?? undefined,
          targetDevice: row.targetDevice,
        })),
        isGroupChannel,
        userDefaultSubagentModel: preference?.subagentModelJson ?? null,
        parent: {
          credential,
          modelId,
          reasoning: effectiveReasoning,
        },
        parentAbortSignal: abort.signal,
        getSandbox: () => ctx.getSandbox(),
        onCloudFileWrite: (relPath, data) =>
          ctx.onCloudFileWrite ? ctx.onCloudFileWrite(relPath, data) : Promise.resolve(),
        afterSandboxExec: () =>
          ctx.afterSandboxExec ? ctx.afterSandboxExec() : Promise.resolve(),
        callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
        onBackgroundWakeup: (convId) => triggerBackgroundWakeupRun(convId),
      }),
      runBackgroundExec: async (execInput) => {
        const target = execInput.targetDevice ?? "server";
        const isCloud = isReservedCloudTarget(execInput.targetDevice);
        if (isCloud && !sandboxProvider.enabled) {
          return {
            ok: false,
            error: {
              code: "sandbox_disabled",
              message: "Cloud sandbox is not configured; pass ovo_target_device for a paired device.",
            },
          };
        }
        const taskId = crypto.randomUUID();
        const commandSummary = execInput.command.trim().replace(/\s+/g, " ").slice(0, 200);
        const reserved = await reserveBackgroundTaskSlot({
          taskId,
          conversationId: run.conversationId,
          parentRunId: runId,
          userId: run.userId,
          kind: "exec",
          role: "Shell Exec",
          label: commandSummary || "exec",
          targetDevice: target,
          commandSummary,
          permissionMode: run.permissionMode,
          triggerSource: run.triggerSource,
        });
        if (!reserved.ok) {
          return {
            ok: false,
            error: { code: reserved.code, message: reserved.message },
          };
        }
        const taskAbort = new AbortController();
        const timeoutMs = Math.min(BACKGROUND_EXEC_TIMEOUT_MS, execInput.timeoutSeconds * 1000);
        registerBackgroundTask({
          taskId,
          conversationId: run.conversationId,
          parentRunId: runId,
          userId: run.userId,
          abort: taskAbort,
        });
        const convId = run.conversationId;
        const finishExec = async (
          finalStatus: BackgroundTaskStatus,
          summaryText: string,
          errorCode: string | null,
          errorMessage: string | null,
        ) => {
          unregisterBackgroundTask(taskId);
          if (finalStatus === "cancelled") {
            await db
              .update(backgroundTasks)
              .set({
                status: "cancelled",
                errorCode,
                errorMessage,
                wakePending: false,
                finishedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
              .catch(() => undefined);
            return;
          }
          let finalSummary = summaryText;
          if (summaryText.length > 8000) {
            const spillRel = `.offload/exec-${taskId}.log`;
            const spillKey = `${workspacePrefix}/${spillRel}`;
            await workspaceStorage.write(spillKey, summaryText, "text/plain").catch(() => undefined);
            finalSummary = `${summaryText.slice(-6000)}\n\n[Full output saved to /workspace/${spillRel}]`;
          }
          const [settled] = await db
            .update(backgroundTasks)
            .set({
              status: finalStatus,
              resultSummary: finalSummary || null,
              errorCode,
              errorMessage,
              wakePending: true,
              finishedAt: new Date(),
              updatedAt: new Date(),
            })
            .where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
            .returning({ id: backgroundTasks.id });
          if (!settled) return;
          const notice: BackgroundTaskNotice = {
            taskId,
            kind: "exec",
            role: `exec (${target})`,
            status: finalStatus,
            steps: 1,
            toolCallCount: 1,
            summary: finalSummary,
            errorCode,
            errorMessage,
          };
          if (hasActiveRunHandle(runId)) {
            enqueueRunWakeup(runId, notice);
          } else if (hasActiveVoiceCall(convId)) {
            // Leave wakePending=true so the active voice call owns completion delivery.
          } else {
            await triggerBackgroundWakeupRun(convId).catch((err) => {
              console.warn("[tasks] exec wakeup run failed", err);
            });
          }
        };

        void (async () => {
          let activeRemoteJobId: string | null = null;
          try {
            if (isCloud) {
              const sbx = await ctx.getSandbox();
              await sbx.renew(Math.ceil(timeoutMs / 1000) + 120).catch(() => undefined);
              let onAbort: (() => void) | undefined;
              const abortPromise = new Promise<never>((_, reject) => {
                onAbort = () =>
                  reject(Object.assign(new Error("cancelled"), { code: "cancelled" }));
                if (taskAbort.signal.aborted) {
                  onAbort();
                  return;
                }
                taskAbort.signal.addEventListener("abort", onAbort, { once: true });
              });
              let res;
              try {
                res = await Promise.race([
                  sbx.exec(execInput.command, {
                    workingDirectory: execInput.cwd ?? "/workspace",
                    timeoutSeconds: Math.ceil(timeoutMs / 1000),
                    signal: taskAbort.signal,
                  }),
                  abortPromise,
                ]);
              } finally {
                if (onAbort) taskAbort.signal.removeEventListener("abort", onAbort);
              }
              await ctx.afterSandboxExec?.().catch(() => undefined);
              const combined = [
                `exit_code: ${res.exitCode}`,
                res.stdout ? `stdout:\n${res.stdout}` : "",
                res.stderr ? `stderr:\n${res.stderr}` : "",
              ]
                .filter(Boolean)
                .join("\n\n");
              await finishExec(
                res.exitCode === 0 ? "completed" : "failed",
                combined,
                res.exitCode === 0 ? null : `exit_${res.exitCode}`,
                res.exitCode === 0 ? null : `Command exited with code ${res.exitCode}`,
              );
              return;
            }
            const startedRaw = await sharedCallbacks.callDeviceBuiltin!(
              target,
              "exec",
              {
                command: execInput.command,
                ...(execInput.cwd ? { cwd: execInput.cwd } : {}),
                background: true,
                timeoutMs,
              },
            );
            const started = unwrapMcpPayload(startedRaw);
            const jobId = typeof started.jobId === "string" ? started.jobId : null;
            if (!jobId) {
              await finishExec("failed", "", "missing_job_id", "Device did not return a background jobId");
              return;
            }
            activeRemoteJobId = jobId;
            await db
              .update(backgroundTasks)
              .set({ remoteJobId: jobId, updatedAt: new Date() })
              .where(eq(backgroundTasks.id, taskId))
              .catch(() => undefined);
            let outOffset = 0;
            let errOffset = 0;
            let stdoutAcc = "";
            let stderrAcc = "";
            const deadline = Date.now() + timeoutMs + 30_000;
            let delayMs = 1500;
            let consecutivePollErrors = 0;
            const MAX_CONSECUTIVE_POLL_ERRORS = 5;
            for (;;) {
              if (taskAbort.signal.aborted) {
                await sharedCallbacks
                  .callDeviceBuiltin!(target, "exec_kill", { jobId })
                  .catch(() => undefined);
                await finishExec("cancelled", "", "cancelled", "Background exec was cancelled");
                return;
              }
              if (Date.now() > deadline) {
                await sharedCallbacks
                  .callDeviceBuiltin!(target, "exec_kill", { jobId })
                  .catch(() => undefined);
                await finishExec("failed", `${stdoutAcc}\n${stderrAcc}`, "timeout", "Background exec timed out");
                return;
              }
              await new Promise((r) => setTimeout(r, delayMs));
              delayMs = Math.min(5000, Math.round(delayMs * 1.4));
              let pollRaw: unknown;
              try {
                pollRaw = await sharedCallbacks.callDeviceBuiltin!(
                  target,
                  "exec_poll",
                  { jobId, offset: { stdout: outOffset, stderr: errOffset } },
                );
                consecutivePollErrors = 0;
              } catch (pollErr) {
                consecutivePollErrors += 1;
                if (consecutivePollErrors < MAX_CONSECUTIVE_POLL_ERRORS) {
                  continue;
                }
                await sharedCallbacks
                  .callDeviceBuiltin!(target, "exec_kill", { jobId })
                  .catch(() => undefined);
                const msg = pollErr instanceof Error ? pollErr.message : String(pollErr);
                await finishExec(
                  "failed",
                  `${stdoutAcc}\n${stderrAcc}`.trim(),
                  "poll_failed",
                  `Failed polling remote exec after ${consecutivePollErrors} attempts: ${msg}`,
                );
                return;
              }
              const poll = unwrapMcpPayload(pollRaw) as {
                status?: string;
                exitCode?: number | null;
                stdout?: string;
                stderr?: string;
                offsets?: { stdout?: number; stderr?: number };
              };
              if (poll.stdout) stdoutAcc += poll.stdout;
              if (poll.stderr) stderrAcc += poll.stderr;
              if (typeof poll.offsets?.stdout === "number") outOffset = poll.offsets.stdout;
              if (typeof poll.offsets?.stderr === "number") errOffset = poll.offsets.stderr;
              if (stdoutAcc.length > 100_000) stdoutAcc = stdoutAcc.slice(-100_000);
              if (stderrAcc.length > 100_000) stderrAcc = stderrAcc.slice(-100_000);
              if (poll.status === "exited") {
                const code = typeof poll.exitCode === "number" ? poll.exitCode : 0;
                const combined = [
                  `exit_code: ${code}`,
                  stdoutAcc ? `stdout:\n${stdoutAcc}` : "",
                  stderrAcc ? `stderr:\n${stderrAcc}` : "",
                ]
                  .filter(Boolean)
                  .join("\n\n");
                await finishExec(
                  code === 0 ? "completed" : "failed",
                  combined,
                  code === 0 ? null : `exit_${code}`,
                  code === 0 ? null : `Command exited with code ${code}`,
                );
                return;
              }
            }
          } catch (error) {
            if (activeRemoteJobId) {
              await sharedCallbacks
                .callDeviceBuiltin!(target, "exec_kill", { jobId: activeRemoteJobId })
                .catch(() => undefined);
            }
            if (taskAbort.signal.aborted) {
              await finishExec("cancelled", "", "cancelled", "Background exec was cancelled");
              return;
            }
            const msg = error instanceof Error ? error.message : String(error);
            await finishExec("failed", "", "exec_error", msg);
          }
        })();

        return {
          ok: true,
          taskId,
          status: "running" as const,
          note: `Background exec launched on ${target}. Continue with other work; you will be automatically notified when it finishes. Use manage_task only to inspect output or kill it.`,
        };
      },
      manageTasks: createManageTasksHandler({
        conversationId: run.conversationId,
        userId: run.userId,
        runId,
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
        savedApprovals: savedApprovalRows.map((row) => ({
          toolPattern: row.toolPattern,
          commandPattern: row.commandPattern ?? undefined,
          targetDevice: row.targetDevice,
        })),
        isGroupChannel,
        userDefaultSubagentModel: preference?.subagentModelJson ?? null,
        parent: {
          credential,
          modelId,
          reasoning: effectiveReasoning,
        },
        parentAbortSignal: abort.signal,
        getSandbox: () => ctx.getSandbox(),
        onCloudFileWrite: (relPath, data) =>
          ctx.onCloudFileWrite ? ctx.onCloudFileWrite(relPath, data) : Promise.resolve(),
        afterSandboxExec: () =>
          ctx.afterSandboxExec ? ctx.afterSandboxExec() : Promise.resolve(),
        callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
        onBackgroundWakeup: (convId) => triggerBackgroundWakeupRun(convId),
      }),
    };

    const tools = createFrozenTools(ctx);
    const reasoningOption = resolveReasoningOption(effectiveReasoning);
    let totalSteps = 0;
    let persistedSteps = 0;
    let persistChain: Promise<void> = Promise.resolve();
    const persistStepItems = (
      items: Array<{
        role: "assistant" | "tool" | "system_divider";
        partsJson: unknown[];
        userId?: string | null;
      }>,
    ): Promise<void> => {
      if (items.length === 0) return persistChain;
      persistChain = persistChain.then(async () => {
        await appendMessagesAtomic(run.conversationId, items);
      });
      return persistChain;
    };
    const seenWakeupIds = new Set<string>();

    const agent = new ToolLoopAgent({
      id: `ovo-${run.conversationId}`,
      model: languageModel,
      instructions: buildSystemInstructions(conversation, {
        userName: userRow?.name ?? null,
        timezone: preference?.timezone ?? "UTC",
        language: preference?.language ?? "en",
        soul: isGroupChannel ? null : (memoryDocs?.soul?.content ?? null),
        memory: isGroupChannel ? null : (memoryDocs?.memory?.content ?? null),
        isGroup: isGroupChannel,
        permissionMode: run.permissionMode,
      }),
      tools,
      stopWhen: stepCountIs(50),
      onStepFinish: async (step) => {
        const usage = step.usage;
        const inputTokens = usage.inputTokens ?? 0;
        const outputTokens = usage.outputTokens ?? 0;
        const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens ?? 0;
        const cacheWriteTokens = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
        const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? 0;
        let costUsd: number;
        if (override) {
          const rates = resolveUsageRates({
            pricing: catalogEntry,
            override,
            inputTokens,
          });
          const uncached = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens);
          costUsd =
            (uncached * rates.inputCostPerMillion +
              cacheReadTokens * rates.cacheReadCostPerMillion +
              cacheWriteTokens * rates.cacheWriteCostPerMillion +
              outputTokens * rates.outputCostPerMillion) /
            1_000_000;
        } else {
          costUsd = computeUsageCost({
            modelId,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
          });
        }
        totalSteps += 1;
        await db.insert(usageLedger).values({
          userId: run.userId,
          orgId: credential.orgId ?? null,
          conversationId: run.conversationId,
          runId,
          credentialId: credential.id,
          stepIndex: step.stepNumber,
          provider: step.model.provider,
          modelId: step.model.modelId,
          capability: "chat",
          source: run.triggerSource === "web" || run.triggerSource === "im" ? "chat" : run.triggerSource,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          costUsd,
        });
        await db
          .update(agentRuns)
          .set({ stepCount: totalSteps, updatedAt: new Date() })
          .where(eq(agentRuns.id, runId));
        emit(runId, {
          type: "usage",
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          costUsd,
          contextLimit: catalogEntry?.contextWindow ?? null,
        });
        // Persist each completed step atomically so restarts/approvals never lose prior tool steps.
        const stepAssistantParts: unknown[] = [];
        if (step.text?.trim()) {
          lastAssistantText = step.text.trim();
          stepAssistantParts.push({ type: "text", text: step.text });
        }
        const stepToolCalls = step.toolCalls ?? [];
        const stepToolResults = step.toolResults ?? [];
        for (const tc of stepToolCalls) {
          const meta = (tc as { providerMetadata?: Record<string, unknown> }).providerMetadata;
          stepAssistantParts.push({
            type: "tool-call",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            input: tc.input ?? {},
            ...(meta ? { providerOptions: meta } : {}),
          });
        }
        const stepResultIds = new Set<string>();
        const stepToolParts: unknown[] = [];
        for (const tr of stepToolResults) {
          stepResultIds.add(tr.toolCallId);
          stepToolParts.push({
            type: "tool-result",
            toolCallId: tr.toolCallId,
            toolName: tr.toolName,
            output: serializeToolOutputForPersistence(
              tr.output,
              toolImagesByCallId.get(tr.toolCallId),
            ),
          });
        }
        for (const tc of stepToolCalls) {
          if (stepResultIds.has(tc.toolCallId)) continue;
          stepToolParts.push({
            type: "tool-result",
            toolCallId: tc.toolCallId,
            toolName: tc.toolName,
            output: {
              type: "error-text",
              value: "Tool execution did not produce a result.",
            },
          });
        }
        const batch: Array<{
          role: "assistant" | "tool";
          partsJson: unknown[];
          userId?: string | null;
        }> = [];
        if (stepAssistantParts.length > 0) {
          batch.push({
            role: "assistant",
            partsJson: stepAssistantParts,
            userId: run.userId,
          });
        }
        if (stepToolParts.length > 0) {
          batch.push({
            role: "tool",
            partsJson: stepToolParts,
            userId: run.userId,
          });
        }
        if (batch.length > 0) {
          await persistStepItems(batch);
          persistedSteps += 1;
        }
      },
      prepareStep: async ({ messages: stepMessages }) => {
        const memNotices = drainRunWakeups(runId);
        // Active voice calls own background task completion delivery via /notices.
        const dbNotices = hasActiveVoiceCall(run.conversationId)
          ? []
          : await db
              .update(backgroundTasks)
              .set({ wakePending: false, updatedAt: new Date() })
              .where(
                and(
                  eq(backgroundTasks.conversationId, run.conversationId),
                  eq(backgroundTasks.wakePending, true),
                  inArray(backgroundTasks.status, ["completed", "failed", "interrupted"]),
                ),
              )
              .returning()
              .catch(() => []);
        const fresh: BackgroundTaskNotice[] = [];
        for (const notice of memNotices) {
          if (seenWakeupIds.has(notice.taskId)) continue;
          seenWakeupIds.add(notice.taskId);
          fresh.push(notice);
        }
        for (const row of dbNotices) {
          if (seenWakeupIds.has(row.id)) continue;
          seenWakeupIds.add(row.id);
          fresh.push({
            taskId: row.id,
            kind: row.kind,
            role: row.role ?? "Subagent",
            modelId: row.modelId,
            status: row.status as BackgroundTaskStatus,
            steps: row.steps,
            toolCallCount: row.toolCallCount,
            summary: row.resultSummary ?? "",
            errorCode: row.errorCode,
            errorMessage: row.errorMessage,
          });
        }
        const freshWakeups: ModelMessage[] = [];
        if (fresh.length > 0) {
          const text = fresh.map(formatBackgroundTaskNotice).join("\n\n");
          freshWakeups.push({ role: "user", content: text });
          await persistStepItems([
            {
              role: "system_divider",
              partsJson: fresh.map((item) => ({
                type: "background-task-notice",
                taskId: item.taskId,
                kind: item.kind,
                role: item.role,
                modelId: item.modelId ?? null,
                status: item.status,
                steps: item.steps,
                toolCallCount: item.toolCallCount,
                summary: item.summary.slice(0, 300),
                errorMessage: item.errorMessage ?? null,
                text: formatBackgroundTaskNotice(item),
              })),
              userId: run.userId,
            },
          ]).catch(() => undefined);
        }
        const combinedMessages =
          freshWakeups.length > 0
            ? [...stepMessages, ...freshWakeups]
            : stepMessages;
        return {
          messages: normalizeMessagesForProvider(combinedMessages, {
            targetProvider: credential.provider,
            sourceProvider: undefined,
            supportsVision,
            supportsPdf,
            chatCompletions: credential.provider === "openai_compatible",
            reasoning: effectiveReasoning,
          }),
          ...(reasoningOption ? { reasoning: reasoningOption } : {}),
        };
      },
    });

    const result = await withLangfuseTrace(
      {
        userId: run.userId,
        sessionId: run.conversationId,
        traceName: `run:${runId}`,
        tags: [run.triggerSource],
      },
      async () => {
        const stream = await agent.stream({
          messages: history,
          abortSignal: abort.signal,
        });
        let stepIndex = 0;
        const assistantParts: unknown[] = [];
        const toolResultParts: unknown[] = [];
        let assistantText = "";
        let streamError: { code: string; message: string } | null = null;

        for await (const part of stream.fullStream) {
          switch (part.type) {
            case "start-step":
              emit(runId, { type: "step_start", stepIndex });
              stepIndex += 1;
              break;
            case "text-delta":
              assistantText += part.text;
              emit(runId, { type: "text_delta", text: part.text });
              break;
            case "reasoning-delta":
              emit(runId, { type: "reasoning_delta", text: part.text });
              break;
            case "tool-call": {
              const toolCall = part as unknown as {
                toolCallId: string;
                toolName: string;
                input?: unknown;
                providerMetadata?: Record<string, unknown>;
              };
              const targetDevice =
                toolCall.input &&
                typeof toolCall.input === "object" &&
                OVO_TARGET_DEVICE_PARAM in toolCall.input &&
                typeof (toolCall.input as Record<string, unknown>)[
                  OVO_TARGET_DEVICE_PARAM
                ] === "string"
                  ? (toolCall.input as Record<string, string>)[
                      OVO_TARGET_DEVICE_PARAM
                    ]!.trim() || null
                  : null;
              assistantParts.push({
                type: "tool-call",
                toolCallId: toolCall.toolCallId,
                toolName: toolCall.toolName,
                input: toolCall.input ?? {},
                ...(toolCall.providerMetadata
                  ? { providerOptions: toolCall.providerMetadata }
                  : {}),
              });
              emit(runId, {
                type: "tool_call",
                toolCallId: toolCall.toolCallId,
                toolName: toolCall.toolName,
                targetDevice,
                args: toolCall.input ?? {},
              });
              break;
            }
            case "tool-result": {
              const toolResult = part as unknown as {
                toolCallId: string;
                toolName: string;
                output?: unknown;
              };
              const images = toolImagesByCallId.get(toolResult.toolCallId);
              const persistedOutput = serializeToolOutputForPersistence(
                toolResult.output,
                images,
              );
              toolResultParts.push({
                type: "tool-result",
                toolCallId: toolResult.toolCallId,
                toolName: toolResult.toolName,
                output: persistedOutput,
              });
              break;
            }
            case "tool-error": {
              const toolError = part as unknown as {
                toolCallId: string;
                toolName: string;
                error?: unknown;
              };
              toolResultParts.push({
                type: "tool-result",
                toolCallId: toolError.toolCallId,
                toolName: toolError.toolName,
                output: {
                  type: "error-text",
                  value: toolError.error instanceof Error ? toolError.error.message : String(toolError.error),
                },
              });
              break;
            }
            case "error": {
              const message =
                part.error instanceof Error ? part.error.message : String(part.error);
              streamError = { code: "model_error", message };
              emit(runId, { type: "error", code: "model_error", message });
              break;
            }
            default:
              break;
          }
        }
        await Promise.resolve(stream.text).catch(() => assistantText);
        return { assistantText, assistantParts, toolResultParts, streamError };
      },
    );

    await persistChain;
    if (!lastAssistantText && result.assistantText.trim()) {
      lastAssistantText = result.assistantText.trim();
    }
    if (persistedSteps === 0 && (result.assistantText.trim() || result.assistantParts.length > 0)) {
      const parts: unknown[] = [];
      if (result.assistantText.trim()) {
        parts.push({ type: "text", text: result.assistantText });
      }
      parts.push(...result.assistantParts);
      const fallbackItems: Array<{
        role: "assistant" | "tool";
        partsJson: unknown[];
        userId?: string | null;
      }> = [{ role: "assistant", partsJson: parts, userId: run.userId }];
      const resultIds = new Set(
        result.toolResultParts
          .map((item) => (item as { toolCallId?: unknown }).toolCallId)
          .filter((id): id is string => typeof id === "string"),
      );
      const synthesizedMissing = result.assistantParts
        .filter((item) => (item as { type?: unknown }).type === "tool-call")
        .map((item) => item as { toolCallId: string; toolName: string })
        .filter((call) => !resultIds.has(call.toolCallId))
        .map((call) => ({
          type: "tool-result",
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: {
            type: "error-text",
            value: "Tool execution did not produce a result.",
          },
        }));
      const allToolResults = [...result.toolResultParts, ...synthesizedMissing];
      if (allToolResults.length > 0) {
        fallbackItems.push({
          role: "tool",
          partsJson: allToolResults,
          userId: run.userId,
        });
      }
      await appendMessagesAtomic(run.conversationId, fallbackItems);
    }

    if (run.cancelRequested || abort.signal.aborted) {
      await finish("cancelled");
    } else if (result.streamError && !result.assistantText.trim()) {
      await finish("failed", result.streamError);
    } else {
      await finish("completed");
    }
  } catch (error) {
    if (abort.signal.aborted || (error as { name?: string })?.name === "AbortError") {
      await finish("cancelled");
    } else {
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "internal_error";
      await finish("failed", {
        code,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    await drainPendingAndContinue(run.conversationId).catch(() => undefined);
    await triggerBackgroundWakeupRun(run.conversationId).catch(() => undefined);
  }
}

export async function triggerBackgroundWakeupRun(conversationId: string): Promise<void> {
  const active = await findActiveRun(conversationId);
  if (active) return;
  if (hasActiveVoiceCall(conversationId)) return;
  const settled = await db
    .select()
    .from(backgroundTasks)
    .where(
      and(
        eq(backgroundTasks.conversationId, conversationId),
        eq(backgroundTasks.wakePending, true),
        inArray(backgroundTasks.status, ["completed", "failed", "interrupted"]),
      ),
    );
  if (settled.length === 0) return;
  const claimed = await db
    .update(backgroundTasks)
    .set({ wakePending: false, updatedAt: new Date() })
    .where(
      and(
        inArray(
          backgroundTasks.id,
          settled.map((row) => row.id),
        ),
        eq(backgroundTasks.wakePending, true),
      ),
    )
    .returning();
  if (claimed.length === 0) return;
  const conversation = await findConversationById(conversationId);
  if (!conversation) return;
  const recentMessages = await listMessages(conversationId);
  if (countWakeupDepth(recentMessages) >= MAX_BACKGROUND_WAKEUP_DEPTH) {
    console.warn(
      `[tasks] wakeup chain depth limit (${MAX_BACKGROUND_WAKEUP_DEPTH}) reached for conversation ${conversationId}; skipping automatic wakeup run`,
    );
    return;
  }
  await appendMessage({
    conversationId,
    role: "system_divider",
    partsJson: claimed.map((row) => {
      const notice: BackgroundTaskNotice = {
        taskId: row.id,
        kind: row.kind,
        role: row.role ?? "Subagent",
        modelId: row.modelId,
        status: row.status as BackgroundTaskStatus,
        steps: row.steps,
        toolCallCount: row.toolCallCount,
        summary: row.resultSummary ?? "",
        errorCode: row.errorCode,
        errorMessage: row.errorMessage,
      };
      return {
        type: "background-task-notice",
        taskId: row.id,
        kind: row.kind,
        role: notice.role,
        modelId: row.modelId ?? null,
        status: row.status,
        steps: row.steps,
        toolCallCount: row.toolCallCount,
        summary: notice.summary.slice(0, 300),
        errorMessage: row.errorMessage ?? null,
        text: formatBackgroundTaskNotice(notice),
      };
    }),
    userId: claimed[0]!.userId,
  });
  const latest = claimed[claimed.length - 1]!;
  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    conversationId,
    userId: latest.userId,
    status: "queued",
    // Automatic wakeups run unattended (cannot execute interactive HITL or
    // unapproved destructive actions on paired devices).
    triggerSource: "heartbeat",
    modelJson: conversation.lastUsedModelJson,
    permissionMode: conversation.permissionMode,
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
}

async function drainPendingAndContinue(conversationId: string): Promise<void> {
  const [nextPending] = await db
    .select()
    .from(pendingMessages)
    .where(
      and(
        eq(pendingMessages.conversationId, conversationId),
        eq(pendingMessages.status, "pending"),
      ),
    )
    .orderBy(pendingMessages.createdAt)
    .limit(1);
  if (!nextPending) return;
  await db
    .update(pendingMessages)
    .set({ status: "delivered", updatedAt: new Date() })
    .where(eq(pendingMessages.conversationId, conversationId));
  const conversation = await findConversationById(conversationId);
  if (!conversation) return;
  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    conversationId,
    userId: nextPending.userId,
    status: "queued",
    triggerSource: conversation.kind === "automation" ? "heartbeat" : "web",
    modelJson: nextPending.modelJson ?? conversation.lastUsedModelJson,
    permissionMode: conversation.permissionMode,
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
}

export { resolveVisionSupport, resolvePdfSupport, unwrapMcpPayload };

async function listAccessibleWorkspacePrefixes(userId: string): Promise<string[]> {
  const memberRows = await db
    .select({ orgId: members.organizationId })
    .from(members)
    .where(eq(members.userId, userId));
  const orgIds = memberRows.map((row) => row.orgId);
  const shareTargets = [and(eq(resourceShares.targetType, "user"), eq(resourceShares.targetId, userId))];
  if (orgIds.length > 0) {
    shareTargets.push(and(eq(resourceShares.targetType, "org"), inArray(resourceShares.targetId, orgIds)));
  }
  const shares = await db
    .select({ resourceId: resourceShares.resourceId })
    .from(resourceShares)
    .where(and(eq(resourceShares.resourceType, "workspace"), or(...shareTargets)));
  const sharedIds = shares.map((row) => row.resourceId);
  const wsConds = [eq(workspaces.ownerUserId, userId)];
  if (orgIds.length > 0) wsConds.push(inArray(workspaces.orgId, orgIds));
  if (sharedIds.length > 0) wsConds.push(inArray(workspaces.id, sharedIds));
  const rows = await db
    .select({ storagePrefix: workspaces.storagePrefix })
    .from(workspaces)
    .where(wsConds.length === 1 ? wsConds[0] : or(...wsConds));
  return rows.map((row) => row.storagePrefix);
}

export interface DispatchMessageResult {
  runId: string;
  messageId: string;
  queued: boolean;
}

export async function dispatchUserMessage(input: {
  conversationId: string;
  userId: string;
  content: string;
  attachments?: SendMessageInput["attachments"];
  model?: ModelRef;
  permissionMode?: PermissionMode;
  triggerSource?: TriggerSource;
  steer?: boolean;
  interrupt?: boolean;
}): Promise<DispatchMessageResult> {
  const conversation = await findConversationById(input.conversationId);
  if (!conversation) {
    throw Object.assign(new Error("Conversation not found"), { code: "not_found" });
  }
  if (conversation.kind === "channel_mirror") {
    throw Object.assign(new Error("channel_mirror is read-only"), {
      code: "channel_mirror_readonly",
    });
  }

  const userParts: unknown[] = [];
  if (input.content.trim()) userParts.push({ type: "text", text: input.content });
  const allowedPrefixes =
    (input.attachments ?? []).length > 0
      ? await listAccessibleWorkspacePrefixes(input.userId)
      : [];
  for (const attachment of input.attachments ?? []) {
    if (attachment.mimeType.startsWith("image/")) {
      userParts.push({
        type: "text",
        text: `[Image attachment: /workspace/attachments/${attachment.filename} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)]`,
      });
      const keyAllowed = allowedPrefixes.some((prefix) =>
        attachment.storageKey.startsWith(`${prefix}/`),
      );
      if (keyAllowed) {
        userParts.push({
          type: "image-ref",
          storageKey: attachment.storageKey,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        });
      }
    } else {
      userParts.push({
        type: "text",
        text: `[File attachment: /workspace/attachments/${attachment.filename} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)]`,
      });
    }
  }
  const userMessage = await appendMessage({
    conversationId: input.conversationId,
    role: "user",
    partsJson: userParts,
    userId: input.userId,
  });

  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (input.permissionMode) updates.permissionMode = input.permissionMode;
  if (input.model) updates.lastUsedModelJson = input.model;
  await db
    .update(conversations)
    .set(updates)
    .where(eq(conversations.id, input.conversationId));
  if (input.model) {
    await db
      .insert(userPreferences)
      .values({ userId: input.userId, lastUsedModelJson: input.model })
      .onConflictDoUpdate({
        target: userPreferences.userId,
        set: { lastUsedModelJson: input.model, updatedAt: new Date() },
      });
  }

  let active = await findActiveRun(input.conversationId);
  if (active?.status === "waiting_approval") {
    await cancelPendingApprovalsForConversation(
      input.conversationId,
      "superseded_by_new_message",
    );
    await db
      .update(agentRuns)
      .set({
        status: "cancelled",
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(agentRuns.id, active.id));
    getActiveRunHandle(active.id)?.abort.abort(new Error("superseded"));
    active = null;
  }

  if (active) {
    const [lastPending] = await db
      .select()
      .from(pendingMessages)
      .where(
        and(
          eq(pendingMessages.conversationId, input.conversationId),
          eq(pendingMessages.status, "pending"),
          eq(pendingMessages.userId, input.userId),
        ),
      )
      .orderBy(desc(pendingMessages.createdAt))
      .limit(1);
    if (lastPending && !input.interrupt) {
      await db
        .update(pendingMessages)
        .set({
          content: `${lastPending.content}\n${input.content}`.trim(),
          updatedAt: new Date(),
        })
        .where(eq(pendingMessages.id, lastPending.id));
    } else {
      await db.insert(pendingMessages).values({
        conversationId: input.conversationId,
        runId: active.id,
        userId: input.userId,
        content: input.content,
        attachmentsJson: input.attachments ?? [],
        modelJson: input.model ?? null,
        steer: input.steer ?? false,
        interrupt: input.interrupt ?? false,
      });
    }
    return { runId: active.id, messageId: userMessage.id, queued: true };
  }

  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    conversationId: input.conversationId,
    userId: input.userId,
    status: "queued",
    triggerSource: input.triggerSource ?? "web",
    modelJson: input.model ?? conversation.lastUsedModelJson,
    permissionMode: input.permissionMode ?? conversation.permissionMode,
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
  return { runId, messageId: userMessage.id, queued: false };
}

export async function startAutomationRun(input: {
  conversationId: string;
  userId: string;
  triggerSource: TriggerSource;
  sourceRef?: string;
  prompt?: string;
  model?: ModelRef | null;
  permissionMode?: PermissionMode;
}): Promise<string> {
  if (input.prompt) {
    await appendMessage({
      conversationId: input.conversationId,
      role: "user",
      partsJson: [{ type: "text", text: input.prompt }],
      userId: input.userId,
    });
  }
  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    conversationId: input.conversationId,
    userId: input.userId,
    status: "queued",
    triggerSource: input.triggerSource,
    sourceRef: input.sourceRef ?? null,
    modelJson: input.model ?? null,
    permissionMode: input.permissionMode ?? "read_only",
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
  return runId;
}

export async function startChannelRun(input: {
  conversationId: string;
  userId: string;
  messageId?: string;
  model?: ModelRef | null;
  permissionMode?: PermissionMode;
  triggerSource?: TriggerSource;
}): Promise<{ runId: string }> {
  const conversation = await findConversationById(input.conversationId);
  if (!conversation) {
    throw Object.assign(new Error("Conversation not found"), {
      code: "not_found",
    });
  }
  const runId = crypto.randomUUID();
  const modelJson: ModelRef | null = input.model
    ? { ...input.model, reasoning: "provider-default" }
    : null;
  await db.insert(agentRuns).values({
    id: runId,
    conversationId: input.conversationId,
    userId: input.userId,
    status: "queued",
    triggerSource: input.triggerSource ?? "im",
    modelJson,
    permissionMode: input.permissionMode ?? conversation.permissionMode,
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
  return { runId };
}

export async function releaseOwnedRunLeases(): Promise<number> {
  const now = new Date();
  const updated = await db
    .update(agentRuns)
    .set({
      leaseExpiresAt: new Date(now.getTime() - 1000),
      updatedAt: now,
    })
    .where(
      and(
        eq(agentRuns.leaseOwner, REPLICA_ID),
        inArray(agentRuns.status, ["queued", "running"]),
      ),
    )
    .returning({ id: agentRuns.id })
    .catch(() => []);
  return updated.length;
}

export async function startRestartResumeRun(input: {
  conversationId: string;
  userId: string;
  triggerSource: TriggerSource;
  model?: ModelRef | null;
  permissionMode?: PermissionMode;
}): Promise<string> {
  const conversation = await findConversationById(input.conversationId);
  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    conversationId: input.conversationId,
    userId: input.userId,
    status: "queued",
    triggerSource: input.triggerSource,
    sourceRef: "restart_resume",
    modelJson: input.model ?? conversation?.lastUsedModelJson ?? null,
    permissionMode:
      input.permissionMode ?? conversation?.permissionMode ?? "ask",
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
  return runId;
}

export async function startApprovalResumeRun(input: {
  conversationId: string;
  userId: string;
  model?: ModelRef | null;
  permissionMode?: PermissionMode;
}): Promise<string> {
  const conversation = await findConversationById(input.conversationId);
  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    conversationId: input.conversationId,
    userId: input.userId,
    status: "queued",
    triggerSource: "approval_resume",
    modelJson: input.model ?? conversation?.lastUsedModelJson ?? null,
    permissionMode:
      input.permissionMode ?? conversation?.permissionMode ?? "ask",
  });
  setImmediate(() => {
    void executeRun(runId).catch(() => undefined);
  });
  return runId;
}

export async function cancelRun(runId: string): Promise<boolean> {
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!run) return false;
  await db
    .update(agentRuns)
    .set({ cancelRequested: true, updatedAt: new Date() })
    .where(eq(agentRuns.id, runId));
  if (run.status === "waiting_approval") {
    await cancelPendingApprovalsForConversation(run.conversationId, "run_cancelled");
  }
  getActiveRunHandle(runId)?.abort.abort(new Error("cancelled"));
  await cancelBackgroundTasksForParentRun(runId, "parent_run_cancelled");
  if (!hasActiveRunHandle(runId) && ["queued", "running", "waiting_approval"].includes(run.status)) {
    await db
      .update(agentRuns)
      .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentRuns.id, runId));
    eventBus.appendDone(runId, "cancelled");
  }
  return true;
}

export async function activeRunCount(): Promise<number> {
  return countActiveRuns();
}

export { reapStaleRuns };
