import { and, desc, eq, gt, inArray, isNull, lte } from "drizzle-orm";
import { ToolLoopAgent, pruneMessages, stepCountIs, type ModelMessage } from "ai";
import {
  OVO_TARGET_DEVICE_PARAM,
  isReservedCloudTarget,
  type ModelRef,
  type PermissionMode,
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
  pendingApprovals,
  pendingMessages,
  savedApprovals,
  usageLedger,
  userPreferences,
  users,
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
import {
  ASK_QUESTION_TIMEOUT_MS,
  askQuestionManager,
  cancelPendingQuestionsForConversation,
} from "./ask-question.js";
import { eventBus, type RunEventInput } from "./event-bus.js";
import {
  createFrozenTools,
  type ToolContext,
} from "./tools.js";
import { createSharedToolCallbacks } from "./tool-context.js";
import {
  BACKGROUND_EXEC_TIMEOUT_MS,
  BG_EXEC_LOG_PREVIEW_BYTES,
  BG_EXEC_LOG_TAIL_BYTES,
  MAX_BACKGROUND_WAKEUP_DEPTH,
  backgroundExecLogRelPath,
  backgroundExecWorkspaceLogPath,
  buildBackgroundTaskNoticeParts,
  cancelBackgroundTasksForParentRun,
  checkDueBackgroundTaskNotifications,
  clampNotifyAfterSeconds,
  clearRunWakeups,
  countWakeupDepth,
  drainRunWakeups,
  enqueueRunWakeup,
  extractUtf8Tail,
  formatBackgroundTaskNotice,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  setBackgroundTaskNotifyTimer,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";
import { formatKeepEndsPreview } from "./tool-output-persistence.js";
import type { SandboxExecResult } from "./sandbox.js";
import {
  createManageTasksHandler,
  createRunSubagentHandler,
} from "./subagent-runner.js";
import {
  buildStepMessageBatch,
  computeStepUsageCost,
  createManagedSandbox,
  extractStepReasoning,
  recordStepUsageLedger,
  resolveChatModelCapabilities,
  resolvePdfSupport,
  resolveVisionSupport,
  unwrapMcpPayload,
  type PersistedStepToolCall,
  type PersistedStepToolResult,
} from "./execution-helpers.js";
import { hasActiveVoiceCallAsync } from "../voice/registry.js";
import {
  REDIS_CHANNELS,
  REPLICA_ID,
  isReplicaAlive,
  publishJson,
  subscribeJson,
} from "../infra/redis.js";
import {
  SELF_CONFIG_TOOLS,
  searchSelfConfigTools,
} from "./self-tools.js";
import {
  filterSkillsForPrompt,
  listWorkspaceSkills,
} from "../skills/registry.js";
import { createLiveOutputTail, createSandboxProvider } from "./sandbox.js";
import {
  SANDBOX_DEFAULT_MOUNT_PATH,
  resolveSandboxMountPlans,
  type SandboxMountPlan,
} from "./sandbox-sync.js";
import { normalizeMessagesForProvider, resolveReasoningOption } from "./message-normalizer.js";
import { createLanguageModel } from "../models/registry.js";
import {
  acquireSystemFreeRunSlot,
  isSystemFreeCredentialId,
  recordSystemFreeTokenUsage,
  releaseSystemFreeRunSlotByRunId,
  renewSystemFreeRunSlot,
} from "../models/system-free.js";
import { workspaceStorage } from "../storage/index.js";
import { signApprovalPayload } from "../lib/crypto.js";
import {
  INTERNAL_DEVICE_RPC_TOOLS,
  getOnlineDeviceSnapshot,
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
import {
  recordLangfuseErrorSpan,
  runWithDetachedOtelContext,
  withLangfuseTrace,
} from "../observability/langfuse.js";
import {
  getActiveRunHandle,
  hasActiveRunHandle,
  listActiveRunHandles,
  registerActiveRun,
  unregisterActiveRun,
} from "./active-runs.js";
import {
  appendTrailingUserContext,
  attachmentWorkspacePath,
  buildSystemInstructions,
  hydrateModelMessages,
} from "./message-mapping.js";
import { isGroupChannelConversation } from "../channels/formatting.js";
import { READ_CHANNEL_ATTACHMENT_TOOL } from "../channels/attachments.js";
import {
  resolveChatCredential,
  resolveModelRef,
  searchCloudToolsForUser,
  validateReasoningForModel,
} from "./run-resources.js";
import { reapStaleRuns } from "./reaper.js";
import { compactConversation } from "./compaction.js";
import {
  degradeOlderInlineImages,
  estimateLatestUserTurnTokens,
  estimateMessagesTokens,
  isContextOverflowError,
} from "./context-budget.js";
import { scoreToolSearchMatch } from "./tool-search.js";

const LEASE_DURATION_MS = 60_000;
const LEASE_HEARTBEAT_MS = 20_000;
const APPROVAL_TIMEOUT_MS = 10 * 60_000;
const REMOTE_EXEC_BUFFER_MAX_CHARS = 500_000;

export interface RunBackgroundExecInput {
  command: string;
  cwd?: string;
  timeoutSeconds: number;
  targetDevice: string | null;
  toolCallId: string;
  notifyAfterSeconds?: number;
  adopted?: {
    promise: Promise<SandboxExecResult>;
    abort: AbortController;
    getOutput?: () => string;
  };
}

export function isWarmSandboxEligibleRun(
  triggerSource: TriggerSource,
  conversationKind: string,
): boolean {
  return (
    triggerSource === "web" ||
    triggerSource === "im" ||
    triggerSource === "approval_resume" ||
    (triggerSource === "heartbeat" &&
      (conversationKind === "main" || conversationKind === "side_quest"))
  );
}

export interface RunBackgroundExecResult {
  ok: boolean;
  taskId?: string;
  status?: "running";
  logPath?: string;
  notifyAt?: string | null;
  note?: string;
  error?: { code: string; message: string };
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
    const deviceSummaries = accessibleDevices
      .map((device) => {
        const ownerLabel =
          device.ownerName?.trim() ||
          device.ownerEmail?.split("@")[0]?.trim() ||
          "member";
        const conn = getOnlineDeviceSnapshot(device.id);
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
    ).catch((err) => { console.warn(`[runtime] failed to list workspace skills user=${input.userId}`, err); return []; });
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

const SHUTDOWN_ABORT_REASON = Symbol("server_shutdown");
const inFlightRunPromises = new Map<string, Promise<void>>();

function isShutdownAbort(signal: AbortSignal): boolean {
  return signal.aborted && signal.reason === SHUTDOWN_ABORT_REASON;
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
  let releaseFreeSlot: (() => Promise<void>) | null = null;
  let renewFreeSlot: (() => Promise<void>) | null = null;
  let telemetryOptInForTrace = false;
  let enteredLangfuseTrace = false;
  const leaseTimer = setInterval(() => {
    void db
      .update(agentRuns)
      .set({ leaseExpiresAt: new Date(Date.now() + LEASE_DURATION_MS), updatedAt: new Date() })
      .where(and(eq(agentRuns.id, runId), eq(agentRuns.leaseOwner, REPLICA_ID)))
      .catch((err) => console.warn(`[runtime] lease renew failed run=${runId}`, err));
    if (renewFreeSlot) {
      void renewFreeSlot().catch((err) => console.warn(`[runtime] free slot renew failed run=${runId}`, err));
    }
  }, LEASE_HEARTBEAT_MS);
  leaseTimer.unref?.();

  let lastAssistantText = "";
  const sandboxProvider = createSandboxProvider();
  const defaultWs = await getOrCreateDefaultWorkspace(run.userId);
  const workspacePrefix = defaultWs.storagePrefix;
  const managedSandbox = createManagedSandbox({
    userId: run.userId,
    conversationId: run.conversationId,
    warm: isWarmSandboxEligibleRun(run.triggerSource, conversation.kind),
    workspaceId: defaultWs.id,
    workspacePrefix,
    storage: workspaceStorage,
    sandboxProvider,
    registerRunId: runId,
    logPrefix: "[sandbox-sync]",
  });
  registerActiveRun(runId, {
    abort,
    leaseTimer,
    killSandbox: managedSandbox.forceKill,
  });

  const finish = async (
    status: "completed" | "failed" | "cancelled" | "interrupted",
    error?: { code: string; message: string },
  ) => {
    unregisterActiveRun(runId);
    clearRunWakeups(runId);
    await managedSandbox.cleanup();
    // Free the per-user free-model slot before flipping DB status to terminal
    // or emitting SSE `done` so immediate follow-ups never race the lock.
    if (releaseFreeSlot) {
      await releaseFreeSlot().catch((err) => console.warn(`[runtime] free slot release failed run=${runId}`, err));
    }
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
      .catch((err) => console.warn(`[runtime] failed to persist terminal run status run=${runId} status=${status}`, err));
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
    telemetryOptInForTrace = Boolean(preference?.telemetryOptIn);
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
      : await getMemoryDocuments(run.userId).catch((err) => { console.warn(`[runtime] failed to load memory documents user=${run.userId}`, err); return null; });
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
    const usingFreeModel = isSystemFreeCredentialId(credential.id);
    if (usingFreeModel) {
      releaseFreeSlot = await acquireSystemFreeRunSlot(run.userId, new Date(), {
        runId,
      });
      renewFreeSlot = async () => {
        await renewSystemFreeRunSlot(run.userId, runId);
      };
    }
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
    const {
      isCustom,
      catalogEntry,
      supportsVision,
      supportsPdf,
      contextWindow,
      reasoningLevels,
      pricingOverride: override,
    } = await resolveChatModelCapabilities({
      credential,
      modelId,
      userId: run.userId,
    });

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
    const initialMessageRows = await listMessages(run.conversationId);
    const hydratedHistory = await hydrateModelMessages(initialMessageRows, {
      storage: workspaceStorage,
      supportsVision,
      canReadKey: (key) =>
        accessiblePrefixes.some((prefix) => key.startsWith(`${prefix}/`)),
    });
    const effectiveReasoning = validateReasoningForModel(
      modelId,
      modelRef?.reasoning,
      {
        isCustom,
        endpointReasoningLevels: reasoningLevels,
      },
    );
    const defaultSubagentModelLabel = preference?.subagentModelJson
      ? `${preference.subagentModelJson.modelId}${
          preference.subagentModelJson.reasoning &&
          preference.subagentModelJson.reasoning !== "provider-default"
            ? ` (reasoning: ${preference.subagentModelJson.reasoning})`
            : ""
        }`
      : null;
    const effectiveContextWindow = contextWindow ?? catalogEntry?.contextWindow ?? null;
    let lastStepInputTokens = 0;
    let autoCompactedInRun = false;
    const reloadHistoryWithContext = async () => {
      const reloaded = await hydrateModelMessages(await listMessages(run.conversationId), {
        storage: workspaceStorage,
        supportsVision,
        canReadKey: (key) =>
          accessiblePrefixes.some((prefix) => key.startsWith(`${prefix}/`)),
      });
      return attachDynamicTrailingContext({
        history: reloaded,
        conversationId: run.conversationId,
        userId: run.userId,
        lastDeviceEventAt: conversation.lastDeviceEventAt,
        timezone: preference?.timezone ?? "UTC",
        isGroupChannel,
        defaultSubagentModel: defaultSubagentModelLabel,
        sandboxWorkspaces:
          sandboxProvider.enabled && sandboxPlans.length > 0 ? sandboxPlans : undefined,
      });
    };
    let history = await attachDynamicTrailingContext({
      history: hydratedHistory,
      conversationId: run.conversationId,
      userId: run.userId,
      lastDeviceEventAt: conversation.lastDeviceEventAt,
      timezone: preference?.timezone ?? "UTC",
      isGroupChannel,
      defaultSubagentModel: defaultSubagentModelLabel,
      sandboxWorkspaces: sandboxProvider.enabled && sandboxPlans.length > 0 ? sandboxPlans : undefined,
    });
    if (effectiveContextWindow && effectiveContextWindow > 0) {
      let latestSummaryAt = 0;
      for (const row of initialMessageRows) {
        if (row.supersededBySeq === null && row.isCompactedSummary) {
          latestSummaryAt = Math.max(latestSummaryAt, row.createdAt.getTime());
        }
      }
      const [lastUsage] = await db
        .select({
          inputTokens: usageLedger.inputTokens,
          modelId: usageLedger.modelId,
          createdAt: usageLedger.createdAt,
        })
        .from(usageLedger)
        .where(eq(usageLedger.conversationId, run.conversationId))
        .orderBy(desc(usageLedger.createdAt))
        .limit(1);
      const hasFreshPriorUsage =
        lastUsage &&
        lastUsage.modelId === modelId &&
        lastUsage.inputTokens > 0 &&
        lastUsage.createdAt.getTime() >= latestSummaryAt;
      const projectedInputTokens = hasFreshPriorUsage
        ? lastUsage.inputTokens + estimateLatestUserTurnTokens(hydratedHistory)
        : estimateMessagesTokens(hydratedHistory);
      if (projectedInputTokens >= effectiveContextWindow * 0.85) {
        try {
          const compacted = await compactConversation(run.conversationId, run.userId, {
            languageModel,
            keepRecentExchanges: 8,
            source: "auto",
            abortSignal: abort.signal,
          });
          if (compacted.compacted) {
            autoCompactedInRun = true;
            history = await reloadHistoryWithContext();
            console.log(
              `[runtime] pre-flight auto-compacted conversation=${run.conversationId} projected=${projectedInputTokens} limit=${effectiveContextWindow} summarized=${compacted.summarizedCount ?? 0} kept=${compacted.keptCount ?? 0} llm=${Boolean(compacted.usedLlm)}`,
            );
          }
        } catch (err) {
          console.warn("[runtime] pre-flight auto-compaction failed", err);
        }
        const degraded = degradeOlderInlineImages(history, { keepLastUserImages: 1 });
        if (degraded.degradedCount > 0) {
          history = degraded.messages;
          console.log(
            `[runtime] pre-flight degraded ${degraded.degradedCount} older inline image(s) conversation=${run.conversationId}`,
          );
        }
      }
    }
    const toolImagesByCallId = new Map<string, ToolResultImage[]>();
    const sharedCallbacks = createSharedToolCallbacks({
      userId: run.userId,
      conversationId: run.conversationId,
      isGroupChannel,
      onWorkspacesChanged: async () => {
        const refreshed = await listAccessibleWorkspacesForUser(run.userId);
        const freshPlans = resolveSandboxMountPlans(refreshed);
        sandboxPlans.splice(0, sandboxPlans.length, ...freshPlans);
      },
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
      mountedWorkspaces: sandboxPlans,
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
      getSandbox: managedSandbox.getSandbox,
      getWarmSandbox: managedSandbox.getWarmSandbox,
      invalidateSandbox: managedSandbox.invalidateSandbox,
      onCloudFileWrite: managedSandbox.onCloudFileWrite,
      afterSandboxExec: managedSandbox.afterSandboxExec,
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
        const [clearedPending] = await db
          .update(pendingApprovals)
          .set({
            status,
            decisionReason: decision.reason ?? null,
            secretValuesEncrypted: null,
            resolvedAt: new Date(),
          })
          .where(and(eq(pendingApprovals.id, approvalId), eq(pendingApprovals.status, "pending")))
          .returning({ id: pendingApprovals.id });
        if (!clearedPending && decision.secretValues) {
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
      requestQuestion: async (questionInput) => {
        const questionId = crypto.randomUUID();
        const expiresAt = new Date(Date.now() + ASK_QUESTION_TIMEOUT_MS);
        const record = {
          questionId,
          runId,
          conversationId: run.conversationId,
          toolCallId: questionInput.toolCallId,
          userId: run.userId,
          questions: questionInput.questions,
          expiresAt: expiresAt.toISOString(),
          ownerReplicaId: REPLICA_ID,
        };
        const waitSignal = questionInput.abortSignal
          ? AbortSignal.any([abort.signal, questionInput.abortSignal])
          : abort.signal;
        emit(runId, {
          type: "ask_question_requested",
          questionId,
          conversationId: run.conversationId,
          toolCallId: questionInput.toolCallId,
          questions: questionInput.questions,
          requiredUserId: run.userId,
          expiresAt: record.expiresAt,
        });
        const resolution = await askQuestionManager.registerAndWait(
          record,
          ASK_QUESTION_TIMEOUT_MS,
          waitSignal,
        );
        if (!resolution.emittedByHandler) {
          emit(runId, {
            type: "ask_question_resolved",
            questionId,
            conversationId: run.conversationId,
            status: resolution.status,
            ...(resolution.answers !== undefined ? { answers: resolution.answers } : {}),
            reason: resolution.reason ?? null,
            resolvedByUserId: resolution.resolvedByUserId ?? null,
          });
        }
        return {
          questionId,
          status: resolution.status,
          ...(resolution.answers !== undefined ? { answers: resolution.answers } : {}),
          reason: resolution.reason ?? null,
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
        mountedWorkspaces: sandboxPlans,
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
        onCloudFileWrite: (relPath, data, targetPrefix) =>
          ctx.onCloudFileWrite ? ctx.onCloudFileWrite(relPath, data, targetPrefix) : Promise.resolve(),
        afterSandboxExec: () =>
          ctx.afterSandboxExec ? ctx.afterSandboxExec() : Promise.resolve(),
        callDeviceBuiltin: sharedCallbacks.callDeviceBuiltin,
        onBackgroundWakeup: (convId) => triggerBackgroundWakeupRun(convId),
      }),
      runBackgroundExec: async (execInput: RunBackgroundExecInput): Promise<RunBackgroundExecResult> => {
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
        const notifyAfterSeconds = clampNotifyAfterSeconds(execInput.notifyAfterSeconds);
        const notifyAt =
          notifyAfterSeconds !== null
            ? new Date(Date.now() + notifyAfterSeconds * 1000)
            : null;
        const logRelPath = backgroundExecLogRelPath(taskId);
        const workspaceLogPath = backgroundExecWorkspaceLogPath(taskId);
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
          notifyAt,
          permissionMode: run.permissionMode,
          triggerSource: run.triggerSource,
        });
        if (!reserved.ok) {
          return {
            ok: false,
            error: { code: reserved.code, message: reserved.message },
          };
        }
        const taskAbort = execInput.adopted?.abort ?? new AbortController();
        // Synchronously hold a sandbox lease before returning so parent run cleanup
        // never tears down or nulls syncSession while this cloud command runs.
        const releaseSandboxLease = isCloud ? managedSandbox.holdLease() : null;
        const timeoutMs = Math.min(BACKGROUND_EXEC_TIMEOUT_MS, execInput.timeoutSeconds * 1000);
        const liveOutput = createLiveOutputTail(REMOTE_EXEC_BUFFER_MAX_CHARS);
        registerBackgroundTask({
          taskId,
          conversationId: run.conversationId,
          parentRunId: runId,
          userId: run.userId,
          abort: taskAbort,
          getLogTail: () => {
            const joined = execInput.adopted?.getOutput?.() || liveOutput.joined();
            return joined ? extractUtf8Tail(joined, BG_EXEC_LOG_TAIL_BYTES) : "";
          },
        });
        if (notifyAfterSeconds !== null) {
          const timer = setTimeout(() => {
            void checkDueBackgroundTaskNotifications({ taskId }).catch((err) => { console.warn(`[tasks] notify check failed task=${taskId}`, err); return 0; });
          }, notifyAfterSeconds * 1000);
          timer.unref?.();
          setBackgroundTaskNotifyTimer(taskId, timer);
        }
        const convId = run.conversationId;
        const finishExec = async (
          finalStatus: BackgroundTaskStatus,
          summaryText: string,
          errorCode: string | null,
          errorMessage: string | null,
        ) => {
          unregisterBackgroundTask(taskId);
          let savedLogPath: string | null = null;
          if (summaryText.length > 0) {
            try {
              await workspaceStorage.write(`${workspacePrefix}/${logRelPath}`, summaryText, "text/plain");
              savedLogPath = workspaceLogPath;
            } catch (err) {
              console.warn(`[tasks] failed to persist bg exec log task=${taskId}`, err);
              savedLogPath = null;
            }
          }
          if (finalStatus === "cancelled") {
            await db
              .update(backgroundTasks)
              .set({
                status: "cancelled",
                errorCode,
                errorMessage,
                ...(savedLogPath ? { logPath: savedLogPath } : {}),
                notifyAt: null,
                wakePending: false,
                finishedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")))
              .catch((err) => console.warn(`[tasks] failed to mark cancelled task=${taskId}`, err));
            return;
          }
          let finalSummary = summaryText;
          if (Buffer.byteLength(summaryText, "utf8") > BG_EXEC_LOG_PREVIEW_BYTES) {
            finalSummary = savedLogPath
              ? formatKeepEndsPreview(summaryText, savedLogPath, {
                  headBytes: 1024,
                  tailBytes: 4000,
                })
              : extractUtf8Tail(summaryText, 6000);
          }
          const logTail = summaryText
            ? extractUtf8Tail(summaryText, BG_EXEC_LOG_TAIL_BYTES)
            : null;
          const [settled] = await db
            .update(backgroundTasks)
            .set({
              status: finalStatus,
              resultSummary: finalSummary || null,
              logPath: savedLogPath,
              notifyAt: null,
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
            logPath: savedLogPath,
            logTail,
            steps: 1,
            toolCallCount: 1,
            summary: finalSummary,
            errorCode,
            errorMessage,
          };
          if (hasActiveRunHandle(runId)) {
            enqueueRunWakeup(runId, notice);
          } else if (await hasActiveVoiceCallAsync(convId)) {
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
              await sbx.renew(Math.ceil(timeoutMs / 1000) + 120).catch((err) => console.warn(`[tasks] sandbox renew failed task=${taskId}`, err));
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
              const execCall = execInput.adopted
                ? execInput.adopted.promise
                : sbx.exec(execInput.command, {
                    workingDirectory: execInput.cwd ?? SANDBOX_DEFAULT_MOUNT_PATH,
                    timeoutSeconds: Math.ceil(timeoutMs / 1000),
                    signal: taskAbort.signal,
                    onStdout: liveOutput.appendStdout,
                    onStderr: liveOutput.appendStderr,
                  });
              let res;
              try {
                res = await Promise.race([execCall, abortPromise]);
              } finally {
                if (onAbort) taskAbort.signal.removeEventListener("abort", onAbort);
              }
              await ctx.afterSandboxExec?.().catch((err) => console.warn(`[tasks] post-exec sandbox sync failed task=${taskId}`, err));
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
              .catch((err) => console.warn(`[tasks] failed to record remoteJobId task=${taskId}`, err));
            let outOffset = 0;
            let errOffset = 0;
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
                await finishExec("failed", liveOutput.joined(), "timeout", "Background exec timed out");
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
                  liveOutput.joined().trim(),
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
              if (poll.stdout) liveOutput.appendStdout(poll.stdout);
              if (poll.stderr) liveOutput.appendStderr(poll.stderr);
              if (typeof poll.offsets?.stdout === "number") outOffset = poll.offsets.stdout;
              if (typeof poll.offsets?.stderr === "number") errOffset = poll.offsets.stderr;
              if (poll.status === "exited") {
                const code = typeof poll.exitCode === "number" ? poll.exitCode : 0;
                const combined = [
                  `exit_code: ${code}`,
                  liveOutput.stdout ? `stdout:\n${liveOutput.stdout}` : "",
                  liveOutput.stderr ? `stderr:\n${liveOutput.stderr}` : "",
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
          } finally {
            if (releaseSandboxLease) {
              await releaseSandboxLease().catch((err) => {
                console.warn(`[tasks] sandbox lease release failed task=${taskId}`, err);
              });
            }
          }
        })();

        return {
          ok: true,
          taskId,
          status: "running" as const,
          logPath: workspaceLogPath,
          ...(notifyAt ? { notifyAt: notifyAt.toISOString() } : {}),
          note: notifyAt
            ? `Background exec launched on ${target} (progress check scheduled in ${notifyAfterSeconds}s). Continue with other work; you will be automatically notified. Full logs will be saved to ${workspaceLogPath} when complete. Use manage_task only to inspect output or kill it.`
            : `Background exec launched on ${target}. Continue with other work; you will be automatically notified when it finishes. Full logs will be saved to ${workspaceLogPath} when complete. Use manage_task only to inspect output or kill it.`,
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
        mountedWorkspaces: sandboxPlans,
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
        onCloudFileWrite: (relPath, data, targetPrefix) =>
          ctx.onCloudFileWrite ? ctx.onCloudFileWrite(relPath, data, targetPrefix) : Promise.resolve(),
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
        role: "user" | "assistant" | "tool" | "system_divider";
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
        const costUsd = computeStepUsageCost({
          modelId,
          catalogEntry,
          pricingOverride: override,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        });
        totalSteps += 1;
        if (inputTokens > 0) lastStepInputTokens = inputTokens;
        if (usingFreeModel) {
          await recordSystemFreeTokenUsage(run.userId, inputTokens + outputTokens);
        }
        await recordStepUsageLedger({
          userId: run.userId,
          orgId: credential.orgId ?? null,
          conversationId: run.conversationId,
          runId,
          credentialId: credential.id,
          stepNumber: step.stepNumber,
          provider: step.model.provider,
          modelId: step.model.modelId,
          triggerSource: run.triggerSource,
          metrics: {
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            reasoningTokens,
            costUsd,
          },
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
          contextLimit: contextWindow ?? catalogEntry?.contextWindow ?? null,
        });
        // Persist each completed step atomically so restarts/approvals never lose prior tool steps.
        if (step.text?.trim()) {
          lastAssistantText = step.text.trim();
        }
        const batch = buildStepMessageBatch({
          text: step.text,
          reasoning: extractStepReasoning(
            step as {
              reasoning?: ReadonlyArray<{
                type?: string;
                text?: string;
                providerMetadata?: unknown;
              }>;
              reasoningText?: string;
            },
          ),
          sourceProvider: credential.provider,
          toolCalls: (step.toolCalls ?? []).map(
            (tc): PersistedStepToolCall => ({
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              input: tc.input,
              providerMetadata: (tc as { providerMetadata?: Record<string, unknown> })
                .providerMetadata,
            }),
          ),
          toolResults: (step.toolResults ?? []).map(
            (tr): PersistedStepToolResult => ({
              toolCallId: tr.toolCallId,
              toolName: tr.toolName,
              output: tr.output,
            }),
          ),
          getToolImages: (callId) => toolImagesByCallId.get(callId),
          userId: run.userId,
        });
        if (batch.length > 0) {
          await persistStepItems(batch);
          persistedSteps += 1;
        }
      },
      prepareStep: async ({ messages: stepMessages }) => {
        const memNotices = drainRunWakeups(runId);
        // Active voice calls own background task completion delivery via /notices.
        const dbNotices = (await hasActiveVoiceCallAsync(run.conversationId))
          ? []
          : await db
              .update(backgroundTasks)
              .set({ wakePending: false, updatedAt: new Date() })
              .where(
                and(
                  eq(backgroundTasks.conversationId, run.conversationId),
                  eq(backgroundTasks.wakePending, true),
                  inArray(backgroundTasks.status, [
                    "completed",
                    "failed",
                    "cancelled",
                    "interrupted",
                  ]),
                ),
              )
              .returning()
              .catch((err) => { console.warn(`[tasks] failed to claim background notices conv=${run.conversationId}`, err); return []; });
        const fresh: BackgroundTaskNotice[] = [];
        for (const notice of memNotices) {
          const wakeupKey = `${notice.taskId}:${notice.noticeKind ?? "completed"}`;
          if (seenWakeupIds.has(wakeupKey)) continue;
          seenWakeupIds.add(wakeupKey);
          fresh.push(notice);
        }
        for (const row of dbNotices) {
          const wakeupKey = `${row.id}:completed`;
          if (seenWakeupIds.has(wakeupKey)) continue;
          seenWakeupIds.add(wakeupKey);
          fresh.push({
            taskId: row.id,
            kind: row.kind,
            role: row.role ?? "Subagent",
            modelId: row.modelId,
            status: row.status as BackgroundTaskStatus,
            logPath: row.logPath ?? null,
            logTail: row.resultSummary
              ? extractUtf8Tail(row.resultSummary, BG_EXEC_LOG_TAIL_BYTES)
              : null,
            steps: row.steps,
            toolCallCount: row.toolCallCount,
            summary: row.resultSummary ?? "",
            errorCode: row.errorCode,
            errorMessage: row.errorMessage,
          });
        }
        const freshWakeups: ModelMessage[] = [];
        if (fresh.length > 0) {
          if (
            managedSandbox.getWarmSandbox() &&
            fresh.some((n) => (n.noticeKind ?? "completed") === "completed")
          ) {
            await managedSandbox.refreshFromRemote().catch((err) => {
              console.warn(`[runtime] warm sandbox refresh failed conv=${run.conversationId}`, err);
            });
          }
          const text = fresh.map(formatBackgroundTaskNotice).join("\n\n");
          freshWakeups.push({ role: "user", content: text });
          await persistStepItems([
            {
              role: "system_divider",
              partsJson: buildBackgroundTaskNoticeParts(fresh),
              userId: run.userId,
            },
          ]).catch((err) => console.warn(`[runtime] failed to persist wakeup notice divider conv=${run.conversationId}`, err));
        }
        const steeredRows = await claimPendingMessages(run.conversationId, {
          steerOnly: true,
        }).catch((err) => { console.warn(`[runtime] failed to claim steered messages conv=${run.conversationId}`, err); return []; });
        const steeredModelMessages: ModelMessage[] = [];
        if (steeredRows.length > 0) {
          const itemsToPersist: Array<{
            role: "user";
            partsJson: unknown[];
            userId: string;
          }> = [];
          const rowsToHydrate: Array<typeof pendingMessages.$inferSelect & { partsJson: unknown[] }> = [];
          for (const row of steeredRows) {
            const parts = await buildUserMessageParts(
              row.userId,
              row.content,
              Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [],
            );
            itemsToPersist.push({
              role: "user",
              partsJson: parts,
              userId: row.userId,
            });
            rowsToHydrate.push({ ...row, partsJson: parts });
          }
          await persistStepItems(itemsToPersist).catch((err) => {
            console.warn("[runtime] failed to persist steered message(s)", err);
          });
          const hydratedSteers = await hydrateModelMessages(
            rowsToHydrate.map((row) => ({
              id: row.id,
              conversationId: run.conversationId,
              seq: 0,
              role: "user" as const,
              partsJson: row.partsJson,
              supersededBySeq: null,
              isCompactedSummary: false,
              userId: row.userId,
              createdAt: row.createdAt,
              updatedAt: row.updatedAt,
            })) as Parameters<typeof hydrateModelMessages>[0],
            {
              storage: workspaceStorage,
              supportsVision,
              canReadKey: (key) =>
                accessiblePrefixes.some((prefix) => key.startsWith(`${prefix}/`)),
            },
          );
          steeredModelMessages.push(...hydratedSteers);
        }
        const injectedMessages = [...freshWakeups, ...steeredModelMessages];
        let combinedMessages =
          injectedMessages.length > 0
            ? [...stepMessages, ...injectedMessages]
            : stepMessages;
        const projectedStepTokens =
          lastStepInputTokens +
          (steeredModelMessages.length > 0 ? estimateMessagesTokens(steeredModelMessages) : 0);
        if (
          effectiveContextWindow &&
          effectiveContextWindow > 0 &&
          projectedStepTokens >= effectiveContextWindow * 0.8
        ) {
          if (!autoCompactedInRun && projectedStepTokens >= effectiveContextWindow * 0.85) {
            await persistChain.catch((err) => console.warn(`[runtime] persistChain failed before compaction run=${runId}`, err));
            try {
              const compacted = await compactConversation(run.conversationId, run.userId, {
                languageModel,
                keepRecentExchanges: 8,
                source: "auto",
                abortSignal: abort.signal,
              });
              if (compacted.compacted) {
                autoCompactedInRun = true;
                lastStepInputTokens = 0;
                combinedMessages = await reloadHistoryWithContext();
                console.log(
                  `[runtime] auto-compacted conversation=${run.conversationId} summarized=${compacted.summarizedCount ?? 0} kept=${compacted.keptCount ?? 0} llm=${Boolean(compacted.usedLlm)}`,
                );
              }
            } catch (err) {
              console.warn("[runtime] auto-compaction failed", err);
            }
          }
          if (lastStepInputTokens >= effectiveContextWindow * 0.8 || projectedStepTokens >= effectiveContextWindow * 0.8) {
            if (!autoCompactedInRun || lastStepInputTokens > 0) {
              const degraded = degradeOlderInlineImages(combinedMessages, {
                keepLastUserImages: 1,
              });
              combinedMessages = pruneMessages({
                messages: degraded.messages,
                reasoning: "before-last-message",
                toolCalls: "before-last-3-messages",
                emptyMessages: "remove",
              });
            }
          }
        }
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

    enteredLangfuseTrace = true;
    const result = await withLangfuseTrace(
      {
        userId: run.userId,
        sessionId: run.conversationId,
        traceName: `run:${runId}`,
        tags: [run.triggerSource],
        modelAlias: usingFreeModel ? modelId : undefined,
        detachContext: true,
        optIn: telemetryOptInForTrace,
      },
      async () => {
        const runStreamAttempt = async (
          attemptMessages: ModelMessage[],
          allowOverflowRetry: boolean,
        ) => {
          const stream = await agent.stream({
            messages: attemptMessages,
            abortSignal: abort.signal,
          });
          let stepIndex = 0;
          const fallbackCalls: PersistedStepToolCall[] = [];
          const fallbackResults: PersistedStepToolResult[] = [];
          let assistantText = "";
          let fallbackReasoning = "";
          let streamError: { code: string; message: string } | null = null;
          let overflowRawError: unknown = null;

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
                if (persistedSteps === 0) fallbackReasoning += part.text;
                emit(runId, { type: "reasoning_delta", text: part.text });
                break;
              case "tool-call": {
                const toolCall = part as unknown as PersistedStepToolCall;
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
                if (persistedSteps === 0) fallbackCalls.push(toolCall);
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
                if (persistedSteps === 0) {
                  const toolResult = part as unknown as PersistedStepToolResult;
                  fallbackResults.push(toolResult);
                }
                break;
              }
              case "tool-error": {
                if (persistedSteps === 0) {
                  const toolError = part as unknown as {
                    toolCallId: string;
                    toolName: string;
                    error?: unknown;
                  };
                  fallbackResults.push({
                    toolCallId: toolError.toolCallId,
                    toolName: toolError.toolName,
                    output: {
                      type: "error-text",
                      value:
                        toolError.error instanceof Error
                          ? toolError.error.message
                          : String(toolError.error),
                    },
                  });
                }
                break;
              }
              case "error": {
                if (
                  allowOverflowRetry &&
                  !assistantText.trim() &&
                  isContextOverflowError(part.error)
                ) {
                  overflowRawError = part.error;
                  break;
                }
                const message =
                  part.error instanceof Error ? part.error.message : String(part.error);
                streamError = { code: "model_error", message };
                emit(runId, { type: "error", code: "model_error", message });
                break;
              }
              default:
                break;
            }
            if (overflowRawError) break;
          }
          await Promise.resolve(stream.text).catch(() => assistantText);
          return {
            assistantText,
            fallbackReasoning,
            fallbackCalls,
            fallbackResults,
            streamError,
            overflowRawError,
          };
        };

        let attempt = await runStreamAttempt(history, true);
        if (attempt.overflowRawError && !abort.signal.aborted) {
          console.warn(
            `[runtime] context overflow detected conversation=${run.conversationId}; compacting and retrying once`,
          );
          await persistChain.catch((err) => console.warn(`[runtime] persistChain failed before overflow compaction run=${runId}`, err));
          let didCompact = false;
          if (!autoCompactedInRun) {
            try {
              const compacted = await compactConversation(run.conversationId, run.userId, {
                languageModel,
                keepRecentExchanges: 8,
                source: "auto",
                abortSignal: abort.signal,
              });
              didCompact = compacted.compacted;
              if (didCompact) autoCompactedInRun = true;
            } catch (err) {
              console.warn("[runtime] overflow retry compaction failed", err);
            }
          }
          let retryMessages = didCompact ? await reloadHistoryWithContext() : history;
          let degraded = degradeOlderInlineImages(retryMessages, { keepLastUserImages: 1 });
          if (!didCompact && degraded.degradedCount === 0) {
            degraded = degradeOlderInlineImages(retryMessages, { keepLastUserImages: 0 });
          }
          retryMessages = pruneMessages({
            messages: degraded.messages,
            reasoning: "all",
            toolCalls: "before-last-message",
            emptyMessages: "remove",
          });
          lastStepInputTokens = 0;
          attempt = await runStreamAttempt(retryMessages, false);
        }
        return {
          assistantText: attempt.assistantText,
          fallbackReasoning: attempt.fallbackReasoning,
          fallbackCalls: attempt.fallbackCalls,
          fallbackResults: attempt.fallbackResults,
          streamError: attempt.streamError,
        };
      },
    );

    await persistChain;
    if (!lastAssistantText && result.assistantText.trim()) {
      lastAssistantText = result.assistantText.trim();
    }
    if (
      persistedSteps === 0 &&
      (result.assistantText.trim() ||
        result.fallbackCalls.length > 0 ||
        result.fallbackReasoning.trim())
    ) {
      const fallbackItems = buildStepMessageBatch({
        text: result.assistantText,
        reasoning: result.fallbackReasoning.trim()
          ? [{ text: result.fallbackReasoning }]
          : undefined,
        sourceProvider: credential.provider,
        toolCalls: result.fallbackCalls,
        toolResults: result.fallbackResults,
        getToolImages: (callId) => toolImagesByCallId.get(callId),
        userId: run.userId,
      });
      if (fallbackItems.length > 0) {
        await appendMessagesAtomic(run.conversationId, fallbackItems);
      }
    }

    if (isShutdownAbort(abort.signal)) {
      unregisterActiveRun(runId);
      clearRunWakeups(runId);
      return;
    }
    if (run.cancelRequested || abort.signal.aborted) {
      await finish("cancelled");
    } else if (result.streamError && !result.assistantText.trim()) {
      await finish("failed", result.streamError);
    } else {
      await finish("completed");
    }
  } catch (error) {
    if (isShutdownAbort(abort.signal)) {
      // Leave DB status as `running` with expired lease (released during shutdown)
      // so the replacement replica's reaper auto-resumes while OTel spans flush cleanly.
      unregisterActiveRun(runId);
      clearRunWakeups(runId);
      return;
    }
    if (abort.signal.aborted || (error as { name?: string })?.name === "AbortError") {
      await finish("cancelled");
    } else {
      const code =
        error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
          ? (error as { code: string }).code
          : "internal_error";
      const message = error instanceof Error ? error.message : String(error);
      if (!enteredLangfuseTrace && telemetryOptInForTrace) {
        await recordLangfuseErrorSpan(
          {
            userId: run.userId,
            sessionId: run.conversationId,
            traceName: `run:${runId}`,
            tags: [run.triggerSource, "pre_loop_error"],
            detachContext: true,
            optIn: true,
          },
          { code, message },
        );
      }
      await finish("failed", { code, message });
    }
  } finally {
    if (releaseFreeSlot) {
      await releaseFreeSlot().catch((err) => console.warn(`[runtime] free slot release failed run=${runId}`, err));
    }
    if (!isShutdownAbort(abort.signal)) {
      await drainPendingAndContinue(run.conversationId).catch((err) => console.warn(`[runtime] drain pending failed conv=${run.conversationId}`, err));
      await triggerBackgroundWakeupRun(run.conversationId).catch((err) => console.warn(`[runtime] background wakeup failed conv=${run.conversationId}`, err));
    }
  }
}

async function enqueueRun(
  values: Omit<typeof agentRuns.$inferInsert, "id" | "status">,
): Promise<string> {
  const runId = crypto.randomUUID();
  await db.insert(agentRuns).values({
    id: runId,
    status: "queued",
    ...values,
  });
  setImmediate(() => {
    runWithDetachedOtelContext(() => {
      const runPromise = executeRun(runId)
        .catch((err) => console.error(`[runtime] executeRun failed run=${runId}`, err))
        .finally(() => {
          inFlightRunPromises.delete(runId);
        });
      inFlightRunPromises.set(runId, runPromise);
    });
  });
  return runId;
}

let unsubscribeProgressWakeup: (() => void) | null = null;

export function initProgressWakeupCluster(): void {
  unsubscribeProgressWakeup?.();
  unsubscribeProgressWakeup = subscribeJson(
    REDIS_CHANNELS.CTRL_WAKE_PROGRESS,
    (payload) => {
      const msg = payload as {
        runId?: unknown;
        notice?: BackgroundTaskNotice;
      } | null;
      if (!msg || typeof msg.runId !== "string" || !msg.runId || !msg.notice) {
        return;
      }
      if (hasActiveRunHandle(msg.runId)) {
        enqueueRunWakeup(msg.runId, msg.notice);
      }
    },
  );
}

export async function triggerBackgroundProgressWakeup(
  conversationId: string,
  notice: BackgroundTaskNotice,
): Promise<void> {
  const active = await findActiveRun(conversationId);
  if (active) {
    if (hasActiveRunHandle(active.id)) {
      enqueueRunWakeup(active.id, notice);
    } else {
      await publishJson(REDIS_CHANNELS.CTRL_WAKE_PROGRESS, {
        runId: active.id,
        notice,
      });
    }
    return;
  }
  if (await hasActiveVoiceCallAsync(conversationId)) return;
  const conversation = await findConversationById(conversationId);
  if (!conversation) return;
  const recentMessages = await listMessages(conversationId);
  if (countWakeupDepth(recentMessages) >= MAX_BACKGROUND_WAKEUP_DEPTH) {
    console.warn(
      `[tasks] wakeup chain depth limit (${MAX_BACKGROUND_WAKEUP_DEPTH}) reached for conversation ${conversationId}; skipping progress wakeup run`,
    );
    return;
  }
  await appendMessage({
    conversationId,
    role: "system_divider",
    partsJson: buildBackgroundTaskNoticeParts([notice]),
    userId: conversation.ownerUserId,
  });
  await enqueueRun({
    conversationId,
    userId: conversation.ownerUserId,
    triggerSource: "heartbeat",
    modelJson: conversation.lastUsedModelJson,
    permissionMode: conversation.permissionMode,
  });
}

export async function triggerBackgroundWakeupRun(conversationId: string): Promise<void> {
  const active = await findActiveRun(conversationId);
  if (active) return;
  if (await hasActiveVoiceCallAsync(conversationId)) return;
  const settled = await db
    .select()
    .from(backgroundTasks)
    .where(
      and(
        eq(backgroundTasks.conversationId, conversationId),
        eq(backgroundTasks.wakePending, true),
        inArray(backgroundTasks.status, [
          "completed",
          "failed",
          "cancelled",
          "interrupted",
        ]),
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
    partsJson: buildBackgroundTaskNoticeParts(
      claimed.map((row) => ({
        taskId: row.id,
        kind: row.kind,
        role: row.role ?? "Subagent",
        modelId: row.modelId,
        status: row.status as BackgroundTaskStatus,
        logPath: row.logPath ?? null,
        logTail: row.resultSummary
          ? extractUtf8Tail(row.resultSummary, BG_EXEC_LOG_TAIL_BYTES)
          : null,
        steps: row.steps,
        toolCallCount: row.toolCallCount,
        summary: row.resultSummary ?? "",
        errorCode: row.errorCode,
        errorMessage: row.errorMessage,
      })),
    ),
    userId: claimed[0]!.userId,
  });
  const latest = claimed[claimed.length - 1]!;
  // Automatic wakeups run unattended (cannot execute interactive HITL or
  // unapproved destructive actions on paired devices).
  await enqueueRun({
    conversationId,
    userId: latest.userId,
    triggerSource: "heartbeat",
    modelJson: conversation.lastUsedModelJson,
    permissionMode: conversation.permissionMode,
  });
}

export interface PendingMessageItem {
  id: string;
  content: string;
  attachments: SendMessageInput["attachments"];
  steer: boolean;
  createdAt: string;
}

export function sortPendingMessageRows<T extends { createdAt: Date; id: string }>(
  rows: T[],
): T[] {
  return [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
}

export function toPendingMessageItem(
  row: typeof pendingMessages.$inferSelect,
): PendingMessageItem {
  return {
    id: row.id,
    content: row.content,
    attachments: Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [],
    steer: row.steer,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function claimPendingMessages(
  conversationId: string,
  opts: { steerOnly?: boolean } = {},
): Promise<Array<typeof pendingMessages.$inferSelect>> {
  const conds = [
    eq(pendingMessages.conversationId, conversationId),
    eq(pendingMessages.status, "pending"),
  ];
  if (opts.steerOnly) {
    conds.push(eq(pendingMessages.steer, true));
  }
  const claimed = await db
    .update(pendingMessages)
    .set({ status: "delivered", updatedAt: new Date() })
    .where(and(...conds))
    .returning();
  return sortPendingMessageRows(claimed);
}

export async function buildUserMessageParts(
  userId: string,
  content: string,
  attachments: SendMessageInput["attachments"] = [],
): Promise<unknown[]> {
  const userParts: unknown[] = [];
  if (content.trim()) userParts.push({ type: "text", text: content });
  const allowedPrefixes =
    attachments.length > 0
      ? (await listAccessibleWorkspacesForUser(userId)).map((ws) => ws.storagePrefix)
      : [];
  for (const attachment of attachments) {
    const wsPath = attachmentWorkspacePath(attachment.storageKey, attachment.filename);
    if (attachment.mimeType.startsWith("image/")) {
      userParts.push({
        type: "text",
        text: `[Image attachment: ${wsPath} (${attachment.mimeType}, ${attachment.sizeBytes} bytes) — attached inline when vision is enabled; do not call read_file on it unless you need the file on disk.]`,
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
        text: `[File attachment: ${wsPath} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)]`,
      });
      const keyAllowed = allowedPrefixes.some((prefix) =>
        attachment.storageKey.startsWith(`${prefix}/`),
      );
      if (keyAllowed) {
        userParts.push({
          type: "file-ref",
          storageKey: attachment.storageKey,
          filename: attachment.filename,
          mimeType: attachment.mimeType,
          sizeBytes: attachment.sizeBytes,
        });
      }
    }
  }
  return userParts;
}

async function drainPendingAndContinue(conversationId: string): Promise<void> {
  const claimed = await claimPendingMessages(conversationId);
  if (claimed.length === 0) return;
  const conversation = await findConversationById(conversationId);
  if (!conversation) return;
  for (const row of claimed) {
    const parts = await buildUserMessageParts(
      row.userId,
      row.content,
      Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [],
    );
    await appendMessage({
      conversationId,
      role: "user",
      partsJson: parts,
      userId: row.userId,
    });
  }
  const firstPending = claimed[0]!;
  const lastPending = claimed[claimed.length - 1]!;
  await enqueueRun({
    conversationId,
    userId: firstPending.userId,
    triggerSource: conversation.kind === "automation" ? "heartbeat" : "web",
    modelJson: lastPending.modelJson ?? firstPending.modelJson ?? conversation.lastUsedModelJson,
    permissionMode: conversation.permissionMode,
  });
}

export { resolveVisionSupport, resolvePdfSupport, unwrapMcpPayload };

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
    await cancelPendingQuestionsForConversation(
      input.conversationId,
      "superseded_by_new_message",
    );
    const [pendingRow] = await db
      .insert(pendingMessages)
      .values({
        conversationId: input.conversationId,
        runId: active.id,
        userId: input.userId,
        content: input.content,
        attachmentsJson: input.attachments ?? [],
        modelJson: input.model ?? null,
        steer: input.steer ?? false,
        interrupt: input.interrupt ?? false,
      })
      .returning({ id: pendingMessages.id });
    return { runId: active.id, messageId: pendingRow!.id, queued: true };
  }

  const userParts = await buildUserMessageParts(
    input.userId,
    input.content,
    input.attachments ?? [],
  );
  const userMessage = await appendMessage({
    conversationId: input.conversationId,
    role: "user",
    partsJson: userParts,
    userId: input.userId,
  });

  const runId = await enqueueRun({
    conversationId: input.conversationId,
    userId: input.userId,
    triggerSource: input.triggerSource ?? "web",
    modelJson: input.model ?? conversation.lastUsedModelJson,
    permissionMode: input.permissionMode ?? conversation.permissionMode,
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
  return enqueueRun({
    conversationId: input.conversationId,
    userId: input.userId,
    triggerSource: input.triggerSource,
    sourceRef: input.sourceRef ?? null,
    modelJson: input.model ?? null,
    permissionMode: input.permissionMode ?? "plan",
  });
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
  const modelJson: ModelRef | null = input.model
    ? { ...input.model, reasoning: "provider-default" }
    : null;
  const runId = await enqueueRun({
    conversationId: input.conversationId,
    userId: input.userId,
    triggerSource: input.triggerSource ?? "im",
    modelJson,
    permissionMode: input.permissionMode ?? conversation.permissionMode,
  });
  return { runId };
}

export async function interruptActiveRunsForShutdown(
  timeoutMs = 2_500,
): Promise<void> {
  const handles = listActiveRunHandles();
  for (const [, handle] of handles) {
    handle.abort.abort(SHUTDOWN_ABORT_REASON);
  }
  if (inFlightRunPromises.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled([...inFlightRunPromises.values()]),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
      timer.unref?.();
    }),
  ]);
  if (timer) clearTimeout(timer);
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
    .returning({ id: agentRuns.id, userId: agentRuns.userId })
    .catch((err) => { console.warn("[runtime] failed to release owned run leases", err); return []; });
  await Promise.allSettled(
    updated.map((row) => releaseSystemFreeRunSlotByRunId(row.userId, row.id)),
  );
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
  return enqueueRun({
    conversationId: input.conversationId,
    userId: input.userId,
    triggerSource: input.triggerSource,
    sourceRef: "restart_resume",
    modelJson: input.model ?? conversation?.lastUsedModelJson ?? null,
    permissionMode:
      input.permissionMode ?? conversation?.permissionMode ?? "build",
  });
}

export async function startApprovalResumeRun(input: {
  conversationId: string;
  userId: string;
  model?: ModelRef | null;
  permissionMode?: PermissionMode;
}): Promise<string> {
  const conversation = await findConversationById(input.conversationId);
  return enqueueRun({
    conversationId: input.conversationId,
    userId: input.userId,
    triggerSource: "approval_resume",
    modelJson: input.model ?? conversation?.lastUsedModelJson ?? null,
    permissionMode:
      input.permissionMode ?? conversation?.permissionMode ?? "build",
  });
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
  await cancelPendingQuestionsForConversation(run.conversationId, "run_cancelled");
  const localHandle = getActiveRunHandle(runId);
  localHandle?.abort.abort(new Error("cancelled"));
  let remoteOwnerAlive = false;
  if (!localHandle && run.leaseOwner && run.leaseOwner !== REPLICA_ID) {
    await publishJson(REDIS_CHANNELS.CTRL_CANCEL_RUN, { runId });
    remoteOwnerAlive = await isReplicaAlive(run.leaseOwner);
  }
  await cancelBackgroundTasksForParentRun(runId, "parent_run_cancelled");
  if (
    !hasActiveRunHandle(runId) &&
    !remoteOwnerAlive &&
    ["queued", "running", "waiting_approval"].includes(run.status)
  ) {
    await db
      .update(agentRuns)
      .set({ status: "cancelled", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(agentRuns.id, runId));
    eventBus.appendDone(runId, "cancelled");
  }
  return true;
}

export { reapStaleRuns };
