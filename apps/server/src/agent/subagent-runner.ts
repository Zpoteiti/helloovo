import { and, eq } from "drizzle-orm";
import { ToolLoopAgent, stepCountIs, type ModelMessage } from "ai";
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
  conversations,
  modelEndpoints,
  providerCredentials,
  usageLedger,
} from "../db/schema.js";
import {
  appendMessagesAtomic,
  cloneConversationMessages,
  listMessages,
  repairDanglingToolCalls,
} from "../db/conversation-repo.js";
import {
  BACKGROUND_SUBAGENT_TIMEOUT_MS,
  clearSubagentSteers,
  countSubagentSteers,
  drainSubagentSteers,
  enqueueRunWakeup,
  enqueueSubagentSteer,
  getBackgroundTaskForUser,
  hasActiveBackgroundTask,
  killBackgroundTask,
  listBackgroundTasksForConversation,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  reserveSubagentResumeSlot,
  unregisterBackgroundTask,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "./background-tasks.js";
import { hasActiveRunHandle } from "./active-runs.js";
import { partsToModelMessages } from "./message-mapping.js";
import { normalizeMessagesForProvider, resolveReasoningOption } from "./message-normalizer.js";
import { computeUsageCost, findCatalogEntry, resolveUsageRates } from "../models/catalog.js";
import { createLanguageModel } from "../models/registry.js";
import {
  fetchPricingOverride,
  resolveSubagentModel,
  validateReasoningForModel,
} from "./run-resources.js";
import { clampSubagentMode, type SavedApproval } from "../security/permission-engine.js";
import {
  canAccessModelCredential,
  listAccessibleWorkspacesForUser,
} from "../security/access.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import { extractReadImage, extractReadPdf } from "./read-format.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import { SandboxSyncSession, resolveSandboxMountPlans } from "./sandbox-sync.js";
import type { WorkspaceStorage } from "../storage/index.js";
import {
  SUBAGENT_TOOL_NAMES,
  createFrozenTools,
  extractCobrowserScreenshot,
  type ToolContext,
} from "./tools.js";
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

function serializePersistedToolOutput(output: unknown): Record<string, unknown> {
  const shot = extractCobrowserScreenshot(output);
  if (shot) {
    return {
      type: "json",
      value: { ok: true, result: { ...shot.metadata, dataOmitted: true } },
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
  if (
    output &&
    typeof output === "object" &&
    "type" in (output as object) &&
    typeof (output as { type?: unknown }).type === "string" &&
    ["text", "json", "error-text", "error-json", "content", "execution-denied"].includes(
      (output as { type: string }).type,
    )
  ) {
    return output as Record<string, unknown>;
  }
  return { type: "json", value: output ?? null };
}

function buildSubagentInstructions(input: {
  roleLabel: string;
  permissionMode: PermissionMode;
  isGroupChannel: boolean;
}): string {
  return [
    `You are a focused subagent (${input.roleLabel}) delegated by OvO.`,
    `Permission mode: ${input.permissionMode}.`,
    "Complete the assigned task directly using your available tools and return a concise, factual summary (paths touched, commands run, findings, and any actions blocked by approval policy that the parent agent must run).",
    "You cannot ask the user for approval directly or spawn nested subagents. If a tool returns approval_denied explaining that a subagent cannot prompt for approval, stop attempting that risky action and clearly list it for the parent agent.",
    input.isGroupChannel
      ? "This task originated from a group chat. Personal memory is forbidden."
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export interface SubagentSessionContext {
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

export type CreateRunSubagentHandlerInput = SubagentSessionContext;
export type CreateManageTasksHandlerInput = SubagentSessionContext;

interface ResolvedSubagentModelInfo {
  credential: typeof providerCredentials.$inferSelect;
  modelId: string;
  reasoning?: Exclude<ReasoningTier, "provider-default">;
}

async function resolveSavedOrOverrideSubagentModel(input: {
  ctx: SubagentSessionContext;
  savedCredentialId?: string | null;
  savedModelId?: string | null;
  savedReasoning?: string | null;
  requestedModel?: string | null;
  requestedReasoning?: string | null;
}): Promise<ResolvedSubagentModelInfo> {
  if (input.requestedModel?.trim()) {
    return resolveSubagentModel({
      userId: input.ctx.userId,
      requestedModel: input.requestedModel,
      requestedReasoning: input.requestedReasoning,
      userDefault: input.ctx.userDefaultSubagentModel ?? null,
      fallbackModelRef: input.ctx.fallbackModelRef ?? null,
      parent: input.ctx.parent ?? null,
    });
  }

  if (input.savedCredentialId && input.savedModelId) {
    const [cred] = await db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.id, input.savedCredentialId))
      .limit(1);
    if (
      cred &&
      cred.capability === "chat" &&
      (await canAccessModelCredential(input.ctx.userId, cred))
    ) {
      return {
        credential: cred,
        modelId: input.savedModelId,
        reasoning: validateReasoningForModel(
          input.savedModelId,
          input.requestedReasoning ?? input.savedReasoning ?? undefined,
        ),
      };
    }
  }

  return resolveSubagentModel({
    userId: input.ctx.userId,
    requestedReasoning: input.requestedReasoning ?? input.savedReasoning ?? undefined,
    userDefault: input.ctx.userDefaultSubagentModel ?? null,
    fallbackModelRef: input.ctx.fallbackModelRef ?? null,
    parent: input.ctx.parent ?? null,
  });
}

async function createHiddenSubagentConversation(input: {
  ownerUserId: string;
  parentConversationId: string;
  title: string;
  permissionMode: PermissionMode;
}): Promise<string> {
  const [created] = await db
    .insert(conversations)
    .values({
      ownerUserId: input.ownerUserId,
      kind: "subagent",
      parentConversationId: input.parentConversationId,
      title: input.title.slice(0, 200) || "Subagent",
      permissionMode: input.permissionMode,
      allowOthersPersonalResources: false,
    })
    .returning({ id: conversations.id });
  return created!.id;
}

export function appendDrainedSteers(
  stepMessages: ModelMessage[],
  freshSteers: string[],
): ModelMessage[] {
  if (freshSteers.length === 0) return stepMessages;
  return [
    ...stepMessages,
    ...freshSteers.map((text) => ({ role: "user" as const, content: text })),
  ];
}

async function markSubagentSetupFailed(
  taskId: string,
  roleLabel: string,
  error: unknown,
) {
  unregisterBackgroundTask(taskId);
  clearSubagentSteers(taskId);
  const code =
    error &&
    typeof error === "object" &&
    "code" in error &&
    typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : "subagent_setup_error";
  const message = error instanceof Error ? error.message : String(error);
  await db
    .update(backgroundTasks)
    .set({
      status: "failed",
      errorCode: code,
      errorMessage: message,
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
    ok: false as const,
    taskId,
    role: roleLabel,
    error: { code, message },
  };
}

async function executeSubagentTurn(input: {
  ctx: SubagentSessionContext;
  taskId: string;
  subagentConversationId: string;
  roleLabel: string;
  subagentMode: PermissionMode;
  resolved: ResolvedSubagentModelInfo;
  instructions: string;
  history: ModelMessage[];
  maxSteps: number;
  isBackground: boolean;
  initialSteps: number;
  initialToolCalls: number;
  turnTag: string;
  mode: "created" | "resumed" | "forked";
  sourceTaskId?: string;
  abortSignal?: AbortSignal;
}) {
  const { ctx, taskId, subagentConversationId, roleLabel, subagentMode, resolved } = input;
  const subCred = resolved.credential;
  const subModelId = resolved.modelId;
  const subReasoning = resolved.reasoning;
  const subReasoningOption = resolveReasoningOption(subReasoning);
  let subSupportsVision = false;
  let subSupportsPdf = false;
  let subLanguageModel: ReturnType<typeof createLanguageModel>;
  let subOverride: Awaited<ReturnType<typeof fetchPricingOverride>>;
  let subCatalog: ReturnType<typeof findCatalogEntry>;
  let subTools: Record<string, ReturnType<typeof createFrozenTools>[string]> = {};
  let ownedSandbox: SandboxInstance | null = null;
  let ownedSyncSession: SandboxSyncSession | null = null;
  let ownedSandboxPromise: Promise<SandboxInstance> | null = null;
  let cleanupOwnedSandbox = async () => {};

  try {
    subCatalog = findCatalogEntry(subModelId);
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
    subSupportsVision = resolveVisionSupport({
      isCustom: Boolean(subPreset?.isCustom),
      catalogSupportsVision: subCatalog?.supportsVision,
      endpointSupportsVision: subExplicitEndpoint?.supportsVision,
    });
    subSupportsPdf = resolvePdfSupport({
      provider: subCred.provider,
      isCustom: Boolean(subPreset?.isCustom),
      supportsVision: subSupportsVision,
      catalogSupportsPdf: subCatalog?.supportsPdf,
    });
    subOverride = await fetchPricingOverride(subModelId, ctx.userId);
    subLanguageModel = createLanguageModel(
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
    cleanupOwnedSandbox = async () => {
      if (ownedSyncSession) {
        try {
          const finalPush = await ownedSyncSession.pushAll();
          if (finalPush.skillsChanged) {
            const defaultPlan = ownedSyncSession.plans.find((p) => p.isDefault);
            if (defaultPlan) {
              await invalidateSkillsIndex(
                ctx.userId,
                ctx.storage,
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

    // Background subagents outlive their parent chat run, so they MUST manage
    // their own lazy sandbox lifecycle instead of reusing a parent closure that
    // may already be killed or cleaned up mid-exec.
    const reuseParentSandbox = !input.isBackground && Boolean(ctx.getSandbox);
    const getSandbox: () => Promise<SandboxInstance> =
      reuseParentSandbox
        ? ctx.getSandbox!
        : async () => {
        if (ownedSandbox) return ownedSandbox;
        if (!ownedSandboxPromise) {
          const accessibleWorkspaces = await listAccessibleWorkspacesForUser(
            ctx.userId,
          );
          const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
          ownedSandboxPromise = ctx.sandboxProvider
            .create({
              workspaceId: ctx.workspacePrefix,
              env: { OVO_WORKSPACE: "/workspace" },
            })
            .then(async (instance) => {
              ownedSandbox = instance;
              const session = new SandboxSyncSession(
                instance,
                ctx.storage,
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
    };

    const onCloudFileWrite: ToolContext["onCloudFileWrite"] =
      reuseParentSandbox && ctx.onCloudFileWrite
        ? ctx.onCloudFileWrite
        : async (relPath, data) => {
            if (ownedSyncSession) {
              await ownedSyncSession.mirrorWrite(ctx.workspacePrefix, relPath, data);
              if (shouldInvalidateSkillsForPath(relPath)) {
                await invalidateSkillsIndex(
                  ctx.userId,
                  ctx.storage,
                  ctx.workspacePrefix,
                );
              }
            }
          };

    const afterSandboxExec: ToolContext["afterSandboxExec"] =
      reuseParentSandbox && ctx.afterSandboxExec
        ? ctx.afterSandboxExec
        : async () => {
            if (ownedSyncSession) {
              const pushed = await ownedSyncSession.pushAll();
              if (pushed.skillsChanged) {
                await invalidateSkillsIndex(
                  ctx.userId,
                  ctx.storage,
                  ctx.workspacePrefix,
                );
              }
            }
          };

    const ownerTag = ctx.runId ?? ctx.voiceCallId ?? ctx.conversationId;
    const subCtx: ToolContext = {
      runId: ownerTag,
      conversationId: ctx.conversationId,
      userId: ctx.userId,
      permissionMode: subagentMode,
      unattended: ctx.unattended,
      triggerSource: ctx.triggerSource,
      workspaceId: ctx.workspaceId,
      workspacePrefix: ctx.workspacePrefix,
      storage: ctx.storage,
      sandboxProvider: ctx.sandboxProvider,
      getSandbox,
      onCloudFileWrite,
      afterSandboxExec,
      callDeviceBuiltin: ctx.callDeviceBuiltin,
      savedApprovals: ctx.savedApprovals,
      isVisionModel: subSupportsVision,
      supportsPdf: subSupportsPdf,
      isGroupChannel: ctx.isGroupChannel,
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
    subTools = {};
    for (const name of SUBAGENT_TOOL_NAMES) {
      if (name === "memory_search" && ctx.isGroupChannel) continue;
      const entry = allSubCandidates[name];
      if (entry) subTools[name] = entry;
    }
  } catch (error) {
    await cleanupOwnedSandbox();
    return markSubagentSetupFailed(taskId, roleLabel, error);
  }

  const ownerTag = ctx.runId ?? ctx.voiceCallId ?? ctx.conversationId;
  let totalSteps = input.initialSteps;
  let totalToolCalls = input.initialToolCalls;
  let persistChain: Promise<void> = Promise.resolve();
  const queuePersist = (fn: () => Promise<void>) => {
    persistChain = persistChain.then(fn).catch((err) => {
      console.warn("[subagent-session] persist failed", err);
    });
    return persistChain;
  };

  const subagent = new ToolLoopAgent({
    id: `ovo-sub-${ownerTag}-${input.turnTag}`,
    model: subLanguageModel,
    instructions: input.instructions,
    tools: subTools,
    stopWhen: stepCountIs(input.maxSteps),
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
      totalSteps += 1;
      totalToolCalls += step.toolCalls?.length ?? 0;

      // Persist completed step assistant + paired tool messages atomically
      // so kill/timeout/crash preserves prior steps without orphan tool-calls.
      const assistantParts: unknown[] = [];
      if (step.text?.trim()) {
        assistantParts.push({ type: "text", text: step.text });
      }
      const stepToolCalls = step.toolCalls ?? [];
      const stepToolResults = step.toolResults ?? [];
      for (const tc of stepToolCalls) {
        const meta = (tc as { providerMetadata?: Record<string, unknown> }).providerMetadata;
        assistantParts.push({
          type: "tool-call",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          input: tc.input ?? {},
          ...(meta ? { providerOptions: meta } : {}),
        });
      }
      const resultIds = new Set<string>();
      const toolParts: unknown[] = [];
      for (const tr of stepToolResults) {
        resultIds.add(tr.toolCallId);
        toolParts.push({
          type: "tool-result",
          toolCallId: tr.toolCallId,
          toolName: tr.toolName,
          output: serializePersistedToolOutput(tr.output),
        });
      }
      for (const tc of stepToolCalls) {
        if (resultIds.has(tc.toolCallId)) continue;
        toolParts.push({
          type: "tool-result",
          toolCallId: tc.toolCallId,
          toolName: tc.toolName,
          output: {
            type: "error-text",
            value: "Tool execution did not produce a result.",
          },
        });
      }
      const itemsToPersist: Array<{
        role: "assistant" | "tool";
        partsJson: unknown[];
        userId: string;
      }> = [];
      if (assistantParts.length > 0) {
        itemsToPersist.push({
          role: "assistant",
          partsJson: assistantParts,
          userId: ctx.userId,
        });
      }
      if (toolParts.length > 0) {
        itemsToPersist.push({
          role: "tool",
          partsJson: toolParts,
          userId: ctx.userId,
        });
      }
      if (itemsToPersist.length > 0) {
        await queuePersist(async () => {
          await appendMessagesAtomic(subagentConversationId, itemsToPersist);
        });
      }

      await db
        .insert(usageLedger)
        .values({
          userId: ctx.userId,
          orgId: subCred.orgId ?? null,
          conversationId: ctx.conversationId,
          runId: ctx.runId,
          credentialId: subCred.id,
          stepIndex: step.stepNumber,
          provider: step.model.provider,
          modelId: step.model.modelId,
          capability: "chat",
          source:
            ctx.triggerSource === "web" || ctx.triggerSource === "im"
              ? "chat"
              : ctx.triggerSource,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
          reasoningTokens,
          costUsd,
        })
        .catch(() => undefined);
    },
    prepareStep: async ({ messages: stepMessages }) => {
      const freshSteers = drainSubagentSteers(taskId);
      if (freshSteers.length > 0) {
        await queuePersist(async () => {
          await appendMessagesAtomic(
            subagentConversationId,
            freshSteers.map((text) => ({
              role: "user" as const,
              partsJson: [{ type: "text", text }],
              userId: ctx.userId,
            })),
          );
        });
      }
      // AI SDK carries returned step messages into subsequent steps, so append
      // only the steers drained in THIS prepareStep call to prevent duplication.
      const combinedMessages = appendDrainedSteers(stepMessages, freshSteers);
      return {
        messages: normalizeMessagesForProvider(combinedMessages, {
          targetProvider: subCred.provider,
          sourceProvider: undefined,
          supportsVision: subSupportsVision,
          supportsPdf: subSupportsPdf,
          chatCompletions: subCred.provider === "openai_compatible",
          reasoning: subReasoning,
        }),
        ...(subReasoningOption ? { reasoning: subReasoningOption } : {}),
      };
    },
  });

  const parentSignal = ctx.parentAbortSignal;
  const taskAbort = new AbortController();
  const onParentAbort = () => {
    if (
      parentSignal?.reason instanceof Error &&
      parentSignal.reason.message === "cancelled"
    ) {
      taskAbort.abort(new Error("parent_run_cancelled"));
    }
  };
  if (parentSignal && input.isBackground) {
    if (parentSignal.aborted) {
      onParentAbort();
    } else {
      parentSignal.addEventListener("abort", onParentAbort, { once: true });
    }
  }
  registerBackgroundTask({
    taskId,
    conversationId: ctx.conversationId,
    parentRunId: ctx.runId,
    userId: ctx.userId,
    abort: taskAbort,
  });

  if (input.isBackground && taskAbort.signal.aborted) {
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
        and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")),
      )
      .catch(() => undefined);
    return {
      ok: false,
      taskId,
      role: roleLabel,
      error: {
        code: "parent_run_cancelled",
        message: "Parent run was cancelled before background subagent started.",
      },
    };
  }

  const runTurn = async (signal: AbortSignal, timeoutSignal: AbortSignal) => {
    let finalStatus: BackgroundTaskStatus = "completed";
    let summary = "";
    let errorCode: string | null = null;
    let errorMessage: string | null = null;
    try {
      const out = await subagent.generate({
        messages: input.history,
        abortSignal: signal,
      });
      summary = (out.text ?? "").trim().slice(0, 8000);
      if (!summary) summary = "(subagent returned no text summary)";
    } catch (error) {
      if (timeoutSignal.aborted && !taskAbort.signal.aborted) {
        finalStatus = "failed";
        errorCode = "timeout";
        errorMessage = `Subagent timed out after ${Math.round(BACKGROUND_SUBAGENT_TIMEOUT_MS / 60_000)} minutes.`;
      } else if (
        taskAbort.signal.aborted ||
        signal.aborted ||
        (error as { name?: string })?.name === "AbortError"
      ) {
        finalStatus = "cancelled";
        errorCode = "cancelled";
        errorMessage = "Subagent run was cancelled.";
      } else {
        finalStatus = "failed";
        errorCode =
          error &&
          typeof error === "object" &&
          "code" in error &&
          typeof (error as { code?: unknown }).code === "string"
            ? (error as { code: string }).code
            : "subagent_error";
        errorMessage = error instanceof Error ? error.message : String(error);
      }
    } finally {
      await persistChain;
      parentSignal?.removeEventListener("abort", onParentAbort);
      unregisterBackgroundTask(taskId);
      clearSubagentSteers(taskId);
      await cleanupOwnedSandbox();
    }
    return { finalStatus, summary, errorCode, errorMessage };
  };

  if (input.isBackground) {
    const timeoutSignal = AbortSignal.timeout(BACKGROUND_SUBAGENT_TIMEOUT_MS);
    const taskSignal = AbortSignal.any([taskAbort.signal, timeoutSignal]);
    const convId = ctx.conversationId;
    void (async () => {
      const outcome = await runTurn(taskSignal, timeoutSignal);
      if (outcome.finalStatus === "cancelled") {
        await db
          .update(backgroundTasks)
          .set({
            status: "cancelled",
            errorCode: outcome.errorCode,
            errorMessage: outcome.errorMessage,
            steps: totalSteps,
            toolCallCount: totalToolCalls,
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
          status: outcome.finalStatus,
          resultSummary: outcome.summary || null,
          errorCode: outcome.errorCode,
          errorMessage: outcome.errorMessage,
          steps: totalSteps,
          toolCallCount: totalToolCalls,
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
        status: outcome.finalStatus,
        steps: totalSteps,
        toolCallCount: totalToolCalls,
        summary: outcome.summary,
        errorCode: outcome.errorCode,
        errorMessage: outcome.errorMessage,
      };
      if (ctx.runId && hasActiveRunHandle(ctx.runId)) {
        enqueueRunWakeup(ctx.runId, notice);
      } else if (hasActiveVoiceCall(convId)) {
        // Leave wakePending=true so the active voice call claims and announces it once.
      } else if (ctx.onBackgroundWakeup) {
        await ctx.onBackgroundWakeup(convId).catch((err) => {
          console.warn("[tasks] wakeup run failed", err);
        });
      }
    })();

    return {
      ok: true,
      taskId,
      mode: input.mode,
      ...(input.sourceTaskId ? { source_task_id: input.sourceTaskId } : {}),
      role: roleLabel,
      model: subModelId,
      provider: subCred.provider,
      ...(subReasoning ? { reasoning: subReasoning } : {}),
      status: "running" as const,
      note:
        input.mode === "resumed"
          ? "Subagent resumed in background. Use manage_task(action='send') to steer while running; you will be automatically notified when it finishes."
          : input.mode === "forked"
            ? "Forked subagent launched in background. Original branch is untouched; you will be automatically notified when it finishes."
            : "Subagent launched in background. Continue with other work; you will be automatically notified when it completes. Use manage_task(action='send'|'fork') to steer, resume, switch models, or branch later.",
    };
  }

  const timeoutSignal = AbortSignal.timeout(BACKGROUND_SUBAGENT_TIMEOUT_MS);
  const signalParts: AbortSignal[] = [taskAbort.signal, timeoutSignal];
  if (parentSignal) signalParts.push(parentSignal);
  if (input.abortSignal && input.abortSignal !== parentSignal) {
    signalParts.push(input.abortSignal);
  }
  const combinedSignal = AbortSignal.any(signalParts);
  const outcome = await runTurn(combinedSignal, timeoutSignal);
  await db
    .update(backgroundTasks)
    .set({
      status: outcome.finalStatus,
      resultSummary: outcome.summary || null,
      errorCode: outcome.errorCode,
      errorMessage: outcome.errorMessage,
      steps: totalSteps,
      toolCallCount: totalToolCalls,
      wakePending: false,
      finishedAt: new Date(),
      updatedAt: new Date(),
    })
    .where(
      and(eq(backgroundTasks.id, taskId), eq(backgroundTasks.status, "running")),
    )
    .catch(() => undefined);

  if (outcome.finalStatus === "completed") {
    return {
      ok: true,
      taskId,
      mode: input.mode,
      ...(input.sourceTaskId ? { source_task_id: input.sourceTaskId } : {}),
      role: roleLabel,
      model: subModelId,
      provider: subCred.provider,
      ...(subReasoning ? { reasoning: subReasoning } : {}),
      summary: outcome.summary || "(subagent returned no text summary)",
      steps: totalSteps,
      toolCallCount: totalToolCalls,
    };
  }
  if (outcome.finalStatus === "cancelled") {
    return {
      ok: false,
      taskId,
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
  return {
    ok: false,
    taskId,
    role: roleLabel,
    model: subModelId,
    provider: subCred.provider,
    error: {
      code: outcome.errorCode ?? "subagent_error",
      message: outcome.errorMessage ?? "Subagent failed",
    },
  };
}

/**
 * Shared subagent execution & background-task scheduling handler used by BOTH
 * `executeRun` (chat turns) and Realtime Voice tool calls.
 */
export function createRunSubagentHandler(
  ctx: CreateRunSubagentHandlerInput,
): NonNullable<ToolContext["runSubagent"]> {
  return async (subInput) => {
    const subagentMode: PermissionMode = clampSubagentMode(
      ctx.permissionMode,
      subInput.mode,
    );
    const roleLabel = subInput.role ?? "Subagent";
    const maxSteps = Math.min(25, Math.max(1, subInput.maxSteps ?? 15));
    const isBackground = ctx.forceBackground === true ? true : Boolean(subInput.background);

    let resolved: ResolvedSubagentModelInfo;
    try {
      resolved = await resolveSubagentModel({
        userId: ctx.userId,
        requestedModel: subInput.model,
        requestedReasoning: subInput.reasoning,
        userDefault: ctx.userDefaultSubagentModel ?? null,
        fallbackModelRef: ctx.fallbackModelRef ?? null,
        parent: ctx.parent ?? null,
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

    const taskId = crypto.randomUUID();
    const label = subInput.task.trim().replace(/\s+/g, " ").slice(0, 140);
    const instructions = buildSubagentInstructions({
      roleLabel,
      permissionMode: subagentMode,
      isGroupChannel: ctx.isGroupChannel,
    });
    const subagentConversationId = await createHiddenSubagentConversation({
      ownerUserId: ctx.userId,
      parentConversationId: ctx.conversationId,
      title: roleLabel || label,
      permissionMode: subagentMode,
    });

    let reserved: Awaited<ReturnType<typeof reserveBackgroundTaskSlot>>;
    try {
      reserved = await reserveBackgroundTaskSlot({
        taskId,
        conversationId: ctx.conversationId,
        parentRunId: ctx.runId,
        userId: ctx.userId,
        kind: "subagent",
        role: roleLabel,
        label,
        modelId: resolved.modelId,
        provider: resolved.credential.provider,
        subagentConversationId,
        credentialId: resolved.credential.id,
        reasoning: resolved.reasoning ?? null,
        systemInstructions: instructions,
        permissionMode: subagentMode,
        triggerSource: ctx.triggerSource,
      });
    } catch (error) {
      await db
        .delete(conversations)
        .where(eq(conversations.id, subagentConversationId))
        .catch(() => undefined);
      throw error;
    }
    if (!reserved.ok) {
      await db
        .delete(conversations)
        .where(eq(conversations.id, subagentConversationId))
        .catch(() => undefined);
      return {
        ok: false,
        role: roleLabel,
        error: {
          code: reserved.code,
          message: reserved.message,
        },
      };
    }

    try {
      await appendMessagesAtomic(subagentConversationId, [
        {
          role: "user",
          partsJson: [{ type: "text", text: subInput.task }],
          userId: ctx.userId,
        },
      ]);
    } catch (error) {
      return markSubagentSetupFailed(taskId, roleLabel, error);
    }

    return executeSubagentTurn({
      ctx,
      taskId,
      subagentConversationId,
      roleLabel,
      subagentMode,
      resolved,
      instructions,
      history: [{ role: "user", content: subInput.task }],
      maxSteps,
      isBackground,
      initialSteps: 0,
      initialToolCalls: 0,
      turnTag: subInput.toolCallId,
      mode: "created",
      abortSignal: subInput.abortSignal,
    });
  };
}

export function createManageTasksHandler(
  ctx: CreateManageTasksHandlerInput,
): NonNullable<ToolContext["manageTasks"]> {
  return async ({ action, taskId, message, model, reasoning, background }) => {
    if (action === "list") {
      const rows = await listBackgroundTasksForConversation(
        ctx.conversationId,
        ctx.userId,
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
          reasoning: row.reasoning ?? null,
          status: row.status,
          hasSession: Boolean(row.subagentConversationId),
          queuedSteers: countSubagentSteers(row.id),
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
      const row = await getBackgroundTaskForUser(taskId, ctx.userId);
      if (!row || row.conversationId !== ctx.conversationId) {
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
        ctx.callDeviceBuiltin
      ) {
        try {
          const pollRaw = await ctx.callDeviceBuiltin(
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
          modelId: row.modelId,
          provider: row.provider,
          reasoning: row.reasoning ?? null,
          targetDevice: row.targetDevice,
          status: row.status,
          hasSession: Boolean(row.subagentConversationId),
          queuedSteers: countSubagentSteers(row.id),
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
      const row = await getBackgroundTaskForUser(taskId, ctx.userId);
      if (
        row?.kind === "exec" &&
        row.status === "running" &&
        row.targetDevice &&
        !isReservedCloudTarget(row.targetDevice) &&
        row.remoteJobId &&
        ctx.callDeviceBuiltin
      ) {
        await ctx
          .callDeviceBuiltin(row.targetDevice, "exec_kill", { jobId: row.remoteJobId })
          .catch(() => undefined);
      }
      return killBackgroundTask(taskId, ctx.userId, ctx.conversationId);
    }

    if (action === "send" && taskId) {
      const trimmedMessage = message?.trim() ?? "";
      if (!trimmedMessage) {
        return {
          ok: false,
          error: { code: "validation_error", message: "message is required for action 'send'" },
        };
      }
      const row = await getBackgroundTaskForUser(taskId, ctx.userId);
      if (!row || row.conversationId !== ctx.conversationId) {
        return {
          ok: false,
          error: { code: "not_found", message: `Task not found: ${taskId}` },
        };
      }
      if (row.kind !== "subagent") {
        return {
          ok: false,
          error: {
            code: "invalid_kind",
            message: `Task ${taskId} is a '${row.kind}' task and cannot receive follow-up messages.`,
          },
        };
      }
      if (row.status === "running") {
        if (!hasActiveBackgroundTask(taskId)) {
          return {
            ok: false,
            error: {
              code: "task_not_running",
              message: `Subagent ${taskId} is not active in memory (may be finishing or awaiting reaper). Retry shortly or fork a new branch.`,
            },
          };
        }
        const queuedSteers = enqueueSubagentSteer(taskId, trimmedMessage);
        const note = model?.trim()
          ? "Steer message queued for the next step of the running subagent. Model switching applies once the current turn finishes; send again after completion to switch models."
          : "Steer message queued for the next step of the running subagent.";
        return {
          ok: true,
          mode: "steered",
          task_id: taskId,
          queuedSteers,
          note,
        };
      }

      if (!row.subagentConversationId) {
        return {
          ok: false,
          error: {
            code: "no_session",
            message: `Subagent ${taskId} has no saved session history to resume.`,
          },
        };
      }

      // Double-clamp so a downgraded conversation never re-escalates a resumed subagent.
      const effectiveMode = clampSubagentMode(ctx.permissionMode, row.permissionMode);
      let resolved: ResolvedSubagentModelInfo;
      try {
        resolved = await resolveSavedOrOverrideSubagentModel({
          ctx,
          savedCredentialId: row.credentialId,
          savedModelId: row.modelId,
          savedReasoning: row.reasoning,
          requestedModel: model,
          requestedReasoning: reasoning,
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
          error: {
            code,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }

      const slot = await reserveSubagentResumeSlot({
        taskId,
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        parentRunId: ctx.runId,
        permissionMode: effectiveMode,
        triggerSource: ctx.triggerSource,
        modelId: resolved.modelId,
        provider: resolved.credential.provider,
        credentialId: resolved.credential.id,
        reasoning: resolved.reasoning ?? null,
      });
      if (!slot.ok) {
        return {
          ok: false,
          error: { code: slot.code, message: slot.message },
        };
      }

      let history: ModelMessage[];
      try {
        const rawHistory = await listMessages(row.subagentConversationId);
        const repaired = repairDanglingToolCalls(rawHistory);
        const toPersist: Array<{
          role: "tool" | "user";
          partsJson: unknown[];
          userId: string;
        }> = [];
        if (repaired.tailSyntheticToolResults.length > 0) {
          toPersist.push({
            role: "tool",
            partsJson: repaired.tailSyntheticToolResults.map((call) => ({
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: {
                type: "text",
                value:
                  "Tool execution was interrupted before a result was recorded. Verify state before retrying.",
              },
            })),
            userId: ctx.userId,
          });
        }
        toPersist.push({
          role: "user",
          partsJson: [{ type: "text", text: trimmedMessage }],
          userId: ctx.userId,
        });
        await appendMessagesAtomic(row.subagentConversationId, toPersist);
        history = [
          ...partsToModelMessages(repaired.messages as typeof rawHistory),
          { role: "user", content: trimmedMessage },
        ];
      } catch (error) {
        return markSubagentSetupFailed(taskId, row.role ?? "Subagent", error);
      }
      const instructions =
        row.systemInstructions ??
        buildSubagentInstructions({
          roleLabel: row.role ?? "Subagent",
          permissionMode: effectiveMode,
          isGroupChannel: ctx.isGroupChannel,
        });
      const isBackground = ctx.forceBackground === true ? true : background !== false;

      return executeSubagentTurn({
        ctx,
        taskId,
        subagentConversationId: row.subagentConversationId,
        roleLabel: row.role ?? "Subagent",
        subagentMode: effectiveMode,
        resolved,
        instructions,
        history,
        maxSteps: 15,
        isBackground,
        initialSteps: row.steps,
        initialToolCalls: row.toolCallCount,
        turnTag: `resume-${crypto.randomUUID().slice(0, 8)}`,
        mode: "resumed",
      });
    }

    if (action === "fork" && taskId) {
      const source = await getBackgroundTaskForUser(taskId, ctx.userId);
      if (!source || source.conversationId !== ctx.conversationId) {
        return {
          ok: false,
          error: { code: "not_found", message: `Task not found: ${taskId}` },
        };
      }
      if (source.kind !== "subagent" || !source.subagentConversationId) {
        return {
          ok: false,
          error: {
            code: "no_session",
            message: `Task ${taskId} has no saved subagent history to fork.`,
          },
        };
      }

      const effectiveMode = clampSubagentMode(
        ctx.permissionMode,
        source.permissionMode,
      );
      let resolved: ResolvedSubagentModelInfo;
      try {
        resolved = await resolveSavedOrOverrideSubagentModel({
          ctx,
          savedCredentialId: source.credentialId,
          savedModelId: source.modelId,
          savedReasoning: source.reasoning,
          requestedModel: model,
          requestedReasoning: reasoning,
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
          error: {
            code,
            message: error instanceof Error ? error.message : String(error),
          },
        };
      }

      const roleLabel = source.role ?? "Subagent";
      const instructions =
        source.systemInstructions ??
        buildSubagentInstructions({
          roleLabel,
          permissionMode: effectiveMode,
          isGroupChannel: ctx.isGroupChannel,
        });
      const newTaskId = crypto.randomUUID();
      const trimmedMessage = message?.trim() || "";

      const newConvId = await db.transaction(async (tx) => {
        const [conv] = await tx
          .insert(conversations)
          .values({
            ownerUserId: ctx.userId,
            kind: "subagent",
            parentConversationId: ctx.conversationId,
            title: `${roleLabel} (fork)`.slice(0, 200),
            permissionMode: effectiveMode,
            allowOthersPersonalResources: false,
          })
          .returning({ id: conversations.id });
        await cloneConversationMessages(source.subagentConversationId!, conv!.id, tx);
        return conv!.id;
      });

      if (!trimmedMessage) {
        const now = new Date();
        await db.insert(backgroundTasks).values({
          id: newTaskId,
          conversationId: ctx.conversationId,
          parentRunId: ctx.runId,
          userId: ctx.userId,
          kind: "subagent",
          role: roleLabel,
          label: `${source.label} (fork)`.slice(0, 140),
          modelId: resolved.modelId,
          provider: resolved.credential.provider,
          subagentConversationId: newConvId,
          credentialId: resolved.credential.id,
          reasoning: resolved.reasoning ?? null,
          systemInstructions: instructions,
          permissionMode: effectiveMode,
          triggerSource: ctx.triggerSource,
          status: "completed",
          resultSummary: source.resultSummary,
          steps: source.steps,
          toolCallCount: source.toolCallCount,
          wakePending: false,
          finishedAt: now,
        });
        return {
          ok: true,
          mode: "forked",
          task_id: newTaskId,
          source_task_id: taskId,
          model: resolved.modelId,
          provider: resolved.credential.provider,
          ...(resolved.reasoning ? { reasoning: resolved.reasoning } : {}),
          status: "completed",
          note: "Cloned subagent session at 0 tokens (original untouched). Call manage_task(action='send') with this task_id to continue this branch.",
        };
      }

      let reserved: Awaited<ReturnType<typeof reserveBackgroundTaskSlot>>;
      try {
        reserved = await reserveBackgroundTaskSlot({
          taskId: newTaskId,
          conversationId: ctx.conversationId,
          parentRunId: ctx.runId,
          userId: ctx.userId,
          kind: "subagent",
          role: roleLabel,
          label: trimmedMessage.replace(/\s+/g, " ").slice(0, 140),
          modelId: resolved.modelId,
          provider: resolved.credential.provider,
          subagentConversationId: newConvId,
          credentialId: resolved.credential.id,
          reasoning: resolved.reasoning ?? null,
          systemInstructions: instructions,
          permissionMode: effectiveMode,
          triggerSource: ctx.triggerSource,
        });
      } catch (error) {
        await db
          .delete(conversations)
          .where(eq(conversations.id, newConvId))
          .catch(() => undefined);
        throw error;
      }
      if (!reserved.ok) {
        await db
          .delete(conversations)
          .where(eq(conversations.id, newConvId))
          .catch(() => undefined);
        return {
          ok: false,
          error: { code: reserved.code, message: reserved.message },
        };
      }

      let history: ModelMessage[];
      try {
        const rawHistory = await listMessages(newConvId);
        const repaired = repairDanglingToolCalls(rawHistory);
        const toPersist: Array<{
          role: "tool" | "user";
          partsJson: unknown[];
          userId: string;
        }> = [];
        if (repaired.tailSyntheticToolResults.length > 0) {
          toPersist.push({
            role: "tool",
            partsJson: repaired.tailSyntheticToolResults.map((call) => ({
              type: "tool-result",
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: {
                type: "text",
                value:
                  "Tool execution was interrupted before a result was recorded. Verify state before retrying.",
              },
            })),
            userId: ctx.userId,
          });
        }
        toPersist.push({
          role: "user",
          partsJson: [{ type: "text", text: trimmedMessage }],
          userId: ctx.userId,
        });
        await appendMessagesAtomic(newConvId, toPersist);
        history = [
          ...partsToModelMessages(repaired.messages as typeof rawHistory),
          { role: "user", content: trimmedMessage },
        ];
      } catch (error) {
        return markSubagentSetupFailed(newTaskId, roleLabel, error);
      }
      const isBackground = ctx.forceBackground === true ? true : background !== false;

      return executeSubagentTurn({
        ctx,
        taskId: newTaskId,
        subagentConversationId: newConvId,
        roleLabel,
        subagentMode: effectiveMode,
        resolved,
        instructions,
        history,
        maxSteps: 15,
        isBackground,
        initialSteps: source.steps,
        initialToolCalls: source.toolCallCount,
        turnTag: `fork-${crypto.randomUUID().slice(0, 8)}`,
        mode: "forked",
        sourceTaskId: taskId,
      });
    }

    return {
      ok: false,
      error: { code: "validation_error", message: "Invalid manage_task request" },
    };
  };
}
