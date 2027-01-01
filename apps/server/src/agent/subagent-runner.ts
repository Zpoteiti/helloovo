import { and, eq } from "drizzle-orm";
import { ToolLoopAgent, stepCountIs, type ModelMessage } from "ai";
import {
  isReservedCloudTarget,
  type ModelRef,
  type PermissionMode,
  type ReasoningTier,
  type RunStreamEvent,
  type TriggerSource,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  backgroundTasks,
  conversations,
  providerCredentials,
} from "../db/schema.js";
import {
  appendMessagesAtomic,
  type AppendMessageInput,
  cloneConversationMessages,
  listMessages,
  repairDanglingToolCalls,
} from "../db/conversation-repo.js";
import {
  BACKGROUND_SUBAGENT_TIMEOUT_MS,
  countSubagentSteers,
  drainSubagentSteers,
  extractUtf8Tail,
  getActiveBackgroundTaskLogTailAsync,
  getBackgroundTaskForUser,
  hasActiveBackgroundTaskAsync,
  killBackgroundTask,
  listBackgroundTasksForConversation,
  registerBackgroundTask,
  reserveBackgroundTaskSlot,
  reserveSubagentResumeSlot,
  sendSteerToBackgroundTaskAsync,
  subagentTurnToken,
  trackTaskCompletion,
  unregisterBackgroundTask,
} from "./background-tasks.js";
import { settleTask, type TaskOutcome } from "./task-completion.js";
import { partsToModelMessages } from "./message-mapping.js";
import { normalizeMessagesForProvider, resolveReasoningOption } from "./message-normalizer.js";
import { createLanguageModel } from "../models/registry.js";
import { isSystemFreeCredentialId } from "../models/system-free.js";
import {
  resolveSubagentModel,
  validateReasoningForModel,
} from "./run-resources.js";
import { clampSubagentMode, type SavedApproval } from "../security/permission-engine.js";
import { canAccessModelCredential } from "../security/access.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import type { WorkspaceStorage } from "../storage/index.js";
import {
  SUBAGENT_TOOL_NAMES,
  createFrozenTools,
  type ToolContext,
} from "./tools.js";
import {
  createManagedSandbox,
  prepareCompletedStep,
  recordCompletedStepUsage,
  resolveChatModelCapabilities,
  resolvePdfSupport,
  resolveVisionSupport,
  unwrapMcpPayload,
  type ChatModelCapabilities,
  type ManagedSandbox,
} from "./execution-helpers.js";

export { resolveVisionSupport, resolvePdfSupport, unwrapMcpPayload };

function buildSubagentInstructions(input: {
  roleLabel: string;
  permissionMode: PermissionMode;
  isGroupChannel: boolean;
}): string {
  return [
    `You are a focused subagent (${input.roleLabel}) delegated by OvO.`,
    `Permission mode: ${input.permissionMode}.`,
    'For file tools and exec set ovo_target_device to "cloud" or the authorized device name or ID. For file_transfer specify both src_device and dst_device.',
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
  computer?: ToolContext["computer"];
  mountedWorkspaces?: ToolContext["mountedWorkspaces"];
  storage: WorkspaceStorage;
  sandboxProvider: SandboxProvider;
  savedApprovals?: Array<SavedApproval | string>;
  isGroupChannel: boolean;
  userDefaultSubagentModel?: ModelRef | null;
  fallbackModelRef?: ModelRef | null;
  parent?: ResolvedSubagentModelInfo | null;
  parentAbortSignal?: AbortSignal;
  getSandbox?: () => Promise<SandboxInstance>;
  onCloudFileWrite?: ToolContext["onCloudFileWrite"];
  afterSandboxExec?: ToolContext["afterSandboxExec"];
  bindDevice?: ToolContext["bindDevice"];
  callDeviceBuiltin?: ToolContext["callDeviceBuiltin"];
  /** Force background execution regardless of tool arg (used by voice callers). */
  forceBackground?: boolean;
  /** Called when a background subagent finishes with no active run or voice call. */
  onBackgroundWakeup?: (conversationId: string) => Promise<void>;
}

export function isSubagentWarmSandboxEligible(
  conversationId: string | null | undefined,
  triggerSource: TriggerSource,
): boolean {
  return Boolean(
    conversationId &&
      triggerSource !== "cron" &&
      (triggerSource as string) !== "dream",
  );
}

export type CreateRunSubagentHandlerInput = SubagentSessionContext;
export type CreateManageTasksHandlerInput = SubagentSessionContext;

interface ResolvedSubagentModelInfo {
  credential: typeof providerCredentials.$inferSelect;
  modelId: string;
  reasoning?: Exclude<ReasoningTier, "provider-default">;
}

function normalizeOptionalString(value?: string | null): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function formatSubagentTurnSummary(
  out: {
    text?: string | null;
    stoppedBy?: string | null;
    finishReason?: string | null;
    steps?: ReadonlyArray<unknown> | null;
  },
  maxSteps: number,
  taskId?: string,
): { summary: string; hitStepLimit: boolean } {
  const baseText = (out.text ?? "").trim();
  const stepCount = Array.isArray(out.steps) ? out.steps.length : 0;
  const hitStepLimit =
    out.stoppedBy === "stop-condition" ||
    (stepCount >= maxSteps && (!baseText || out.finishReason === "tool-calls"));
  const resumeArg = taskId ? `, task_id='${taskId}'` : "";
  const note = hitStepLimit
    ? `[Reached max_steps limit (${maxSteps}) before finishing. Resume this subagent with manage_task(action='send'${resumeArg}, message='Continue from where you left off').]`
    : "";
  if (!baseText) {
    return {
      summary: note || "(subagent returned no text summary)",
      hitStepLimit,
    };
  }
  if (!note) {
    return { summary: baseText.slice(0, 8000), hitStepLimit: false };
  }
  const budget = Math.max(0, 8000 - note.length - 2);
  return {
    summary: `${baseText.slice(0, budget)}\n\n${note}`,
    hitStepLimit: true,
  };
}

export type ManageTasksHandlerInput = Parameters<NonNullable<ToolContext["manageTasks"]>>[0];
type TaskRow = typeof backgroundTasks.$inferSelect;

function subagentError(error: unknown, fallbackCode: string) {
  return {
    code: error && typeof error === "object" && "code" in error && typeof error.code === "string"
      ? error.code
      : fallbackCode,
    message: error instanceof Error ? error.message : String(error),
  };
}

async function resolveTurnModel(
  ctx: SubagentSessionContext,
  request: Pick<ManageTasksHandlerInput, "model" | "reasoning">,
  source?: TaskRow,
): Promise<ResolvedSubagentModelInfo> {
  const requestedModel = normalizeOptionalString(request.model);
  // An explicit model switch never inherits a different model's reasoning tier.
  const requestedReasoning = normalizeOptionalString(request.reasoning)
    ?? (requestedModel ? undefined : normalizeOptionalString(source?.reasoning));
  if (!requestedModel && source?.credentialId && source.modelId) {
    const [credential] = await db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.id, source.credentialId))
      .limit(1);
    if (credential?.capability === "chat" && await canAccessModelCredential(ctx.userId, credential)) {
      return {
        credential,
        modelId: source.modelId,
        reasoning: validateReasoningForModel(source.modelId, requestedReasoning),
      };
    }
  }
  return resolveSubagentModel({
    userId: ctx.userId,
    requestedModel,
    requestedReasoning,
    userDefault: ctx.userDefaultSubagentModel ?? null,
    fallbackModelRef: ctx.fallbackModelRef ?? null,
    parent: ctx.parent ?? null,
  });
}

async function createHiddenSubagentConversation(
  ctx: SubagentSessionContext,
  title: string,
  permissionMode: PermissionMode,
  database: Pick<typeof db, "insert"> = db,
): Promise<string> {
  const [created] = await database
    .insert(conversations)
    .values({
      ownerUserId: ctx.userId,
      kind: "subagent",
      parentConversationId: ctx.conversationId,
      title: title.slice(0, 200) || "Subagent",
      permissionMode,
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

interface SubagentTurn extends SubagentSessionContext {
  taskId: string;
  subagentConversationId: string;
  turnStartedAt: Date;
  taskAbort: AbortController;
}

function runningTurn(ctx: SubagentTurn) {
  return and(
    eq(backgroundTasks.id, ctx.taskId),
    eq(backgroundTasks.startedAt, ctx.turnStartedAt),
    eq(backgroundTasks.status, "running"),
  );
}

/** Take the message lock first. A lost turn rolls back the whole batch before commit. */
async function appendTurnMessages(ctx: SubagentTurn, batch: AppendMessageInput[]) {
  ctx.taskAbort.signal.throwIfAborted();
  await db.transaction(async (tx) => {
    await appendMessagesAtomic(ctx.subagentConversationId, batch, tx);
    const [active] = await tx.select({ id: backgroundTasks.id }).from(backgroundTasks)
      .where(runningTurn(ctx)).for("share");
    if (!active) ctx.taskAbort.abort(new Error("superseded"));
    ctx.taskAbort.signal.throwIfAborted();
  });
}

async function markSubagentSetupFailed(
  ctx: SubagentTurn,
  roleLabel: string,
  error: unknown,
) {
  const { taskId, taskAbort } = ctx;
  unregisterBackgroundTask(taskId, taskAbort);
  if (taskAbort.signal.aborted) {
    return { ok: false as const, taskId, role: roleLabel, error: { code: "cancelled", message: "Subagent run was cancelled." } };
  }
  const failure = subagentError(error, "subagent_setup_error");
  await settleTask(ctx, taskId, {
    status: "failed",
    errorCode: failure.code,
    errorMessage: failure.message,
  }).catch((err) => console.warn(`[subagent] failed to mark task failed task=${taskId}`, err));
  return { ok: false as const, taskId, role: roleLabel, error: failure };
}

async function executeSubagentTurn(input: {
  ctx: SubagentTurn;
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
  const { ctx, roleLabel, subagentMode, resolved } = input;
  const { taskAbort, taskId } = ctx;
  const { credential: subCred, modelId: subModelId, reasoning: subReasoning } = resolved;
  const ownerTag = ctx.runId ?? ctx.voiceCallId ?? ctx.conversationId;
  const subReasoningOption = resolveReasoningOption(subReasoning);
  let caps: ChatModelCapabilities;
  let subLanguageModel: ReturnType<typeof createLanguageModel>;
  const subTools: ReturnType<typeof createFrozenTools> = {};
  let managedSandbox: ManagedSandbox | undefined;
  const cleanupOwnedSandbox = async () => {
    try {
      await managedSandbox?.cleanup();
    } catch (err) {
      console.warn(`[subagent] sandbox cleanup failed task=${taskId}`, err);
    }
  };

  try {
    caps = await resolveChatModelCapabilities({
      credential: subCred,
      modelId: subModelId,
      userId: ctx.userId,
    });
    const [active] = await db.select({ id: backgroundTasks.id }).from(backgroundTasks).where(runningTurn(ctx)).limit(1);
    if (!active) taskAbort.abort(new Error("superseded"));
    taskAbort.signal.throwIfAborted();
    subLanguageModel = createLanguageModel(subCred, subModelId, { capability: "chat" });

    const computer = ctx.computer && { ...ctx.computer, permissionMode: subagentMode };
    // A background turn outlives its parent's sandbox lease.
    if (input.isBackground || !ctx.getSandbox || (computer && ctx.permissionMode !== subagentMode)) {
      managedSandbox = createManagedSandbox({
        computer,
        userId: ctx.userId,
        workspaceId: ctx.workspaceId,
        workspacePrefix: ctx.workspacePrefix,
        conversationId: ctx.conversationId,
        warm: isSubagentWarmSandboxEligible(ctx.conversationId, ctx.triggerSource),
        storage: ctx.storage,
        sandboxProvider: ctx.sandboxProvider,
        logPrefix: "[subagent-sandbox]",
      });
    }
    const sandbox = managedSandbox ?? ctx;
    const subCtx: ToolContext = {
      isSubagent: true,
      runId: ownerTag,
      conversationId: ctx.conversationId,
      userId: ctx.userId,
      permissionMode: subagentMode,
      unattended: ctx.unattended,
      triggerSource: ctx.triggerSource,
      workspaceId: ctx.workspaceId,
      workspacePrefix: ctx.workspacePrefix,
      computer,
      mountedWorkspaces: ctx.mountedWorkspaces,
      storage: ctx.storage,
      sandboxProvider: ctx.sandboxProvider,
      getSandbox: sandbox.getSandbox!,
      onCloudFileWrite: sandbox.onCloudFileWrite,
      afterSandboxExec: sandbox.afterSandboxExec,
      bindDevice: ctx.bindDevice,
      callDeviceBuiltin: ctx.callDeviceBuiltin,
      savedApprovals: ctx.savedApprovals,
      isVisionModel: caps.supportsVision,
      supportsPdf: caps.supportsPdf,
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
    for (const name of SUBAGENT_TOOL_NAMES) {
      if (name === "memory_search" && ctx.isGroupChannel) continue;
      const entry = allSubCandidates[name];
      if (entry) subTools[name] = entry;
    }
  } catch (error) {
    await cleanupOwnedSandbox();
    return markSubagentSetupFailed(ctx, roleLabel, error);
  }

  let totalSteps = input.initialSteps;
  let totalToolCalls = input.initialToolCalls;
  let persistChain: Promise<void> = Promise.resolve();
  const queuePersist = (batch: AppendMessageInput[]) => {
    persistChain = persistChain.then(() => appendTurnMessages(ctx, batch)).catch((err) => {
      if (!taskAbort.signal.aborted) console.warn("[subagent-session] persist failed", err);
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
      const { metrics, batch: itemsToPersist } = prepareCompletedStep({
        step,
        modelId: subModelId,
        isCustom: caps.isCustom,
        catalogEntry: caps.catalogEntry,
        pricingOverride: caps.pricingOverride,
        endpointPricing: caps.endpointPricing,
        sourceProvider: subCred.provider,
        userId: ctx.userId,
      });
      totalSteps += 1;
      totalToolCalls += step.toolCalls?.length ?? 0;

      // Persist completed step assistant + paired tool messages atomically
      // so kill/timeout/crash preserves prior steps without orphan tool-calls.
      if (itemsToPersist.length > 0) await queuePersist(itemsToPersist);

      await recordCompletedStepUsage({
        userId: ctx.userId,
        orgId: subCred.orgId ?? null,
        conversationId: ctx.conversationId,
        runId: ctx.runId,
        credentialId: subCred.id,
        isFreeModel: isSystemFreeCredentialId(subCred.id),
        step,
        triggerSource: ctx.triggerSource,
        metrics,
        onLedgerError: (err) => console.warn(`[subagent] usage record failed task=${taskId}`, err),
      });
    },
    prepareStep: async ({ messages: stepMessages }) => {
      taskAbort.signal.throwIfAborted();
      const freshSteers = drainSubagentSteers(taskId);
      if (freshSteers.length > 0) {
        await queuePersist(freshSteers.map((text) => ({
          role: "user",
          partsJson: [{ type: "text", text }],
          userId: ctx.userId,
        })));
      }
      // AI SDK carries returned step messages into subsequent steps, so append
      // only the steers drained in THIS prepareStep call to prevent duplication.
      const combinedMessages = appendDrainedSteers(stepMessages, freshSteers);
      return {
        messages: normalizeMessagesForProvider(combinedMessages, {
          targetProvider: subCred.provider,
          sourceProvider: undefined,
          supportsVision: caps.supportsVision,
          supportsPdf: caps.supportsPdf,
          chatCompletions: subCred.provider === "openai_compatible",
          reasoning: subReasoning,
        }),
        ...(subReasoningOption ? { reasoning: subReasoningOption } : {}),
      };
    },
  });

  const parentSignal = ctx.parentAbortSignal;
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
  const cleanup = async () => {
    await persistChain;
    parentSignal?.removeEventListener("abort", onParentAbort);
    await cleanupOwnedSandbox();
    return unregisterBackgroundTask(taskId, taskAbort);
  };
  if (input.isBackground && taskAbort.signal.aborted) {
    const code = "parent_run_cancelled";
    if (await cleanup()) {
      await settleTask(ctx, taskId, {
        status: "cancelled",
        errorCode: code,
        errorMessage: "Cancelled because parent run was cancelled",
      }).catch((err) => console.warn(`[subagent] failed to mark task cancelled task=${taskId}`, err));
    }
    return {
      ok: false,
      taskId,
      role: roleLabel,
      error: { code, message: "Parent run was cancelled before background subagent started." },
    };
  }

  const runTurn = async () => {
    const timeout = AbortSignal.timeout(BACKGROUND_SUBAGENT_TIMEOUT_MS);
    const signals = [taskAbort.signal, timeout];
    if (!input.isBackground) {
      if (parentSignal) signals.push(parentSignal);
      if (input.abortSignal && input.abortSignal !== parentSignal) signals.push(input.abortSignal);
    }
    const signal = AbortSignal.any(signals);
    let status: TaskOutcome["status"] = "completed";
    let summary = "";
    let ownsTurn: boolean;
    let failure: { code: string; message: string } | undefined;
    try {
      const out = await subagent.generate({ messages: input.history, abortSignal: signal });
      summary = formatSubagentTurnSummary(out, input.maxSteps, taskId).summary;
    } catch (error) {
      if (timeout.aborted && !taskAbort.signal.aborted) {
        status = "failed";
        failure = {
          code: "timeout",
          message: `Subagent timed out after ${Math.round(BACKGROUND_SUBAGENT_TIMEOUT_MS / 60_000)} minutes.`,
        };
      } else if (signal.aborted || (error as { name?: string })?.name === "AbortError") {
        status = "cancelled";
        failure = { code: "cancelled", message: "Subagent run was cancelled." };
      } else {
        status = "failed";
        failure = subagentError(error, "subagent_error");
      }
    } finally {
      ownsTurn = await cleanup();
    }
    // A concurrent kill may already have finalized this turn and admitted its replacement.
    if (!ownsTurn) return { status, summary, failure };
    await settleTask(ctx, taskId, {
      status,
      errorCode: failure?.code ?? null,
      errorMessage: failure?.message ?? null,
      // A cancelled background turn keeps the last saved summary for resumption.
      ...(input.isBackground && status === "cancelled" ? {} : { resultSummary: summary || null }),
      steps: totalSteps,
      toolCallCount: totalToolCalls,
    }, input.isBackground ? { kind: "subagent", role: roleLabel, modelId: subModelId } : undefined)
      .catch((err) => console.warn(`[subagent] failed to persist task outcome task=${taskId}`, err));
    return { status, summary, failure };
  };

  const identity = { taskId, role: roleLabel, model: subModelId, provider: subCred.provider };
  const success = {
    ok: true,
    ...identity,
    mode: input.mode,
    ...(input.sourceTaskId ? { source_task_id: input.sourceTaskId } : {}),
    ...(subReasoning ? { reasoning: subReasoning } : {}),
  };
  if (input.isBackground) {
    trackTaskCompletion(runTurn().catch((err) => console.warn(`[subagent] background turn failed task=${taskId}`, err)));
    return {
      ...success,
      status: "running" as const,
      note:
        input.mode === "resumed"
          ? "Subagent resumed in background. Use manage_task(action='send') to steer while running; you will be automatically notified when it finishes."
          : input.mode === "forked"
            ? "Forked subagent launched in background. Original branch is untouched; you will be automatically notified when it finishes."
            : "Subagent launched in background. Continue with other work; you will be automatically notified when it completes. Use manage_task(action='send'|'fork') to steer, resume, switch models, or branch later.",
    };
  }

  const { status, summary, failure } = await runTurn();
  if (status === "cancelled") {
    return {
      ok: false,
      ...identity,
      aborted: true,
      error: { code: "aborted", message: "Subagent run was cancelled." },
    };
  }
  if (failure) return { ok: false, ...identity, error: failure };
  return { ...success, summary, steps: totalSteps, toolCallCount: totalToolCalls };
}

async function reserveOrDeleteSubagentConversation(
  slot: Parameters<typeof reserveBackgroundTaskSlot>[0] & { subagentConversationId: string },
) {
  let reserved = false;
  try {
    const result = await reserveBackgroundTaskSlot(slot);
    reserved = result.ok;
    return result;
  } finally {
    if (!reserved) {
      await db
        .delete(conversations)
        .where(eq(conversations.id, slot.subagentConversationId))
        .catch((err) => console.warn(`[subagent] failed to delete orphan conversation conv=${slot.subagentConversationId}`, err));
    }
  }
}

async function prepareTurnHistory(ctx: SubagentTurn, userMessage: string, created: boolean): Promise<ModelMessage[]> {
  const { userId, subagentConversationId } = ctx;
  const rawHistory = created ? [] : await listMessages(subagentConversationId);
  const repaired = repairDanglingToolCalls(rawHistory);
  const toPersist: AppendMessageInput[] = [];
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
      userId,
    });
  }
  toPersist.push({
    role: "user",
    partsJson: [{ type: "text", text: userMessage }],
    userId,
  });
  await appendTurnMessages(ctx, toPersist);
  return [
    ...partsToModelMessages(repaired.messages as typeof rawHistory),
    { role: "user", content: userMessage },
  ];
}

type StartTurn =
  | { mode: "created"; request: Parameters<NonNullable<ToolContext["runSubagent"]>>[0] }
  | {
      mode: "resumed" | "forked";
      request: ManageTasksHandlerInput;
      source: TaskRow;
      sourceConversationId: string;
    };

/** Chat and voice share model selection, slot ownership, and history setup. */
async function startTurn(ctx: SubagentSessionContext, turn: StartTurn) {
  const source = turn.mode === "created" ? undefined : turn.source;
  const roleLabel = turn.mode === "created"
    ? normalizeOptionalString(turn.request.role) ?? "Subagent"
    : turn.source.role ?? "Subagent";
  // Clamp again on every continuation, including after a parent downgrade.
  const subagentMode = clampSubagentMode(
    ctx.permissionMode,
    turn.mode === "created" ? turn.request.mode : turn.source.permissionMode,
  );
  const errorRole = turn.mode === "created" ? { role: roleLabel } : {};
  let resolved: ResolvedSubagentModelInfo;
  try {
    resolved = await resolveTurnModel(ctx, turn.request, source);
  } catch (error) {
    return { ok: false, ...errorRole, error: subagentError(error, "model_error") };
  }

  const instructions = source?.systemInstructions ?? buildSubagentInstructions({
    roleLabel,
    permissionMode: subagentMode,
    isGroupChannel: ctx.isGroupChannel,
  });
  const taskId = turn.mode === "resumed" ? turn.source.id : crypto.randomUUID();
  const message = turn.mode === "created" ? turn.request.task : turn.request.message?.trim() ?? "";
  const slot = {
    conversationId: ctx.conversationId,
    parentRunId: ctx.runId,
    userId: ctx.userId,
    kind: "subagent",
    role: roleLabel,
    modelId: resolved.modelId,
    provider: resolved.credential.provider,
    credentialId: resolved.credential.id,
    reasoning: resolved.reasoning ?? null,
    systemInstructions: instructions,
    permissionMode: subagentMode,
    triggerSource: ctx.triggerSource,
  };
  let subagentConversationId: string;
  if (turn.mode === "resumed") {
    subagentConversationId = turn.sourceConversationId;
  } else if (turn.mode === "forked") {
    subagentConversationId = await db.transaction(async (tx) => {
      const id = await createHiddenSubagentConversation(ctx, `${roleLabel} (fork)`, subagentMode, tx);
      await cloneConversationMessages(turn.sourceConversationId, id, tx);
      // An idle fork consumes no slot. Save its task and cloned history atomically.
      if (!message) {
        await tx.insert(backgroundTasks).values({
          ...slot,
          id: taskId,
          subagentConversationId: id,
          label: `${turn.source.label} (fork)`.slice(0, 140),
          status: "completed",
          resultSummary: turn.source.resultSummary,
          steps: turn.source.steps,
          toolCallCount: turn.source.toolCallCount,
          wakePending: false,
          finishedAt: new Date(),
        });
      }
      return id;
    });
    if (!message) {
      return {
        ok: true,
        mode: "forked",
        task_id: taskId,
        source_task_id: turn.source.id,
        model: resolved.modelId,
        provider: resolved.credential.provider,
        ...(resolved.reasoning ? { reasoning: resolved.reasoning } : {}),
        status: "completed" as const,
        note: "Cloned subagent session at 0 tokens (original untouched). Call manage_task(action='send') with this task_id to continue this branch.",
      };
    }
  } else {
    subagentConversationId = await createHiddenSubagentConversation(ctx, roleLabel, subagentMode);
  }

  const reserved = turn.mode === "resumed"
    ? await reserveSubagentResumeSlot({ ...slot, taskId })
    : await reserveOrDeleteSubagentConversation({
        ...slot,
        taskId,
        subagentConversationId,
        label: message.trim().replace(/\s+/g, " ").slice(0, 140),
      });
  if (!reserved.ok) {
    const { code, message } = reserved;
    return { ok: false, ...errorRole, error: { code, message } };
  }
  const turnStartedAt = "task" in reserved ? reserved.task.startedAt : reserved.startedAt;
  const owner = { ...ctx, taskId, subagentConversationId, turnStartedAt, taskAbort: new AbortController() };
  registerBackgroundTask({
    taskId,
    conversationId: ctx.conversationId,
    parentRunId: ctx.runId,
    userId: ctx.userId,
    abort: owner.taskAbort,
    turnToken: String(turnStartedAt.getTime()),
  });
  const created = turn.mode === "created";
  let history: ModelMessage[];
  try {
    history = await prepareTurnHistory(owner, message, created);
  } catch (error) {
    return markSubagentSetupFailed(owner, roleLabel, error);
  }

  return executeSubagentTurn({
    ctx: owner,
    roleLabel,
    subagentMode,
    resolved,
    instructions,
    history,
    mode: turn.mode,
    maxSteps: created ? Math.min(25, Math.max(1, turn.request.maxSteps ?? 15)) : 15,
    isBackground: ctx.forceBackground === true
      || (created ? Boolean(turn.request.background) : turn.request.background !== false),
    initialSteps: source?.steps ?? 0,
    initialToolCalls: source?.toolCallCount ?? 0,
    turnTag: created ? turn.request.toolCallId : `${turn.mode === "resumed" ? "resume" : "fork"}-${crypto.randomUUID().slice(0, 8)}`,
    sourceTaskId: turn.mode === "forked" ? turn.source.id : undefined,
    abortSignal: created ? turn.request.abortSignal : undefined,
  });
}

export function createRunSubagentHandler(
  ctx: CreateRunSubagentHandlerInput,
): NonNullable<ToolContext["runSubagent"]> {
  return (request) => startTurn(ctx, { mode: "created", request });
}

function taskSummary(row: TaskRow) {
  return {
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
    logPath: row.logPath ?? null,
    notifyAt: row.notifyAt ?? null,
    summary: row.resultSummary?.slice(0, 400) ?? null,
    errorMessage: row.errorMessage ?? null,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

export function createManageTasksHandler(
  ctx: CreateManageTasksHandlerInput,
): NonNullable<ToolContext["manageTasks"]> {
  return async (request) => {
    const { action, taskId, message, quiet } = request;
    if (action === "list") {
      const rows = await listBackgroundTasksForConversation(ctx.conversationId, ctx.userId, 20);
      return { ok: true, tasks: rows.map(taskSummary) };
    }
    if (!taskId || !["send", "fork", "status", "kill"].includes(action)) {
      return { ok: false, error: { code: "validation_error", message: "Invalid manage_task request" } };
    }
    const trimmedMessage = message?.trim() ?? "";
    if (action === "send" && !trimmedMessage) {
      return {
        ok: false,
        error: { code: "validation_error", message: "message is required for action 'send'" },
      };
    }

    const row = await getBackgroundTaskForUser(taskId, ctx.userId);
    if (action === "kill") {
      const killResult = await killBackgroundTask(taskId, ctx.userId, ctx.conversationId, {
        quiet: quiet ?? true,
      });
      if (
        killResult.outcome === "cancelled" &&
        row?.kind === "exec" &&
        row.targetDevice &&
        !isReservedCloudTarget(row.targetDevice) &&
        row.remoteJobId &&
        ctx.callDeviceBuiltin
      ) {
        await ctx
          .callDeviceBuiltin(row.targetDevice, "exec_kill", { jobId: row.remoteJobId })
          .catch((err) => console.warn(`[subagent] device exec kill failed task=${taskId}`, err));
      }
      return killResult;
    }
    if (!row || row.conversationId !== ctx.conversationId) {
      return { ok: false, error: { code: "not_found", message: `Task not found: ${taskId}` } };
    }

    if (action === "status") {
      let liveOutput: string | undefined;
      if (row.kind === "exec" && row.status === "running") {
        const localTail = await getActiveBackgroundTaskLogTailAsync(row.id);
        if (localTail) {
          liveOutput = extractUtf8Tail(localTail, 2000);
        } else if (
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
            const joined = [poll.stdout, poll.stderr].filter(Boolean).join("\n");
            liveOutput = joined ? extractUtf8Tail(joined, 2000) : undefined;
          } catch (err) {
            console.warn(`[subagent] live output unavailable task=${taskId}`, err);
          }
        }
      }
      const logTail =
        liveOutput ??
        (row.resultSummary ? extractUtf8Tail(row.resultSummary, 2000) : null);
      return {
        ok: true,
        task: {
          ...taskSummary(row),
          modelId: row.modelId,
          provider: row.provider,
          targetDevice: row.targetDevice,
          logTail,
          summary: row.resultSummary ?? liveOutput ?? null,
          errorCode: row.errorCode,
          errorMessage: row.errorMessage,
        },
      };
    }

    if (action === "send") {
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
        const turnToken = subagentTurnToken(row);
        if (!(await hasActiveBackgroundTaskAsync(taskId, turnToken))) {
          return {
            ok: false,
            error: {
              code: "task_not_running",
              message: `Subagent ${taskId} is not active in memory (may be finishing or awaiting reaper). Retry shortly or fork a new branch.`,
            },
          };
        }
        const queuedSteers = await sendSteerToBackgroundTaskAsync(taskId, trimmedMessage, turnToken);
        const note = normalizeOptionalString(request.model)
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
    }
    if (row.kind !== "subagent" || !row.subagentConversationId) {
      return {
        ok: false,
        error: {
          code: "no_session",
          message: action === "fork"
            ? `Task ${taskId} has no saved subagent history to fork.`
            : `Subagent ${taskId} has no saved session history to resume.`,
        },
      };
    }
    return startTurn(ctx, {
      mode: action === "fork" ? "forked" : "resumed",
      request,
      source: row,
      sourceConversationId: row.subagentConversationId,
    });
  };
}
