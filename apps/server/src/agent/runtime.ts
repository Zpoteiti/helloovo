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
  SUBAGENT_TOOL_NAMES,
  createFrozenTools,
  extractCobrowserScreenshot,
  type ToolContext,
} from "./tools.js";
import { createSharedToolCallbacks } from "./tool-context.js";
import { extractReadImage, extractReadPdf } from "./read-format.js";
import {
  BACKGROUND_EXEC_TIMEOUT_MS,
  BACKGROUND_SUBAGENT_TIMEOUT_MS,
  MAX_BACKGROUND_WAKEUP_DEPTH,
  cancelBackgroundTasksForParentRun,
  clearRunWakeups,
  countWakeupDepth,
  drainRunWakeups,
  enqueueRunWakeup,
  formatBackgroundTaskNotice,
  getBackgroundTaskForUser,
  killBackgroundTask,
  listBackgroundTasksForConversation,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";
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
import { clampSubagentMode } from "../security/permission-engine.js";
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
  resolveSubagentModel,
  searchCloudToolsForUser,
  validateReasoningForModel,
} from "./run-resources.js";
import { reapStaleRuns } from "./reaper.js";

const REPLICA_ID = `replica_${crypto.randomUUID()}`;
const LEASE_DURATION_MS = 60_000;
const LEASE_HEARTBEAT_MS = 20_000;
const APPROVAL_TIMEOUT_MS = 10 * 60_000;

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
    const hasLiveViewer = eventBus.hasActiveListeners(runId);
    eventBus.appendDone(runId, status);
    const isDreamConversation =
      conversation.kind === "automation" && conversation.title === "Dream";
    const shouldPushCompletion =
      status === "completed" &&
      !isDreamConversation &&
      !(run.triggerSource === "web" && hasLiveViewer);
    if (shouldPushCompletion) {
      void sendPushToUser(run.userId, {
        title: conversation.title?.trim() || "OvO",
        body:
          run.triggerSource === "heartbeat"
            ? "Heartbeat update ready"
            : run.triggerSource === "cron"
              ? "Scheduled task finished"
              : "New reply from OvO",
        url: buildConversationDeepLink(run.conversationId),
        tag: `conv:${run.conversationId}`,
        kind: "message",
        conversationId: run.conversationId,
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
    const override = await fetchPricingOverride(modelId);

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
              workspaceId: workspacePrefix,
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
          const needle = query.trim().toLowerCase();
          const haystack =
            `${READ_CHANNEL_ATTACHMENT_TOOL.name} ${READ_CHANNEL_ATTACHMENT_TOOL.description}`.toLowerCase();
          if (!needle || haystack.includes(needle)) {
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
      runSubagent: async (subInput) => {
        const subagentMode: PermissionMode = clampSubagentMode(
          run.permissionMode,
          subInput.mode,
        );
        const roleLabel = subInput.role ?? "Subagent";
        const maxSteps = Math.min(25, Math.max(1, subInput.maxSteps ?? 15));
        let subResolved: Awaited<ReturnType<typeof resolveSubagentModel>>;
        try {
          subResolved = await resolveSubagentModel({
            userId: run.userId,
            requestedModel: subInput.model,
            requestedReasoning: subInput.reasoning,
            userDefault: preference?.subagentModelJson ?? null,
            parent: {
              credential,
              modelId,
              reasoning: effectiveReasoning,
            },
          });
        } catch (error) {
          const code =
            error &&
            typeof error === "object" &&
            "code" in error &&
            typeof (error as { code?: unknown }).code === "string"
              ? (error as { code: string }).code
              : "model_error";
          return {
            ok: false,
            role: roleLabel,
            error: {
              code,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }

        const subCred = subResolved.credential;
        const subModelId = subResolved.modelId;
        const subReasoning = subResolved.reasoning;
        const subReasoningOption = resolveReasoningOption(subReasoning);
        const subCatalog = findCatalogEntry(subModelId);
        const subPreset = findProviderPresetForCredential(
          subCred.provider,
          subCred.baseUrl,
        );
        const subEndpoints = await db
          .select({
            modelId: modelEndpoints.modelId,
            supportsVision: modelEndpoints.supportsVision,
          })
          .from(modelEndpoints)
          .where(eq(modelEndpoints.credentialId, subCred.id));
        const subExplicitEndpoint =
          subEndpoints.find((row) => row.modelId === subModelId) ??
          subEndpoints.find((row) => row.modelId === "*");
        const subSupportsVision = resolveVisionSupport({
          isCustom: Boolean(subPreset?.isCustom),
          catalogSupportsVision: subCatalog?.supportsVision,
          endpointSupportsVision: subExplicitEndpoint?.supportsVision,
        });
        const subSupportsPdf = resolvePdfSupport({
          provider: subCred.provider,
          isCustom: Boolean(subPreset?.isCustom),
          supportsVision: subSupportsVision,
          catalogSupportsPdf: subCatalog?.supportsPdf,
        });
        const subOverride = await fetchPricingOverride(subModelId);
        const subLanguageModel = createLanguageModel(
          {
            id: subCred.id,
            provider: subCred.provider,
            capability: subCred.capability,
            baseUrl: subCred.baseUrl,
            encryptedApiKey: subCred.encryptedApiKey,
          },
          subModelId,
          { capability: "chat" },
        );

        const subCtx: ToolContext = {
          runId,
          conversationId: run.conversationId,
          userId: run.userId,
          permissionMode: subagentMode,
          unattended: ctx.unattended,
          triggerSource: run.triggerSource,
          workspaceId: defaultWs.id,
          workspacePrefix,
          storage: workspaceStorage,
          sandboxProvider,
          getSandbox: ctx.getSandbox,
          onCloudFileWrite: ctx.onCloudFileWrite,
          afterSandboxExec: ctx.afterSandboxExec,
          callDeviceBuiltin: ctx.callDeviceBuiltin,
          savedApprovals: ctx.savedApprovals,
          isVisionModel: subSupportsVision,
          supportsPdf: subSupportsPdf,
          isGroupChannel,
          // Keep subagent internal tool events isolated from parent flat trace.
          emit: (payload) =>
            ({
              ...payload,
              seq: 0,
              runId,
            }) as RunStreamEvent,
          requestApproval: async () => ({
            approved: false,
            reason:
              "Subagent cannot prompt for human approval directly; return this action to the parent agent so it can request approval.",
          }),
        };

        const allSubCandidates = createFrozenTools(subCtx);
        const subTools: Record<string, (typeof allSubCandidates)[string]> = {};
        for (const name of SUBAGENT_TOOL_NAMES) {
          if (name === "memory_search" && isGroupChannel) continue;
          const entry = allSubCandidates[name];
          if (entry) subTools[name] = entry;
        }

        let subSteps = 0;
        let subToolCalls = 0;
        const subInstructions = [
          `You are a focused subagent (${roleLabel}) delegated by OvO.`,
          `Permission mode: ${subagentMode}.`,
          "Complete the assigned task directly using your available tools and return a concise, factual summary (paths touched, commands run, findings, and any actions blocked by approval policy that the parent agent must run).",
          "You cannot ask the user for approval directly or spawn nested subagents. If a tool returns approval_denied explaining that a subagent cannot prompt for approval, stop attempting that risky action and clearly list it for the parent agent.",
          isGroupChannel
            ? "This task originated from a group chat. Personal memory is forbidden."
            : "",
        ]
          .filter(Boolean)
          .join("\n\n");

        const subagent = new ToolLoopAgent({
          id: `ovo-sub-${runId}-${subInput.toolCallId}`,
          model: subLanguageModel,
          instructions: subInstructions,
          tools: subTools,
          stopWhen: stepCountIs(maxSteps),
          onStepFinish: async (step) => {
            const usage = step.usage;
            const inputTokens = usage.inputTokens ?? 0;
            const outputTokens = usage.outputTokens ?? 0;
            const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens ?? 0;
            const cacheWriteTokens = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
            const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? 0;
            let costUsd: number;
            if (subOverride) {
              const rates = resolveUsageRates({
                pricing: subCatalog,
                override: subOverride,
                inputTokens,
              });
              const uncached = Math.max(
                0,
                inputTokens - cacheReadTokens - cacheWriteTokens,
              );
              costUsd =
                (uncached * rates.inputCostPerMillion +
                  cacheReadTokens * rates.cacheReadCostPerMillion +
                  cacheWriteTokens * rates.cacheWriteCostPerMillion +
                  outputTokens * rates.outputCostPerMillion) /
                1_000_000;
            } else {
              costUsd = computeUsageCost({
                modelId: subModelId,
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
              });
            }
            subSteps += 1;
            subToolCalls += step.toolCalls?.length ?? 0;
            await db
              .insert(usageLedger)
              .values({
                userId: run.userId,
                orgId: subCred.orgId ?? null,
                conversationId: run.conversationId,
                runId,
                credentialId: subCred.id,
                stepIndex: step.stepNumber,
                provider: step.model.provider,
                modelId: step.model.modelId,
                capability: "chat",
                source:
                  run.triggerSource === "web" || run.triggerSource === "im"
                    ? "chat"
                    : run.triggerSource,
                inputTokens,
                outputTokens,
                cacheReadTokens,
                cacheWriteTokens,
                reasoningTokens,
                costUsd,
              })
              .catch(() => undefined);
          },
          prepareStep: async ({ messages: stepMessages }) => ({
            messages: normalizeMessagesForProvider(stepMessages, {
              targetProvider: subCred.provider,
              sourceProvider: undefined,
              supportsVision: subSupportsVision,
              supportsPdf: subSupportsPdf,
              chatCompletions: subCred.provider === "openai_compatible",
              reasoning: subReasoning,
            }),
            ...(subReasoningOption ? { reasoning: subReasoningOption } : {}),
          }),
        });

        if (subInput.background) {
          const taskId = crypto.randomUUID();
          const label = subInput.task.trim().replace(/\s+/g, " ").slice(0, 140);
          const reserved = await reserveBackgroundTaskSlot({
            taskId,
            conversationId: run.conversationId,
            parentRunId: runId,
            userId: run.userId,
            kind: "subagent",
            role: roleLabel,
            label,
            modelId: subModelId,
            provider: subCred.provider,
            permissionMode: subagentMode,
            triggerSource: run.triggerSource,
          });
          if (!reserved.ok) {
            return {
              ok: false,
              role: roleLabel,
              error: {
                code: reserved.code,
                message: reserved.message,
              },
            };
          }
          const taskAbort = new AbortController();
          const onParentAbort = () => {
            if (
              abort.signal.reason instanceof Error &&
              abort.signal.reason.message === "cancelled"
            ) {
              taskAbort.abort(new Error("parent_run_cancelled"));
            }
          };
          if (abort.signal.aborted) {
            onParentAbort();
          } else {
            abort.signal.addEventListener("abort", onParentAbort, { once: true });
          }
          const timeoutSignal = AbortSignal.timeout(BACKGROUND_SUBAGENT_TIMEOUT_MS);
          const taskSignal = AbortSignal.any([taskAbort.signal, timeoutSignal]);
          registerBackgroundTask({
            taskId,
            conversationId: run.conversationId,
            parentRunId: runId,
            userId: run.userId,
            abort: taskAbort,
          });
          if (taskAbort.signal.aborted) {
            abort.signal.removeEventListener("abort", onParentAbort);
            unregisterBackgroundTask(taskId);
            await db
              .update(backgroundTasks)
              .set({
                status: "cancelled",
                errorCode: "parent_run_cancelled",
                errorMessage: "Cancelled because parent run was cancelled",
                wakePending: false,
                finishedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(backgroundTasks.id, taskId),
                  eq(backgroundTasks.status, "running"),
                ),
              )
              .catch(() => undefined);
            return {
              ok: false,
              role: roleLabel,
              error: {
                code: "parent_run_cancelled",
                message: "Parent run was cancelled before background subagent started.",
              },
            };
          }
          const convId = run.conversationId;
          const ownerUserId = run.userId;
          void (async () => {
            let finalStatus: BackgroundTaskStatus = "completed";
            let summary = "";
            let errorCode: string | null = null;
            let errorMessage: string | null = null;
            try {
              const out = await subagent.generate({
                prompt: subInput.task,
                abortSignal: taskSignal,
              });
              summary = (out.text ?? "").trim().slice(0, 8000);
              if (!summary) summary = "(subagent returned no text summary)";
            } catch (error) {
              if (timeoutSignal.aborted && !taskAbort.signal.aborted) {
                finalStatus = "failed";
                errorCode = "timeout";
                errorMessage = `Background subagent timed out after ${Math.round(BACKGROUND_SUBAGENT_TIMEOUT_MS / 60_000)} minutes.`;
              } else if (
                taskAbort.signal.aborted ||
                (error as { name?: string })?.name === "AbortError"
              ) {
                finalStatus = "cancelled";
                errorCode = "cancelled";
                errorMessage = "Background subagent was cancelled.";
              } else {
                finalStatus = "failed";
                errorCode =
                  error &&
                  typeof error === "object" &&
                  "code" in error &&
                  typeof (error as { code?: unknown }).code === "string"
                    ? (error as { code: string }).code
                    : "subagent_error";
                errorMessage =
                  error instanceof Error ? error.message : String(error);
              }
            } finally {
              abort.signal.removeEventListener("abort", onParentAbort);
              unregisterBackgroundTask(taskId);
            }
            if (finalStatus === "cancelled") {
              await db
                .update(backgroundTasks)
                .set({
                  status: "cancelled",
                  errorCode,
                  errorMessage,
                  steps: subSteps,
                  toolCallCount: subToolCalls,
                  wakePending: false,
                  finishedAt: new Date(),
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(backgroundTasks.id, taskId),
                    eq(backgroundTasks.status, "running"),
                  ),
                )
                .catch(() => undefined);
              return;
            }
            const [settled] = await db
              .update(backgroundTasks)
              .set({
                status: finalStatus,
                resultSummary: summary || null,
                errorCode,
                errorMessage,
                steps: subSteps,
                toolCallCount: subToolCalls,
                wakePending: true,
                finishedAt: new Date(),
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(backgroundTasks.id, taskId),
                  eq(backgroundTasks.status, "running"),
                ),
              )
              .returning({ id: backgroundTasks.id });
            if (!settled) return;
            const notice: BackgroundTaskNotice = {
              taskId,
              kind: "subagent",
              role: roleLabel,
              modelId: subModelId,
              status: finalStatus,
              steps: subSteps,
              toolCallCount: subToolCalls,
              summary,
              errorCode,
              errorMessage,
            };
            if (hasActiveRunHandle(runId)) {
              enqueueRunWakeup(runId, notice);
            } else {
              await triggerBackgroundWakeupRun(convId).catch((err) => {
                console.warn("[tasks] wakeup run failed", err);
              });
            }
            void ownerUserId;
          })();
          return {
            ok: true,
            taskId,
            role: roleLabel,
            model: subModelId,
            provider: subCred.provider,
            ...(subReasoning ? { reasoning: subReasoning } : {}),
            status: "running" as const,
            note: "Subagent launched in background. Continue with other work; you will be automatically notified when it completes. Do not poll in a loop.",
          };
        }

        const timeoutSignal = AbortSignal.timeout(BACKGROUND_SUBAGENT_TIMEOUT_MS);
        const combinedSignal =
          subInput.abortSignal && subInput.abortSignal !== abort.signal
            ? AbortSignal.any([abort.signal, subInput.abortSignal, timeoutSignal])
            : AbortSignal.any([abort.signal, timeoutSignal]);
        try {
          const out = await subagent.generate({
            prompt: subInput.task,
            abortSignal: combinedSignal,
          });
          const summary = (out.text ?? "").trim().slice(0, 8000);
          return {
            ok: true,
            role: roleLabel,
            model: subModelId,
            provider: subCred.provider,
            ...(subReasoning ? { reasoning: subReasoning } : {}),
            summary: summary || "(subagent returned no text summary)",
            steps: subSteps,
            toolCallCount: subToolCalls,
          };
        } catch (error) {
          if (timeoutSignal.aborted && !abort.signal.aborted && !subInput.abortSignal?.aborted) {
            return {
              ok: false,
              role: roleLabel,
              model: subModelId,
              provider: subCred.provider,
              error: {
                code: "timeout",
                message: `Subagent timed out after ${Math.round(BACKGROUND_SUBAGENT_TIMEOUT_MS / 60_000)} minutes.`,
              },
            };
          }
          if (
            combinedSignal.aborted ||
            (error as { name?: string })?.name === "AbortError"
          ) {
            return {
              ok: false,
              role: roleLabel,
              model: subModelId,
              provider: subCred.provider,
              aborted: true,
              error: {
                code: "aborted",
                message: "Subagent run was cancelled.",
              },
            };
          }
          const code =
            error &&
            typeof error === "object" &&
            "code" in error &&
            typeof (error as { code?: unknown }).code === "string"
              ? (error as { code: string }).code
              : "subagent_error";
          return {
            ok: false,
            role: roleLabel,
            model: subModelId,
            provider: subCred.provider,
            error: {
              code,
              message: error instanceof Error ? error.message : String(error),
            },
          };
        }
      },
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
      manageTasks: async ({ action, taskId }) => {
        if (action === "list") {
          const rows = await listBackgroundTasksForConversation(
            run.conversationId,
            run.userId,
            20,
          );
          return {
            ok: true,
            tasks: rows.map((row) => ({
              taskId: row.id,
              kind: row.kind,
              role: row.role,
              label: row.label,
              model: row.modelId,
              status: row.status,
              steps: row.steps,
              toolCallCount: row.toolCallCount,
              summary: row.resultSummary?.slice(0, 400) ?? null,
              errorMessage: row.errorMessage ?? null,
              startedAt: row.startedAt,
              finishedAt: row.finishedAt,
            })),
          };
        }
          if (action === "status" && taskId) {
          const row = await getBackgroundTaskForUser(taskId, run.userId);
          if (!row || row.conversationId !== run.conversationId) {
            return {
              ok: false,
              error: { code: "not_found", message: `Task not found: ${taskId}` },
            };
          }
          let liveOutput: string | undefined;
          if (
            row.kind === "exec" &&
            row.status === "running" &&
            row.targetDevice &&
            !isReservedCloudTarget(row.targetDevice) &&
            row.remoteJobId
          ) {
            try {
              const pollRaw = await sharedCallbacks.callDeviceBuiltin!(
                row.targetDevice,
                "exec_poll",
                { jobId: row.remoteJobId },
              );
              const poll = unwrapMcpPayload(pollRaw) as { stdout?: string; stderr?: string };
              liveOutput = [poll.stdout, poll.stderr].filter(Boolean).join("\n").slice(-2000) || undefined;
            } catch {
              // ignore transient poll error
            }
          }
          return {
            ok: true,
            task: {
              taskId: row.id,
              kind: row.kind,
              role: row.role,
              label: row.label,
              model: row.modelId,
              provider: row.provider,
              targetDevice: row.targetDevice,
              status: row.status,
              steps: row.steps,
              toolCallCount: row.toolCallCount,
              summary: row.resultSummary ?? liveOutput ?? null,
              errorCode: row.errorCode,
              errorMessage: row.errorMessage,
              startedAt: row.startedAt,
              finishedAt: row.finishedAt,
            },
          };
        }
        if (action === "kill" && taskId) {
          const row = await getBackgroundTaskForUser(taskId, run.userId);
          if (
            row?.kind === "exec" &&
            row.status === "running" &&
            row.targetDevice &&
            !isReservedCloudTarget(row.targetDevice) &&
            row.remoteJobId
          ) {
            await sharedCallbacks
              .callDeviceBuiltin!(row.targetDevice, "exec_kill", { jobId: row.remoteJobId })
              .catch(() => undefined);
          }
          return killBackgroundTask(taskId, run.userId, run.conversationId);
        }
        return {
          ok: false,
          error: { code: "validation_error", message: "Invalid manage_task request" },
        };
      },
    };

    const tools = createFrozenTools(ctx);
    const reasoningOption = resolveReasoningOption(effectiveReasoning);
    let totalSteps = 0;
    const injectedWakeups: ModelMessage[] = [];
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
      },
      prepareStep: async ({ messages: stepMessages }) => {
        const memNotices = drainRunWakeups(runId);
        // Atomically claim pending wakeup notices so prepareStep and
        // triggerBackgroundWakeupRun can never deliver the same notice twice.
        const dbNotices = await db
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
        if (fresh.length > 0) {
          const text = fresh.map(formatBackgroundTaskNotice).join("\n\n");
          injectedWakeups.push({ role: "user", content: text });
          await appendMessage({
            conversationId: run.conversationId,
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
          }).catch(() => undefined);
        }
        const combinedMessages =
          injectedWakeups.length > 0
            ? [...stepMessages, ...injectedWakeups]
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
              const shot = extractCobrowserScreenshot(toolResult.output);
              const readImg = shot ? null : extractReadImage(toolResult.output);
              const readPdf = shot || readImg ? null : extractReadPdf(toolResult.output);
              const images = toolImagesByCallId.get(toolResult.toolCallId);
              const persistedOutput = shot
                ? {
                    type: "json",
                    value: {
                      ok: true,
                      result: { ...shot.metadata, dataOmitted: true },
                      ...(images && images.length > 0 ? { images } : {}),
                    },
                  }
                : readImg
                  ? {
                      type: "json",
                      value: {
                        ok: true,
                        type: "image",
                        path: readImg.path,
                        mime: readImg.mime,
                        sizeBytes: readImg.sizeBytes,
                        dataOmitted: true,
                      },
                    }
                  : readPdf
                    ? {
                        type: "json",
                        value: {
                          ok: true,
                          type: "pdf",
                          path: readPdf.path,
                          mime: readPdf.mime,
                          sizeBytes: readPdf.sizeBytes,
                          dataOmitted: true,
                        },
                      }
                    : toolResult.output &&
                        typeof toolResult.output === "object" &&
                        "type" in (toolResult.output as object)
                      ? toolResult.output
                      : { type: "json", value: toolResult.output ?? null };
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

    if (result.assistantText.trim() || result.assistantParts.length > 0) {
      const parts: unknown[] = [];
      if (result.assistantText.trim()) {
        parts.push({ type: "text", text: result.assistantText });
      }
      parts.push(...result.assistantParts);
      await appendMessage({
        conversationId: run.conversationId,
        role: "assistant",
        partsJson: parts,
        userId: run.userId,
      });
    }
    if (result.toolResultParts.length > 0) {
      await appendMessage({
        conversationId: run.conversationId,
        role: "tool",
        partsJson: result.toolResultParts,
        userId: run.userId,
      });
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

async function triggerBackgroundWakeupRun(conversationId: string): Promise<void> {
  const active = await findActiveRun(conversationId);
  if (active) return;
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

export function resolveVisionSupport(input: {
  isCustom: boolean;
  catalogSupportsVision?: boolean;
  endpointSupportsVision?: boolean;
}): boolean {
  if (input.isCustom && input.endpointSupportsVision !== undefined) {
    return input.endpointSupportsVision;
  }
  if (input.catalogSupportsVision !== undefined) {
    return input.catalogSupportsVision;
  }
  if (input.endpointSupportsVision !== undefined) {
    return input.endpointSupportsVision;
  }
  return input.isCustom ? false : true;
}

/**
 * Resolve native `application/pdf` capability separately from vision.
 * OpenAI-compatible `/chat/completions` and custom gateways always default to
 * `false` so incompatible proxies never enter an HTTP 400 loop on `type: "file"`.
 */
export function resolvePdfSupport(input: {
  provider: ProviderKind;
  isCustom: boolean;
  supportsVision: boolean;
  catalogSupportsPdf?: boolean;
}): boolean {
  if (input.provider === "openai_compatible" || input.isCustom) {
    return false;
  }
  if (input.catalogSupportsPdf !== undefined) {
    return input.catalogSupportsPdf;
  }
  return input.supportsVision;
}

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

export function unwrapMcpPayload(res: unknown): Record<string, unknown> {
  if (!res || typeof res !== "object") return {};
  const obj = res as Record<string, unknown>;
  if (Array.isArray(obj.content)) {
    for (const item of obj.content) {
      if (item && typeof item === "object" && (item as { type?: unknown }).type === "text") {
        const txt = (item as { text?: unknown }).text;
        if (typeof txt === "string") {
          try {
            const parsed = JSON.parse(txt);
            if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
          } catch {
            // ignore non-JSON text payloads
          }
        }
      }
    }
  }
  return obj;
}

export { reapStaleRuns };
