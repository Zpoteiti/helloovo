import { eq } from "drizzle-orm";
import {
  findProviderPresetForCredential,
  type ConcreteReasoningTier,
  type ProviderKind,
  type ToolResultImage,
} from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { modelEndpoints, providerCredentials, usageLedger } from "../db/schema.js";
import { computeUsageCost, findCatalogEntry, resolveUsageRates } from "../models/catalog.js";
import { parseReasoningLevelsJson } from "../models/connection-test.js";
import { isSystemFreeCredentialId, recordSystemFreeTokenUsage } from "../models/system-free.js";
import { listAccessibleWorkspacesForUser } from "../security/access.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import type { WorkspaceStorage } from "../storage/index.js";
import { fetchPricingOverride } from "./run-resources.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import {
  acquireWarmSandboxLock,
  evictLruWarmSandboxIfNeeded,
  getWarmSandboxForConversation,
  parkWarmSandbox,
  registerActiveSandbox,
  registerWarmSandbox,
  releaseWarmSandboxLock,
  removeWarmSandbox,
  setSandboxLeaseKeepAlive,
  unregisterActiveSandbox,
  type WarmSandboxRecord,
} from "./sandbox-registry.js";
import {
  SANDBOX_DEFAULT_MOUNT_PATH,
  SandboxSyncSession,
  resolveSandboxMountPlans,
} from "./sandbox-sync.js";
import { serializeToolOutputForPersistence } from "./tool-output-persistence.js";

export function resolveVisionSupport(input: {
  isCustom: boolean;
  catalogSupportsVision?: boolean;
  endpointSupportsVision?: boolean;
}): boolean {
  if (input.isCustom) {
    return input.endpointSupportsVision ?? false;
  }
  if (input.endpointSupportsVision !== undefined) {
    return input.endpointSupportsVision;
  }
  if (input.catalogSupportsVision !== undefined) {
    return input.catalogSupportsVision;
  }
  return true;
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

export interface ChatModelCapabilities {
  isCustom: boolean;
  catalogEntry: ReturnType<typeof findCatalogEntry>;
  supportsVision: boolean;
  supportsPdf: boolean;
  contextWindow: number | null;
  reasoningLevels: ConcreteReasoningTier[] | null;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverride>>;
}

export async function resolveChatModelCapabilities(input: {
  credential: Pick<typeof providerCredentials.$inferSelect, "id" | "provider" | "baseUrl">;
  modelId: string;
  userId: string;
}): Promise<ChatModelCapabilities> {
  const preset = findProviderPresetForCredential(
    input.credential.provider,
    input.credential.baseUrl,
  );
  const isCustom = Boolean(preset?.isCustom);
  const catalogEntry = isCustom ? undefined : findCatalogEntry(input.modelId);
  const endpointRows = await db
    .select({
      modelId: modelEndpoints.modelId,
      supportsVision: modelEndpoints.supportsVision,
      contextWindow: modelEndpoints.contextWindow,
      reasoningLevelsJson: modelEndpoints.reasoningLevelsJson,
    })
    .from(modelEndpoints)
    .where(eq(modelEndpoints.credentialId, input.credential.id));
  const exactEndpoint = endpointRows.find((row) => row.modelId === input.modelId);
  const explicitEndpoint =
    exactEndpoint ?? endpointRows.find((row) => row.modelId === "*");
  const supportsVision = resolveVisionSupport({
    isCustom,
    catalogSupportsVision: catalogEntry?.supportsVision,
    endpointSupportsVision: explicitEndpoint?.supportsVision,
  });
  const supportsPdf = resolvePdfSupport({
    provider: input.credential.provider,
    isCustom,
    supportsVision,
    catalogSupportsPdf: catalogEntry?.supportsPdf,
  });
  const contextWindow =
    exactEndpoint?.contextWindow ??
    (isCustom ? null : (catalogEntry?.contextWindow ?? null));
  const endpointLevels = parseReasoningLevelsJson(
    exactEndpoint?.reasoningLevelsJson,
  );
  const catalogLevels =
    !isCustom && catalogEntry?.reasoningLevels
      ? catalogEntry.reasoningLevels.filter(
          (tier): tier is ConcreteReasoningTier => tier !== "provider-default",
        )
      : null;
  const reasoningLevels =
    endpointLevels ??
    (catalogLevels && catalogLevels.length > 0 ? catalogLevels : null);
  const pricingOverride = await fetchPricingOverride(input.modelId, input.userId);
  return {
    isCustom,
    catalogEntry,
    supportsVision,
    supportsPdf,
    contextWindow,
    reasoningLevels,
    pricingOverride,
  };
}

export function computeStepUsageCost(input: {
  modelId: string;
  catalogEntry: ReturnType<typeof findCatalogEntry>;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverride>>;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number {
  if (input.pricingOverride) {
    const rates = resolveUsageRates({
      pricing: input.catalogEntry,
      override: input.pricingOverride,
      inputTokens: input.inputTokens,
    });
    const uncached = Math.max(
      0,
      input.inputTokens - input.cacheReadTokens - input.cacheWriteTokens,
    );
    return (
      (uncached * rates.inputCostPerMillion +
        input.cacheReadTokens * rates.cacheReadCostPerMillion +
        input.cacheWriteTokens * rates.cacheWriteCostPerMillion +
        input.outputTokens * rates.outputCostPerMillion) /
      1_000_000
    );
  }
  return computeUsageCost({
    modelId: input.modelId,
    inputTokens: input.inputTokens,
    outputTokens: input.outputTokens,
    cacheReadTokens: input.cacheReadTokens,
    cacheWriteTokens: input.cacheWriteTokens,
  });
}

export interface PersistedStepToolCall {
  toolCallId: string;
  toolName: string;
  input?: unknown;
  providerMetadata?: Record<string, unknown>;
}

export interface PersistedStepToolResult {
  toolCallId: string;
  toolName: string;
  output?: unknown;
}

export interface PersistedStepReasoning {
  text: string;
  providerMetadata?: Record<string, unknown>;
}

export const MAX_PERSISTED_REASONING_CHARS = 100_000;

export function extractStepReasoning(step: {
  reasoning?: ReadonlyArray<{ type?: string; text?: string; providerMetadata?: unknown }>;
  reasoningText?: string;
}): PersistedStepReasoning[] {
  const fromArray: PersistedStepReasoning[] = [];
  if (Array.isArray(step.reasoning)) {
    for (const item of step.reasoning) {
      if (item?.type !== "reasoning" || typeof item.text !== "string" || !item.text.trim()) {
        continue;
      }
      fromArray.push({
        text: item.text,
        ...(item.providerMetadata && typeof item.providerMetadata === "object"
          ? { providerMetadata: item.providerMetadata as Record<string, unknown> }
          : {}),
      });
    }
  }
  if (fromArray.length > 0) return fromArray;
  if (typeof step.reasoningText === "string" && step.reasoningText.trim()) {
    return [{ text: step.reasoningText }];
  }
  return [];
}

export type StepMessageItem = {
  role: "assistant" | "tool";
  partsJson: unknown[];
  userId?: string | null;
};

/**
 * Build paired `assistant` + `tool` message rows for a completed step (or
 * fallback abort buffer), synthesizing error tool-results for any call lacking
 * a result so provider message alternation stays valid.
 */
export function buildStepMessageBatch(input: {
  text?: string;
  reasoning?: ReadonlyArray<PersistedStepReasoning>;
  sourceProvider?: ProviderKind;
  toolCalls: ReadonlyArray<PersistedStepToolCall>;
  toolResults: ReadonlyArray<PersistedStepToolResult>;
  getToolImages?: (toolCallId: string) => ToolResultImage[] | undefined;
  userId?: string | null;
}): StepMessageItem[] {
  const assistantParts: unknown[] = [];
  if (input.reasoning) {
    for (const block of input.reasoning) {
      if (!block.text?.trim()) continue;
      const hasMeta =
        Boolean(block.providerMetadata) &&
        Object.keys(block.providerMetadata!).length > 0;
      const truncated = !hasMeta && block.text.length > MAX_PERSISTED_REASONING_CHARS;
      const text = truncated
        ? `${block.text.slice(0, MAX_PERSISTED_REASONING_CHARS)}\n…[truncated]`
        : block.text;
      assistantParts.push({
        type: "reasoning",
        text,
        ...(input.sourceProvider ? { sourceProvider: input.sourceProvider } : {}),
        ...(hasMeta && !truncated ? { providerOptions: block.providerMetadata } : {}),
      });
    }
  }
  if (input.text?.trim()) {
    assistantParts.push({ type: "text", text: input.text });
  }
  for (const tc of input.toolCalls) {
    assistantParts.push({
      type: "tool-call",
      toolCallId: tc.toolCallId,
      toolName: tc.toolName,
      input: tc.input ?? {},
      ...(tc.providerMetadata ? { providerOptions: tc.providerMetadata } : {}),
    });
  }
  const resultIds = new Set<string>();
  const toolParts: unknown[] = [];
  for (const tr of input.toolResults) {
    resultIds.add(tr.toolCallId);
    toolParts.push({
      type: "tool-result",
      toolCallId: tr.toolCallId,
      toolName: tr.toolName,
      output: serializeToolOutputForPersistence(
        tr.output,
        input.getToolImages?.(tr.toolCallId),
      ),
    });
  }
  for (const tc of input.toolCalls) {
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
  const batch: StepMessageItem[] = [];
  if (assistantParts.length > 0) {
    batch.push({
      role: "assistant",
      partsJson: assistantParts,
      userId: input.userId,
    });
  }
  if (toolParts.length > 0) {
    batch.push({
      role: "tool",
      partsJson: toolParts,
      userId: input.userId,
    });
  }
  return batch;
}

export interface StepUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

export async function recordStepUsageLedger(input: {
  userId: string;
  orgId: string | null;
  conversationId: string;
  runId: string | null;
  credentialId: string;
  isGlobal?: boolean;
  stepNumber: number;
  provider: string;
  modelId: string;
  triggerSource: string;
  metrics: StepUsageMetrics;
}): Promise<void> {
  const isFree = Boolean(input.isGlobal) || isSystemFreeCredentialId(input.credentialId);
  await db.insert(usageLedger).values({
    userId: input.userId,
    orgId: input.orgId,
    conversationId: input.conversationId,
    runId: input.runId,
    credentialId: input.credentialId,
    stepIndex: input.stepNumber,
    provider: input.provider,
    modelId: input.modelId,
    capability: "chat",
    source:
      input.triggerSource === "web" || input.triggerSource === "im"
        ? "chat"
        : input.triggerSource,
    inputTokens: input.metrics.inputTokens,
    outputTokens: input.metrics.outputTokens,
    cacheReadTokens: input.metrics.cacheReadTokens,
    cacheWriteTokens: input.metrics.cacheWriteTokens,
    reasoningTokens: input.metrics.reasoningTokens,
    costUsd: isFree ? 0 : input.metrics.costUsd,
  });
}

export interface CompletedStepLike {
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number };
    outputTokenDetails?: { reasoningTokens?: number };
  };
  stepNumber: number;
  model: { provider: string; modelId: string };
  text?: string;
  reasoning?: ReadonlyArray<{ type?: string; text?: string; providerMetadata?: unknown }>;
  reasoningText?: string;
  toolCalls?: ReadonlyArray<{
    toolCallId: string;
    toolName: string;
    input?: unknown;
    providerMetadata?: unknown;
  }>;
  toolResults?: ReadonlyArray<{
    toolCallId: string;
    toolName: string;
    output?: unknown;
  }>;
}

/**
 * Shared step-finish extraction: computes token/cost metrics and builds the
 * atomic `assistant` + `tool` message batch for persistence.
 */
export function prepareCompletedStep(input: {
  step: CompletedStepLike;
  modelId: string;
  catalogEntry: ReturnType<typeof findCatalogEntry>;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverride>>;
  sourceProvider: ProviderKind;
  getToolImages?: (toolCallId: string) => ToolResultImage[] | undefined;
  userId?: string | null;
}): { metrics: StepUsageMetrics; batch: StepMessageItem[] } {
  const { usage } = input.step;
  const inputTokens = usage.inputTokens ?? 0;
  const outputTokens = usage.outputTokens ?? 0;
  const cacheReadTokens = usage.inputTokenDetails?.cacheReadTokens ?? 0;
  const cacheWriteTokens = usage.inputTokenDetails?.cacheWriteTokens ?? 0;
  const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? 0;
  const costUsd = computeStepUsageCost({
    modelId: input.modelId,
    catalogEntry: input.catalogEntry,
    pricingOverride: input.pricingOverride,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  });
  const batch = buildStepMessageBatch({
    text: input.step.text,
    reasoning: extractStepReasoning(input.step),
    sourceProvider: input.sourceProvider,
    toolCalls: (input.step.toolCalls ?? []).map(
      (tc): PersistedStepToolCall => ({
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        input: tc.input,
        providerMetadata:
          tc.providerMetadata && typeof tc.providerMetadata === "object"
            ? (tc.providerMetadata as Record<string, unknown>)
            : undefined,
      }),
    ),
    toolResults: (input.step.toolResults ?? []).map(
      (tr): PersistedStepToolResult => ({
        toolCallId: tr.toolCallId,
        toolName: tr.toolName,
        output: tr.output,
      }),
    ),
    getToolImages: input.getToolImages,
    userId: input.userId,
  });
  return {
    metrics: {
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      reasoningTokens,
      costUsd,
    },
    batch,
  };
}

/** Records free-tier token quota (when applicable) and inserts the usage_ledger row. */
export async function recordCompletedStepUsage(input: {
  userId: string;
  orgId: string | null;
  conversationId: string;
  runId: string | null;
  credentialId: string;
  isFreeModel: boolean;
  step: Pick<CompletedStepLike, "stepNumber" | "model">;
  triggerSource: string;
  metrics: StepUsageMetrics;
  onLedgerError?: (err: unknown) => void;
}): Promise<void> {
  if (input.isFreeModel) {
    await recordSystemFreeTokenUsage(
      input.userId,
      input.metrics.inputTokens + input.metrics.outputTokens,
    );
  }
  const ledgerPromise = recordStepUsageLedger({
    userId: input.userId,
    orgId: input.orgId,
    conversationId: input.conversationId,
    runId: input.runId,
    credentialId: input.credentialId,
    stepNumber: input.step.stepNumber,
    provider: input.step.model.provider,
    modelId: input.step.model.modelId,
    triggerSource: input.triggerSource,
    metrics: input.metrics,
  });
  if (input.onLedgerError) {
    await ledgerPromise.catch(input.onLedgerError);
  } else {
    await ledgerPromise;
  }
}

export function isSandboxNotFoundError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? "");
  return /sandbox\s+\S+\s+not found|sandbox not found/i.test(msg);
}

export interface ManagedSandbox {
  getSandbox: () => Promise<SandboxInstance>;
  getWarmSandbox: () => SandboxInstance | null;
  invalidateSandbox: () => Promise<void>;
  onCloudFileWrite: (relPath: string, data: string | Buffer, storagePrefix?: string) => Promise<void>;
  afterSandboxExec: () => Promise<void>;
  refreshFromRemote: () => Promise<void>;
  holdLease: () => () => Promise<void>;
  cleanup: () => Promise<void>;
  forceKill: () => Promise<void>;
}

function sameSortedIds(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

interface SharedSandboxController {
  conversationId?: string;
  userId: string;
  warmEligible: boolean;
  warmForThisRun: boolean;
  useGlobalCap: boolean;
  warmTtlSeconds: number;
  maxActive: number;
  targetTimeoutSeconds: number;
  sandbox: SandboxInstance | null;
  warmRecord: WarmSandboxRecord | null;
  mountedWorkspaceIds: string[];
  hasWarmLock: boolean;
  sandboxEvicted: boolean;
  syncSession: SandboxSyncSession | null;
  sandboxPromise: Promise<SandboxInstance> | null;
  pushMutex: Promise<void>;
  activeLeases: number;
  holderRunIds: Set<string>;
  lastRenewedAt: number;
  teardownPromise: Promise<void> | null;
  lockToken: string;
}

const sharedControllersByConv = new Map<string, SharedSandboxController>();
const SANDBOX_KEEPALIVE_RENEW_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Shared lazy sandbox + bidirectional `SandboxSyncSession` lifecycle used by
 * `runtime.ts`, `subagent-runner.ts`, and `approval-resume.ts`.
 *
 * Warm-eligible conversations share one in-process controller per `conversationId`
 * with ref-counted `holdLease()` handles so a parent run, its background cloud
 * `exec`, local subagents, and progress/follow-up wakeups all share the exact
 * same container, `SandboxSyncSession`, and serialized `pushMutex` without
 * clobbering files or killing the container early.
 */
export function createManagedSandbox(input: {
  userId: string;
  conversationId?: string;
  warm?: boolean;
  workspaceId: string;
  workspacePrefix: string;
  storage: WorkspaceStorage;
  sandboxProvider: SandboxProvider;
  registerRunId?: string;
  logPrefix?: string;
}): ManagedSandbox {
  const logPrefix = input.logPrefix ?? "[sandbox-sync]";
  const warmTtlSeconds = input.sandboxProvider.warmTtlSeconds ?? 0;
  const maxActive = input.sandboxProvider.maxActive ?? 0;
  const supportsConnect = typeof input.sandboxProvider.connect === "function";
  const warmEligible = Boolean(
    input.warm && input.conversationId && warmTtlSeconds > 0 && supportsConnect,
  );
  const useGlobalCap = warmTtlSeconds > 0 && maxActive > 0 && supportsConnect;
  const targetTimeoutSeconds = Math.max(
    config.openSandbox?.timeoutSeconds ?? 600,
    warmTtlSeconds + (warmEligible ? 180 : 0),
  );
  const holderId = input.registerRunId ?? crypto.randomUUID();
  const parkTimeoutSeconds = warmTtlSeconds > 0 ? warmTtlSeconds + 180 : targetTimeoutSeconds;

  const existingShared =
    warmEligible && input.conversationId
      ? sharedControllersByConv.get(input.conversationId)
      : undefined;
  const canReuseShared =
    existingShared &&
    !existingShared.sandboxEvicted &&
    !existingShared.teardownPromise &&
    existingShared.userId === input.userId;

  const ctrl: SharedSandboxController = canReuseShared
    ? existingShared
    : {
        conversationId: input.conversationId,
        userId: input.userId,
        warmEligible,
        warmForThisRun: warmEligible,
        useGlobalCap,
        warmTtlSeconds,
        maxActive,
        targetTimeoutSeconds,
        sandbox: null,
        warmRecord: null,
        mountedWorkspaceIds: [],
        hasWarmLock: false,
        sandboxEvicted: false,
        syncSession: null,
        sandboxPromise: null,
        pushMutex: Promise.resolve(),
        activeLeases: 0,
        holderRunIds: new Set(),
        lastRenewedAt: 0,
        teardownPromise: null,
        lockToken: holderId,
      };

  const isShared = warmEligible && Boolean(input.conversationId);
  if (isShared && input.conversationId && !canReuseShared) {
    sharedControllersByConv.set(input.conversationId, ctrl);
  }
  ctrl.activeLeases += 1;
  ctrl.holderRunIds.add(holderId);

  // Optional per-holder fallback ephemeral sandbox when mounted workspaces change
  // while another lease still actively holds the shared conversation container.
  let fallbackManaged: ManagedSandbox | null = null;
  let holderReleased = false;
  let cleanupPromise: Promise<void> | null = null;

  const removeFromSharedMap = () => {
    if (
      isShared &&
      input.conversationId &&
      sharedControllersByConv.get(input.conversationId) === ctrl
    ) {
      sharedControllersByConv.delete(input.conversationId);
    }
  };

  const invalidateSkillsIfNeeded = async (skillsChanged: boolean, prefix?: string) => {
    if (!skillsChanged) return;
    const targetPrefix = prefix ?? input.workspacePrefix;
    await invalidateSkillsIndex(input.userId, input.storage, targetPrefix);
  };

  const killById = async (sandboxId: string, nodeId?: string) => {
    if (!input.sandboxProvider.connect) return;
    const handle = await input.sandboxProvider.connect(sandboxId, nodeId);
    try {
      await handle.kill();
    } finally {
      await handle.close().catch(() => undefined);
    }
  };

  const runSerializedPush = async (session: SandboxSyncSession, warnLabel: string) => {
    const task = ctrl.pushMutex
      .catch(() => undefined)
      .then(async () => {
        if (ctrl.sandboxEvicted) return;
        const pushed = await session.pushAll();
        const defaultPlan = session.plans.find((p) => p.isDefault);
        await invalidateSkillsIfNeeded(
          Boolean(pushed.skillsChanged),
          defaultPlan?.storagePrefix,
        );
        if (pushed.warnings.length > 0) {
          console.warn(`${logPrefix} ${warnLabel} warnings`, pushed.warnings);
        }
      });
    ctrl.pushMutex = task;
    await task;
  };

  const forceKill = async () => {
    ctrl.sandboxEvicted = true;
    removeFromSharedMap();
    const currentWarm = ctrl.warmRecord;
    const currentSandbox = ctrl.sandbox;
    const locked = ctrl.hasWarmLock;
    ctrl.warmRecord = null;
    ctrl.sandbox = null;
    ctrl.hasWarmLock = false;
    ctrl.syncSession = null;
    ctrl.sandboxPromise = null;
    for (const rid of ctrl.holderRunIds) {
      unregisterActiveSandbox(rid);
    }
    ctrl.holderRunIds.clear();
    if (currentWarm) {
      setSandboxLeaseKeepAlive(currentWarm.sandboxId, null);
      await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
      if (locked) {
        await releaseWarmSandboxLock(currentWarm.sandboxId, ctrl.lockToken);
      }
    }
    if (currentSandbox) {
      await currentSandbox.kill().catch(() => undefined);
      await currentSandbox.close().catch(() => undefined);
    }
  };

  const registerLocalEviction = (mountedWorkspaceIds: ReadonlySet<string>) => {
    if (!input.registerRunId) return;
    registerActiveSandbox({
      runId: input.registerRunId,
      userId: input.userId,
      mountedWorkspaceIds,
      evict: forceKill,
    });
  };

  const teardownIfIdle = async () => {
    if (ctrl.teardownPromise) return ctrl.teardownPromise;
    ctrl.teardownPromise = (async () => {
      removeFromSharedMap();
      const currentSync = ctrl.syncSession;
      const currentSandbox = ctrl.sandbox;
      const currentWarm = ctrl.warmRecord;
      const locked = ctrl.hasWarmLock;
      ctrl.syncSession = null;
      ctrl.sandbox = null;
      ctrl.warmRecord = null;
      ctrl.hasWarmLock = false;
      ctrl.sandboxPromise = null;

      if (currentSync && !ctrl.sandboxEvicted) {
        try {
          await runSerializedPush(currentSync, "final push");
        } catch (err) {
          console.warn(`${logPrefix} final push failed`, err);
        }
      }
      if (!currentSandbox) {
        if (currentWarm) {
          setSandboxLeaseKeepAlive(currentWarm.sandboxId, null);
          await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
          if (locked) {
            await releaseWarmSandboxLock(currentWarm.sandboxId, ctrl.lockToken);
          }
        }
        return;
      }
      if (ctrl.warmForThisRun && currentWarm && !ctrl.sandboxEvicted && ctrl.warmTtlSeconds > 0) {
        setSandboxLeaseKeepAlive(currentWarm.sandboxId, null);
        try {
          await currentSandbox.renew(parkTimeoutSeconds);
          await parkWarmSandbox(currentWarm, ctrl.lockToken, ctrl.warmTtlSeconds);
          await currentSandbox.close().catch(() => undefined);
          return;
        } catch (err) {
          console.warn(
            `${logPrefix} warm sandbox park failed sandbox=${currentWarm.sandboxId}; tearing down`,
            err,
          );
        }
      }
      if (currentWarm) {
        setSandboxLeaseKeepAlive(currentWarm.sandboxId, null);
        await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
        if (locked) {
          await releaseWarmSandboxLock(currentWarm.sandboxId, ctrl.lockToken);
        }
      }
      await currentSandbox.kill().catch(() => undefined);
      await currentSandbox.close().catch(() => undefined);
    })();
    return ctrl.teardownPromise;
  };

  const releaseOneLease = async (opts?: { runIdToUnregister?: string; flushIfShared?: boolean }) => {
    if (opts?.runIdToUnregister) {
      unregisterActiveSandbox(opts.runIdToUnregister);
      ctrl.holderRunIds.delete(opts.runIdToUnregister);
    }
    ctrl.activeLeases = Math.max(0, ctrl.activeLeases - 1);
    if (ctrl.activeLeases > 0) {
      if (opts?.flushIfShared && ctrl.syncSession && !ctrl.sandboxEvicted) {
        try {
          await runSerializedPush(ctrl.syncSession, "incremental push");
        } catch (err) {
          console.warn(`${logPrefix} incremental push failed`, err);
        }
      }
      return;
    }
    await teardownIfIdle();
  };

  return {
    // Also honor mounted-workspace mismatch when a concurrent holder's getSandbox()
    // runs in parallel with the first holder before ctrl.sandbox is populated.
    getSandbox: async () => {
      if (fallbackManaged) return fallbackManaged.getSandbox();
      if (ctrl.sandbox) {
        if (isShared && canReuseShared) {
          const accessibleNow = await listAccessibleWorkspacesForUser(input.userId);
          const nowIds = [...new Set(accessibleNow.map((ws) => ws.id))].sort();
          if (
            ctrl.mountedWorkspaceIds.length > 0 &&
            !sameSortedIds(ctrl.mountedWorkspaceIds, nowIds)
          ) {
            console.info(
              `${logPrefix} mounted workspaces changed while shared sandbox busy; running ephemerally`,
            );
            fallbackManaged = createManagedSandbox({
              ...input,
              warm: false,
            });
            return fallbackManaged.getSandbox();
          }
        }
        if (ctrl.warmRecord) registerLocalEviction(new Set(ctrl.warmRecord.mountedWorkspaceIds));
        return ctrl.sandbox;
      }
      if (!ctrl.sandboxPromise) {
        ctrl.sandboxPromise = (async () => {
          const accessibleWorkspaces = await listAccessibleWorkspacesForUser(input.userId);
          const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
          const mountedIds = [...new Set(sandboxPlans.map((p) => p.workspaceId))].sort();
          let instance: SandboxInstance | null = null;
          let reconnectedWarm = false;

          if (ctrl.warmEligible && ctrl.conversationId) {
            const existing = await getWarmSandboxForConversation(ctrl.conversationId);
            if (existing) {
              const matches =
                existing.userId === input.userId &&
                sameSortedIds(existing.mountedWorkspaceIds, mountedIds);
              if (!matches) {
                const mismatchLocked = await acquireWarmSandboxLock(
                  existing.sandboxId,
                  ctrl.lockToken,
                );
                if (mismatchLocked) {
                  try {
                    await removeWarmSandbox(existing.sandboxId, existing.conversationId);
                    await killById(existing.sandboxId, existing.nodeId).catch(() => undefined);
                  } finally {
                    await releaseWarmSandboxLock(existing.sandboxId, ctrl.lockToken);
                  }
                } else {
                  ctrl.warmForThisRun = false;
                }
              } else {
                const locked = await acquireWarmSandboxLock(existing.sandboxId, ctrl.lockToken);
                if (!locked) {
                  console.info(
                    `${logPrefix} warm sandbox ${existing.sandboxId} busy (teardown in progress); running ephemerally`,
                  );
                  ctrl.warmForThisRun = false;
                } else {
                  ctrl.hasWarmLock = true;
                  try {
                    const reconnected = await input.sandboxProvider.connect!(
                      existing.sandboxId,
                      existing.nodeId,
                    );
                    try {
                      await reconnected.renew(ctrl.targetTimeoutSeconds);
                      instance = reconnected;
                      ctrl.warmRecord = existing;
                      reconnectedWarm = true;
                    } catch (renewErr) {
                      await reconnected.kill().catch(() => undefined);
                      await reconnected.close().catch(() => undefined);
                      throw renewErr;
                    }
                  } catch (err) {
                    console.warn(
                      `${logPrefix} warm sandbox reconnect failed sandbox=${existing.sandboxId}; recreating`,
                      err,
                    );
                    await removeWarmSandbox(existing.sandboxId, existing.conversationId);
                    await releaseWarmSandboxLock(existing.sandboxId, ctrl.lockToken);
                    ctrl.hasWarmLock = false;
                    instance = null;
                  }
                }
              }
            }
          }

          if (!instance) {
            if (ctrl.useGlobalCap) {
              await evictLruWarmSandboxIfNeeded({
                maxActive: ctrl.maxActive,
                warmTtlSeconds: ctrl.warmTtlSeconds,
                killById,
              });
            }
            instance = await input.sandboxProvider.create({
              workspaceId: input.workspaceId,
              env: { OVO_WORKSPACE: SANDBOX_DEFAULT_MOUNT_PATH },
              ...(ctrl.warmForThisRun ? { timeoutSeconds: ctrl.targetTimeoutSeconds } : {}),
              skipLocalLimit: ctrl.useGlobalCap,
            });
            if (ctrl.useGlobalCap || (ctrl.warmForThisRun && ctrl.conversationId)) {
              const now = Date.now();
              const isEphemeral = !(ctrl.warmForThisRun && ctrl.conversationId);
              const rec: WarmSandboxRecord = {
                sandboxId: instance.id,
                ...(instance.nodeId ? { nodeId: instance.nodeId } : {}),
                conversationId: isEphemeral ? "" : ctrl.conversationId!,
                userId: input.userId,
                mountedWorkspaceIds: mountedIds,
                createdAt: now,
                lastUsedAt: now,
                ...(isEphemeral ? { ephemeral: true } : {}),
              };
              await registerWarmSandbox(rec, ctrl.lockToken, ctrl.warmTtlSeconds);
              ctrl.warmRecord = rec;
              ctrl.hasWarmLock = true;
            }
          }

          if (ctrl.sandboxEvicted) {
            const currentWarm = ctrl.warmRecord;
            const locked = ctrl.hasWarmLock;
            ctrl.warmRecord = null;
            ctrl.hasWarmLock = false;
            if (currentWarm) {
              await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
              if (locked) {
                await releaseWarmSandboxLock(currentWarm.sandboxId, ctrl.lockToken);
              }
            }
            await instance.kill().catch(() => undefined);
            await instance.close().catch(() => undefined);
            throw new Error("Sandbox was evicted before initialization completed");
          }

          ctrl.sandbox = instance;
          ctrl.mountedWorkspaceIds = mountedIds;
          ctrl.lastRenewedAt = Date.now();
          if (ctrl.warmRecord) {
            const sbxRef = instance;
            const sbxId = ctrl.warmRecord.sandboxId;
            setSandboxLeaseKeepAlive(sbxId, async () => {
              if (ctrl.sandboxEvicted || ctrl.activeLeases <= 0) return;
              if (Date.now() - ctrl.lastRenewedAt < SANDBOX_KEEPALIVE_RENEW_INTERVAL_MS) return;
              ctrl.lastRenewedAt = Date.now();
              await sbxRef.renew(ctrl.targetTimeoutSeconds).catch((err) => {
                console.warn(`${logPrefix} keep-alive renew failed sandbox=${sbxId}`, err);
              });
            });
          }
          registerLocalEviction(new Set(mountedIds));
          const session = new SandboxSyncSession(instance, input.storage, sandboxPlans, {
            warmTtlSeconds: ctrl.warmTtlSeconds,
          });
          ctrl.syncSession = session;
          try {
            const syncRes = reconnectedWarm ? await session.attachWarm() : await session.pullAll();
            if (syncRes.warnings.length > 0) {
              console.warn(`${logPrefix} pull warnings`, syncRes.warnings);
            }
          } catch (err) {
            console.warn(`${logPrefix} initial pull failed`, err);
          }
          return instance;
        })().catch((error) => {
          ctrl.sandboxPromise = null;
          throw error;
        });
      }
      const inst = await ctrl.sandboxPromise;
      if (isShared && canReuseShared && ctrl.mountedWorkspaceIds.length > 0) {
        const accessibleNow = await listAccessibleWorkspacesForUser(input.userId);
        const nowIds = [...new Set(accessibleNow.map((ws) => ws.id))].sort();
        if (!sameSortedIds(ctrl.mountedWorkspaceIds, nowIds)) {
          console.info(
            `${logPrefix} mounted workspaces changed during shared sandbox init; running ephemerally`,
          );
          fallbackManaged = createManagedSandbox({
            ...input,
            warm: false,
          });
          return fallbackManaged.getSandbox();
        }
      }
      if (ctrl.warmRecord) registerLocalEviction(new Set(ctrl.warmRecord.mountedWorkspaceIds));
      return inst;
    },

    getWarmSandbox: () =>
      fallbackManaged
        ? fallbackManaged.getWarmSandbox()
        : ctrl.sandboxEvicted
          ? null
          : ctrl.sandbox,

    invalidateSandbox: async () => {
      if (fallbackManaged) {
        await fallbackManaged.invalidateSandbox();
        return;
      }
      // Do not tear down syncSession/warm record while a sibling lease (e.g. bg exec)
      // still holds this shared container; only evict/invalidate if we're the sole holder.
      if (ctrl.activeLeases > 1) {
        console.warn(
          `${logPrefix} skipping invalidateSandbox while ${ctrl.activeLeases} shared leases are active`,
        );
        return;
      }
      ctrl.sandboxEvicted = true;
      removeFromSharedMap();
      const currentWarm = ctrl.warmRecord;
      const currentSandbox = ctrl.sandbox;
      const locked = ctrl.hasWarmLock;
      ctrl.warmRecord = null;
      ctrl.sandbox = null;
      ctrl.mountedWorkspaceIds = [];
      ctrl.hasWarmLock = false;
      ctrl.syncSession = null;
      ctrl.sandboxPromise = null;
      if (currentWarm) {
        setSandboxLeaseKeepAlive(currentWarm.sandboxId, null);
        await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
        if (locked) {
          await releaseWarmSandboxLock(currentWarm.sandboxId, ctrl.lockToken);
        }
      }
      if (currentSandbox) {
        await currentSandbox.close().catch(() => undefined);
      }
    },

    onCloudFileWrite: async (relPath, data, storagePrefix) => {
      if (fallbackManaged) {
        await fallbackManaged.onCloudFileWrite(relPath, data, storagePrefix);
        return;
      }
      if (!ctrl.syncSession) return;
      const targetPrefix = storagePrefix ?? input.workspacePrefix;
      await ctrl.syncSession.mirrorWrite(targetPrefix, relPath, data);
      if (targetPrefix === input.workspacePrefix && shouldInvalidateSkillsForPath(relPath)) {
        await invalidateSkillsIndex(input.userId, input.storage, input.workspacePrefix);
      }
    },

    afterSandboxExec: async () => {
      if (fallbackManaged) {
        await fallbackManaged.afterSandboxExec();
        return;
      }
      if (!ctrl.syncSession) return;
      await runSerializedPush(ctrl.syncSession, "push");
    },

    refreshFromRemote: async () => {
      if (fallbackManaged) {
        await fallbackManaged.refreshFromRemote();
        return;
      }
      if (!ctrl.syncSession || ctrl.sandboxEvicted) return;
      const res = await ctrl.syncSession.refreshFromRemote();
      if (res.warnings.length > 0) {
        console.warn(`${logPrefix} refresh warnings`, res.warnings);
      }
    },

    holdLease: () => {
      if (fallbackManaged) return fallbackManaged.holdLease();
      ctrl.activeLeases += 1;
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await releaseOneLease({ flushIfShared: false });
      };
    },

    forceKill: async () => {
      if (fallbackManaged) {
        await fallbackManaged.forceKill();
        return;
      }
      await forceKill();
    },

    cleanup: async () => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        if (holderReleased) return;
        holderReleased = true;
        if (fallbackManaged) {
          await fallbackManaged.cleanup().catch(() => undefined);
          fallbackManaged = null;
        }
        await releaseOneLease({
          runIdToUnregister: input.registerRunId,
          flushIfShared: true,
        });
      })();
      return cleanupPromise;
    },
  };
}
