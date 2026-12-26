import { and, desc, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";
import { ToolLoopAgent, stepCountIs, type ModelMessage } from "ai";
import {
  OVO_TARGET_DEVICE_PARAM,
  findProviderPresetForCredential,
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
  cancelPendingApprovalsForConversation,
} from "./approvals.js";
import { eventBus, type RunEventInput } from "./event-bus.js";
import {
  SUBAGENT_TOOL_NAMES,
  createFrozenTools,
  extractCobrowserScreenshot,
  type ToolContext,
} from "./tools.js";
import { extractReadImage } from "./read-format.js";
import {
  MAX_BACKGROUND_TASKS_PER_CONVERSATION,
  clearRunWakeups,
  countActiveBackgroundTasks,
  drainRunWakeups,
  enqueueRunWakeup,
  formatBackgroundTaskNotice,
  getBackgroundTaskForUser,
  killBackgroundTask,
  listBackgroundTasksForConversation,
  registerBackgroundTask,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";
import {
  SELF_CONFIG_TOOLS,
  callSelfConfigTool,
  isSelfConfigTool,
  searchSelfConfigTools,
} from "./self-tools.js";
import { listAvailableSkillsForUser, loadSkillForUser } from "../skills/registry.js";
import { createSandboxProvider, type SandboxInstance } from "./sandbox.js";
import {
  SandboxSyncSession,
  resolveSandboxMountPlans,
  type SandboxMountPlan,
} from "./sandbox-sync.js";
import { normalizeMessagesForProvider, resolveReasoningOption } from "./message-normalizer.js";
import { computeUsageCost, findCatalogEntry, resolveUsageRates } from "../models/catalog.js";
import { createLanguageModel } from "../models/registry.js";
import { workspaceStorage } from "../storage/index.js";
import { decryptAtRest, signApprovalPayload } from "../lib/crypto.js";
import {
  callDeviceTool,
  createAmbiguousDeviceError,
  getDeviceConnections,
  listDeviceTools,
  resolveConnectedDevice,
} from "../mcp/device-gateway.js";
import {
  buildTrailingDynamicContext,
  type DeviceStatusEventLike,
} from "./device-updates.js";
import {
  listAccessibleDeviceIds,
  listAccessibleWorkspacesForUser,
} from "../security/access.js";
import { cloudMcpHub } from "../mcp/cloud-hub.js";
import { getMemoryDocuments } from "../memory/service.js";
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
import {
  READ_CHANNEL_ATTACHMENT_TOOL,
  readChannelAttachment,
} from "../channels/attachments.js";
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
    const builtinDeviceTools = new Set([
      "read_file",
      "write_file",
      "edit_file",
      "list_dir",
      "glob",
      "grep",
      "exec",
      "exec_poll",
      "exec_kill",
    ]);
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
            if (builtinDeviceTools.has(tool.name)) continue;
            const group = tool.name.startsWith("cobrowser_")
              ? "cobrowser"
              : tool.name.startsWith("local_mcp_")
                ? "local_mcp"
                : tool.name.includes("__")
                  ? tool.name.split("__")[0] || tool.name
                  : tool.name.split("_")[0] || tool.name;
            groupCounts.set(group, (groupCounts.get(group) ?? 0) + 1);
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
    const availableSkills = await listAvailableSkillsForUser({
      userId: input.userId,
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
  let syncSession: SandboxSyncSession | null = null;
  let sandboxPromise: Promise<SandboxInstance> | null = null;
  const sandboxProvider = createSandboxProvider();
  const cleanupSandbox = async () => {
    if (syncSession) {
      try {
        await syncSession.pushAll();
      } catch (err) {
        console.warn("[sandbox-sync] final push failed", err);
      }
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
    eventBus.appendDone(runId, status);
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
      isGroupChannel,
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
        }
      },
      afterSandboxExec: async () => {
        if (syncSession) {
          const pushed = await syncSession.pushAll();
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
        const payload = `${runId}:${approvalInput.toolCallId}:${run.userId}:${expiresAt.toISOString()}`;
        const signature = signApprovalPayload(payload);
        const argsWithSecretMeta: Record<string, unknown> = approvalInput.requiresSecret
          ? {
              ...approvalInput.args,
              requiresSecret: true,
              secretFields: approvalInput.secretFields ?? ["apiKey"],
            }
          : approvalInput.args;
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
      loadSkill: async (skillId) => {
        const allowedDeviceIds = await listAccessibleDeviceIds(run.userId);
        const connections = getDeviceConnections();
        const hasCobrowser = [...allowedDeviceIds].some((deviceId) => {
          const conn = connections.get(deviceId);
          return Boolean(conn?.tools.some((tool) => tool.name.startsWith("cobrowser_")));
        });
        const loaded = await loadSkillForUser({
          userId: run.userId,
          skillId,
          hasCobrowser,
          isGroupChannel,
        });
        if (!loaded) {
          return {
            ok: false,
            error: {
              code: "skill_not_found",
              message: `Skill "${skillId}" is not available. Check <available_skills> for valid skill IDs.`,
            },
          };
        }
        return { ok: true, ...loaded };
      },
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
          if (isGroupChannel) {
            return {
              ok: false,
              error: {
                code: "forbidden",
                message: "Self-config tools are disabled in group chats.",
              },
            };
          }
          return callSelfConfigTool(run.userId, toolName, args, secretValues);
        }
        if (toolName === READ_CHANNEL_ATTACHMENT_TOOL.name) {
          const requestedConversationId =
            typeof args.conversation_id === "string" && args.conversation_id
              ? args.conversation_id
              : run.conversationId;
          if (requestedConversationId !== run.conversationId) {
            const targetConv = await findConversationById(requestedConversationId);
            if (!targetConv || targetConv.ownerUserId !== run.userId) {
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
            userId: run.userId,
          });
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
          (tool) =>
            tool.qualifiedName === toolName ||
            tool.name === toolName,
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
        const targetConversationId = message.conversationId ?? run.conversationId;
        const target = await findConversationById(targetConversationId);
        if (!target) {
          return { ok: false, message: "Target conversation not found or forbidden" };
        }
        let allowedTarget = target.ownerUserId === run.userId;
        if (!allowedTarget && target.kind === "channel_mirror") {
          if (target.id === run.conversationId) {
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
      runSubagent: async (subInput) => {
        const subagentMode: PermissionMode =
          subInput.mode === "read_only" || run.permissionMode === "read_only"
            ? "read_only"
            : run.permissionMode;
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
              chatCompletions: subCred.provider === "openai_compatible",
              reasoning: subReasoning,
            }),
            ...(subReasoningOption ? { reasoning: subReasoningOption } : {}),
          }),
        });

        if (subInput.background) {
          if (
            countActiveBackgroundTasks(run.conversationId) >=
            MAX_BACKGROUND_TASKS_PER_CONVERSATION
          ) {
            return {
              ok: false,
              role: roleLabel,
              error: {
                code: "task_limit_reached",
                message: `Maximum ${MAX_BACKGROUND_TASKS_PER_CONVERSATION} concurrent background subagents reached for this conversation. Wait for one to finish or kill it via manage_task.`,
              },
            };
          }
          const taskId = crypto.randomUUID();
          const label = subInput.task.trim().replace(/\s+/g, " ").slice(0, 140);
          const taskAbort = new AbortController();
          await db.insert(backgroundTasks).values({
            id: taskId,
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
            status: "running",
          });
          registerBackgroundTask({
            taskId,
            conversationId: run.conversationId,
            parentRunId: runId,
            userId: run.userId,
            abort: taskAbort,
          });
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
                abortSignal: taskAbort.signal,
              });
              summary = (out.text ?? "").trim().slice(0, 8000);
              if (!summary) summary = "(subagent returned no text summary)";
            } catch (error) {
              if (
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

        const combinedSignal =
          subInput.abortSignal && subInput.abortSignal !== abort.signal
            ? AbortSignal.any([abort.signal, subInput.abortSignal])
            : abort.signal;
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
          return {
            ok: true,
            task: {
              taskId: row.id,
              kind: row.kind,
              role: row.role,
              label: row.label,
              model: row.modelId,
              provider: row.provider,
              status: row.status,
              steps: row.steps,
              toolCallCount: row.toolCallCount,
              summary: row.resultSummary,
              errorCode: row.errorCode,
              errorMessage: row.errorMessage,
              startedAt: row.startedAt,
              finishedAt: row.finishedAt,
            },
          };
        }
        if (action === "kill" && taskId) {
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
        const dbNotices = await db
          .select()
          .from(backgroundTasks)
          .where(
            and(
              eq(backgroundTasks.conversationId, run.conversationId),
              eq(backgroundTasks.wakePending, true),
              inArray(backgroundTasks.status, ["completed", "failed", "interrupted"]),
            ),
          )
          .catch(() => []);
        const fresh: BackgroundTaskNotice[] = [];
        for (const notice of memNotices) {
          if (seenWakeupIds.has(notice.taskId)) continue;
          seenWakeupIds.add(notice.taskId);
          fresh.push(notice);
        }
        const claimedIds: string[] = [];
        for (const row of dbNotices) {
          claimedIds.push(row.id);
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
        if (claimedIds.length > 0) {
          await db
            .update(backgroundTasks)
            .set({ wakePending: false, updatedAt: new Date() })
            .where(inArray(backgroundTasks.id, claimedIds))
            .catch(() => undefined);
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
    triggerSource: latest.triggerSource,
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
