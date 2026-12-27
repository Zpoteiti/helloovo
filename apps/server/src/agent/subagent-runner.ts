import { and, eq } from "drizzle-orm";
import { ToolLoopAgent, stepCountIs } from "ai";
import {
  findProviderPresetForCredential,
  isReservedCloudTarget,
  type ModelRef,
  type PermissionMode,
  type ProviderKind,
  type ReasoningTier,
  type RunStreamEvent,
  type TriggerSource,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  backgroundTasks,
  modelEndpoints,
  providerCredentials,
  usageLedger,
} from "../db/schema.js";
import {
  BACKGROUND_SUBAGENT_TIMEOUT_MS,
  getBackgroundTaskForUser,
  killBackgroundTask,
  listBackgroundTasksForConversation,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";
import { hasActiveRunHandle } from "./active-runs.js";
import { enqueueRunWakeup } from "./background-tasks.js";
import { normalizeMessagesForProvider, resolveReasoningOption } from "./message-normalizer.js";
import { computeUsageCost, findCatalogEntry, resolveUsageRates } from "../models/catalog.js";
import { createLanguageModel } from "../models/registry.js";
import { fetchPricingOverride, resolveSubagentModel } from "./run-resources.js";
import { clampSubagentMode, type SavedApproval } from "../security/permission-engine.js";
import { listAccessibleWorkspacesForUser } from "../security/access.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import { SandboxSyncSession, resolveSandboxMountPlans } from "./sandbox-sync.js";
import type { WorkspaceStorage } from "../storage/index.js";
import { SUBAGENT_TOOL_NAMES, createFrozenTools, type ToolContext } from "./tools.js";
import { hasActiveVoiceCall } from "../voice/registry.js";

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

export interface CreateManageTasksHandlerInput {
  conversationId: string;
  userId: string;
  callDeviceBuiltin?: ToolContext["callDeviceBuiltin"];
}

export function createManageTasksHandler(
  input: CreateManageTasksHandlerInput,
): NonNullable<ToolContext["manageTasks"]> {
  return async ({ action, taskId }) => {
    if (action === "list") {
      const rows = await listBackgroundTasksForConversation(
        input.conversationId,
        input.userId,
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
      const row = await getBackgroundTaskForUser(taskId, input.userId);
      if (!row || row.conversationId !== input.conversationId) {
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
        row.remoteJobId &&
        input.callDeviceBuiltin
      ) {
        try {
          const pollRaw = await input.callDeviceBuiltin(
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
      const row = await getBackgroundTaskForUser(taskId, input.userId);
      if (
        row?.kind === "exec" &&
        row.status === "running" &&
        row.targetDevice &&
        !isReservedCloudTarget(row.targetDevice) &&
        row.remoteJobId &&
        input.callDeviceBuiltin
      ) {
        await input
          .callDeviceBuiltin(row.targetDevice, "exec_kill", { jobId: row.remoteJobId })
          .catch(() => undefined);
      }
      return killBackgroundTask(taskId, input.userId, input.conversationId);
    }
    return {
      ok: false,
      error: { code: "validation_error", message: "Invalid manage_task request" },
    };
  };
}

export interface CreateRunSubagentHandlerInput {
  conversationId: string;
  userId: string;
  runId: string | null;
  voiceCallId?: string | null;
  permissionMode: PermissionMode;
  unattended: boolean;
  triggerSource: TriggerSource;
  workspaceId: string;
  workspacePrefix: string;
  storage: WorkspaceStorage;
  sandboxProvider: SandboxProvider;
  savedApprovals?: Array<SavedApproval | string>;
  isGroupChannel: boolean;
  userDefaultSubagentModel?: ModelRef | null;
  fallbackModelRef?: ModelRef | null;
  parent?: {
    credential: typeof providerCredentials.$inferSelect;
    modelId: string;
    reasoning?: Exclude<ReasoningTier, "provider-default">;
  } | null;
  parentAbortSignal?: AbortSignal;
  getSandbox?: () => Promise<SandboxInstance>;
  onCloudFileWrite?: ToolContext["onCloudFileWrite"];
  afterSandboxExec?: ToolContext["afterSandboxExec"];
  callDeviceBuiltin?: ToolContext["callDeviceBuiltin"];
  /** Force background execution regardless of tool arg (used by voice callers). */
  forceBackground?: boolean;
  /** Called when a background subagent finishes with no active run or voice call. */
  onBackgroundWakeup?: (conversationId: string) => Promise<void>;
}

/**
 * Shared subagent execution & background-task scheduling handler used by BOTH
 * `executeRun` (chat turns) and Realtime Voice tool calls.
 */
export function createRunSubagentHandler(
  input: CreateRunSubagentHandlerInput,
): NonNullable<ToolContext["runSubagent"]> {
  return async (subInput) => {
    const subagentMode: PermissionMode = clampSubagentMode(
      input.permissionMode,
      subInput.mode,
    );
    const roleLabel = subInput.role ?? "Subagent";
    const maxSteps = Math.min(25, Math.max(1, subInput.maxSteps ?? 15));
    const isBackground = input.forceBackground === true ? true : Boolean(subInput.background);

    let subResolved: Awaited<ReturnType<typeof resolveSubagentModel>>;
    try {
      subResolved = await resolveSubagentModel({
        userId: input.userId,
        requestedModel: subInput.model,
        requestedReasoning: subInput.reasoning,
        userDefault: input.userDefaultSubagentModel ?? null,
        fallbackModelRef: input.fallbackModelRef ?? null,
        parent: input.parent ?? null,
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
    const subOverride = await fetchPricingOverride(subModelId, input.userId);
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

    // When caller does not own a sandbox lifecycle (e.g. voice-dispatched subagents),
    // manage a lazy per-subagent sandbox and tear it down when the subagent completes.
    let ownedSandbox: SandboxInstance | null = null;
    let ownedSyncSession: SandboxSyncSession | null = null;
    let ownedSandboxPromise: Promise<SandboxInstance> | null = null;
    const cleanupOwnedSandbox = async () => {
      if (ownedSyncSession) {
        try {
          const finalPush = await ownedSyncSession.pushAll();
          if (finalPush.skillsChanged) {
            const defaultPlan = ownedSyncSession.plans.find((p) => p.isDefault);
            if (defaultPlan) {
              await invalidateSkillsIndex(
                input.userId,
                input.storage,
                defaultPlan.storagePrefix,
              );
            }
          }
        } catch (err) {
          console.warn("[subagent-sandbox] final push failed", err);
        }
        ownedSyncSession = null;
      }
      if (!ownedSandbox) return;
      try {
        await ownedSandbox.kill();
      } catch {
        // best effort
      }
      try {
        await ownedSandbox.close();
      } catch {
        // best effort
      }
      ownedSandbox = null;
    };

    const getSandbox: () => Promise<SandboxInstance> =
      input.getSandbox ??
      (async () => {
        if (ownedSandbox) return ownedSandbox;
        if (!ownedSandboxPromise) {
          const accessibleWorkspaces = await listAccessibleWorkspacesForUser(
            input.userId,
          );
          const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
          ownedSandboxPromise = input.sandboxProvider
            .create({
              workspaceId: input.workspacePrefix,
              env: { OVO_WORKSPACE: "/workspace" },
            })
            .then(async (instance) => {
              ownedSandbox = instance;
              const session = new SandboxSyncSession(
                instance,
                input.storage,
                sandboxPlans,
              );
              ownedSyncSession = session;
              await session.pullAll().catch((err) => {
                console.warn("[subagent-sandbox] initial pull failed", err);
              });
              return instance;
            })
            .catch((error) => {
              ownedSandboxPromise = null;
              throw error;
            });
        }
        return ownedSandboxPromise;
      });

    const onCloudFileWrite: ToolContext["onCloudFileWrite"] =
      input.onCloudFileWrite ??
      (async (relPath, data) => {
        if (ownedSyncSession) {
          await ownedSyncSession.mirrorWrite(input.workspacePrefix, relPath, data);
          if (shouldInvalidateSkillsForPath(relPath)) {
            await invalidateSkillsIndex(
              input.userId,
              input.storage,
              input.workspacePrefix,
            );
          }
        }
      });

    const afterSandboxExec: ToolContext["afterSandboxExec"] =
      input.afterSandboxExec ??
      (async () => {
        if (ownedSyncSession) {
          const pushed = await ownedSyncSession.pushAll();
          if (pushed.skillsChanged) {
            await invalidateSkillsIndex(
              input.userId,
              input.storage,
              input.workspacePrefix,
            );
          }
        }
      });

    const ownerTag = input.runId ?? input.voiceCallId ?? input.conversationId;
    const subCtx: ToolContext = {
      runId: ownerTag,
      conversationId: input.conversationId,
      userId: input.userId,
      permissionMode: subagentMode,
      unattended: input.unattended,
      triggerSource: input.triggerSource,
      workspaceId: input.workspaceId,
      workspacePrefix: input.workspacePrefix,
      storage: input.storage,
      sandboxProvider: input.sandboxProvider,
      getSandbox,
      onCloudFileWrite,
      afterSandboxExec,
      callDeviceBuiltin: input.callDeviceBuiltin,
      savedApprovals: input.savedApprovals,
      isVisionModel: subSupportsVision,
      supportsPdf: subSupportsPdf,
      isGroupChannel: input.isGroupChannel,
      // Keep subagent internal tool events isolated from parent flat trace.
      emit: (payload) =>
        ({
          ...payload,
          seq: 0,
          runId: ownerTag,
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
      if (name === "memory_search" && input.isGroupChannel) continue;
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
      input.isGroupChannel
        ? "This task originated from a group chat. Personal memory is forbidden."
        : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const subagent = new ToolLoopAgent({
      id: `ovo-sub-${ownerTag}-${subInput.toolCallId}`,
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
            userId: input.userId,
            orgId: subCred.orgId ?? null,
            conversationId: input.conversationId,
            runId: input.runId,
            credentialId: subCred.id,
            stepIndex: step.stepNumber,
            provider: step.model.provider,
            modelId: step.model.modelId,
            capability: "chat",
            source:
              input.triggerSource === "web" || input.triggerSource === "im"
                ? "chat"
                : input.triggerSource,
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

    const parentSignal = input.parentAbortSignal;

    if (isBackground) {
      const taskId = crypto.randomUUID();
      const label = subInput.task.trim().replace(/\s+/g, " ").slice(0, 140);
      const reserved = await reserveBackgroundTaskSlot({
        taskId,
        conversationId: input.conversationId,
        parentRunId: input.runId,
        userId: input.userId,
        kind: "subagent",
        role: roleLabel,
        label,
        modelId: subModelId,
        provider: subCred.provider,
        permissionMode: subagentMode,
        triggerSource: input.triggerSource,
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
          parentSignal?.reason instanceof Error &&
          parentSignal.reason.message === "cancelled"
        ) {
          taskAbort.abort(new Error("parent_run_cancelled"));
        }
      };
      if (parentSignal) {
        if (parentSignal.aborted) {
          onParentAbort();
        } else {
          parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
      }
      const timeoutSignal = AbortSignal.timeout(BACKGROUND_SUBAGENT_TIMEOUT_MS);
      const taskSignal = AbortSignal.any([taskAbort.signal, timeoutSignal]);
      registerBackgroundTask({
        taskId,
        conversationId: input.conversationId,
        parentRunId: input.runId,
        userId: input.userId,
        abort: taskAbort,
      });
      if (taskAbort.signal.aborted) {
        parentSignal?.removeEventListener("abort", onParentAbort);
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
      const convId = input.conversationId;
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
          parentSignal?.removeEventListener("abort", onParentAbort);
          unregisterBackgroundTask(taskId);
          await cleanupOwnedSandbox();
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
        if (input.runId && hasActiveRunHandle(input.runId)) {
          enqueueRunWakeup(input.runId, notice);
        } else if (hasActiveVoiceCall(convId)) {
          // Leave wakePending=true so the active voice call claims and announces it once.
        } else if (input.onBackgroundWakeup) {
          await input.onBackgroundWakeup(convId).catch((err) => {
            console.warn("[tasks] wakeup run failed", err);
          });
        }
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
    const signalParts: AbortSignal[] = [timeoutSignal];
    if (parentSignal) signalParts.push(parentSignal);
    if (subInput.abortSignal && subInput.abortSignal !== parentSignal) {
      signalParts.push(subInput.abortSignal);
    }
    const combinedSignal = AbortSignal.any(signalParts);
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
        timeoutSignal.aborted &&
        !parentSignal?.aborted &&
        !subInput.abortSignal?.aborted
      ) {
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
    } finally {
      await cleanupOwnedSandbox();
    }
  };
}
