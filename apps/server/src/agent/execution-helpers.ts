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
import { isSystemFreeCredentialId } from "../models/system-free.js";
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

/**
 * Shared lazy sandbox + bidirectional `SandboxSyncSession` lifecycle used by
 * `runtime.ts`, `subagent-runner.ts`, and `approval-resume.ts` so every cloud
 * execution path pulls/mirrors/pushes workspace files and invalidates skills
 * identically without leaking or leaving stale sandboxes behind.
 *
 * Interactive top-level runs may opt into `warm: true` so the container stays
 * alive in Redis for `warmTtlSeconds` while object storage remains the single
 * source of truth. Subagents and unattended runs stay ephemeral.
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
    warmTtlSeconds,
  );
  const lockToken = input.registerRunId ?? crypto.randomUUID();

  let sandbox: SandboxInstance | null = null;
  let warmRecord: WarmSandboxRecord | null = null;
  let warmForThisRun = warmEligible;
  let hasWarmLock = false;
  let sandboxEvicted = false;
  let syncSession: SandboxSyncSession | null = null;
  let sandboxPromise: Promise<SandboxInstance> | null = null;
  let cleanupPromise: Promise<void> | null = null;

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

  const forceKill = async () => {
    sandboxEvicted = true;
    const currentWarm = warmRecord;
    const currentSandbox = sandbox;
    const locked = hasWarmLock;
    warmRecord = null;
    sandbox = null;
    hasWarmLock = false;
    syncSession = null;
    sandboxPromise = null;
    if (currentWarm) {
      await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
      if (locked) {
        await releaseWarmSandboxLock(currentWarm.sandboxId, lockToken);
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

  return {
    getSandbox: async () => {
      if (sandbox) return sandbox;
      if (!sandboxPromise) {
        sandboxPromise = (async () => {
          const accessibleWorkspaces = await listAccessibleWorkspacesForUser(input.userId);
          const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
          const mountedIds = [...new Set(sandboxPlans.map((p) => p.workspaceId))].sort();
          let instance: SandboxInstance | null = null;

          if (warmEligible && input.conversationId) {
            const existing = await getWarmSandboxForConversation(input.conversationId);
            if (existing) {
              const matches =
                existing.userId === input.userId &&
                sameSortedIds(existing.mountedWorkspaceIds, mountedIds);
              if (!matches) {
                const mismatchLocked = await acquireWarmSandboxLock(
                  existing.sandboxId,
                  lockToken,
                );
                if (mismatchLocked) {
                  try {
                    await removeWarmSandbox(existing.sandboxId, existing.conversationId);
                    await killById(existing.sandboxId, existing.nodeId).catch(() => undefined);
                  } finally {
                    await releaseWarmSandboxLock(existing.sandboxId, lockToken);
                  }
                } else {
                  // Another replica actively holds this mismatched container; run ephemerally.
                  warmForThisRun = false;
                }
              } else {
                const locked = await acquireWarmSandboxLock(existing.sandboxId, lockToken);
                if (!locked) {
                  // Another active run holds this conversation's warm sandbox;
                  // run ephemerally without disturbing its Redis mapping.
                  console.info(
                    `${logPrefix} warm sandbox ${existing.sandboxId} busy; running ephemerally`,
                  );
                  warmForThisRun = false;
                } else {
                  hasWarmLock = true;
                  try {
                    const reconnected = await input.sandboxProvider.connect!(
                      existing.sandboxId,
                      existing.nodeId,
                    );
                    try {
                      await reconnected.renew(targetTimeoutSeconds);
                      instance = reconnected;
                      warmRecord = existing;
                    } catch (renewErr) {
                      await reconnected.kill().catch(() => undefined);
                      await reconnected.close().catch(() => undefined);
                      throw renewErr;
                    }
                  } catch (err) {
                    console.warn(`${logPrefix} warm sandbox reconnect failed sandbox=${existing.sandboxId}; recreating`, err);
                    await removeWarmSandbox(existing.sandboxId, existing.conversationId);
                    await releaseWarmSandboxLock(existing.sandboxId, lockToken);
                    hasWarmLock = false;
                    instance = null;
                  }
                }
              }
            }
          }

          if (!instance) {
            if (useGlobalCap) {
              await evictLruWarmSandboxIfNeeded({
                maxActive,
                warmTtlSeconds,
                killById,
              });
            }
            instance = await input.sandboxProvider.create({
              workspaceId: input.workspaceId,
              env: { OVO_WORKSPACE: SANDBOX_DEFAULT_MOUNT_PATH },
              ...(warmForThisRun ? { timeoutSeconds: targetTimeoutSeconds } : {}),
              skipLocalLimit: useGlobalCap,
            });
            if (useGlobalCap || (warmForThisRun && input.conversationId)) {
              const now = Date.now();
              const isEphemeral = !(warmForThisRun && input.conversationId);
              const rec: WarmSandboxRecord = {
                sandboxId: instance.id,
                ...(instance.nodeId ? { nodeId: instance.nodeId } : {}),
                conversationId: isEphemeral ? "" : input.conversationId!,
                userId: input.userId,
                mountedWorkspaceIds: mountedIds,
                createdAt: now,
                lastUsedAt: now,
                ...(isEphemeral ? { ephemeral: true } : {}),
              };
              await registerWarmSandbox(rec, lockToken, warmTtlSeconds);
              warmRecord = rec;
              hasWarmLock = true;
            }
          }

          if (sandboxEvicted) {
            const currentWarm = warmRecord;
            const locked = hasWarmLock;
            warmRecord = null;
            hasWarmLock = false;
            if (currentWarm) {
              await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
              if (locked) {
                await releaseWarmSandboxLock(currentWarm.sandboxId, lockToken);
              }
            }
            await instance.kill().catch(() => undefined);
            await instance.close().catch(() => undefined);
            throw new Error("Sandbox was evicted before initialization completed");
          }

          sandbox = instance;
          registerLocalEviction(new Set(mountedIds));
          const session = new SandboxSyncSession(instance, input.storage, sandboxPlans);
          syncSession = session;
          try {
            const pulled = await session.pullAll();
            if (pulled.warnings.length > 0) {
              console.warn(`${logPrefix} pull warnings`, pulled.warnings);
            }
          } catch (err) {
            console.warn(`${logPrefix} initial pull failed`, err);
          }
          return instance;
        })().catch((error) => {
          sandboxPromise = null;
          throw error;
        });
      }
      return sandboxPromise;
    },

    getWarmSandbox: () => (sandboxEvicted ? null : sandbox),

    invalidateSandbox: async () => {
      const currentWarm = warmRecord;
      const currentSandbox = sandbox;
      const locked = hasWarmLock;
      warmRecord = null;
      sandbox = null;
      hasWarmLock = false;
      syncSession = null;
      sandboxPromise = null;
      if (currentWarm) {
        await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
        if (locked) {
          await releaseWarmSandboxLock(currentWarm.sandboxId, lockToken);
        }
      }
      if (currentSandbox) {
        await currentSandbox.close().catch(() => undefined);
      }
    },

    onCloudFileWrite: async (relPath, data, storagePrefix) => {
      if (!syncSession) return;
      const targetPrefix = storagePrefix ?? input.workspacePrefix;
      await syncSession.mirrorWrite(targetPrefix, relPath, data);
      if (targetPrefix === input.workspacePrefix && shouldInvalidateSkillsForPath(relPath)) {
        await invalidateSkillsIndex(input.userId, input.storage, input.workspacePrefix);
      }
    },

    afterSandboxExec: async () => {
      if (!syncSession) return;
      const pushed = await syncSession.pushAll();
      await invalidateSkillsIfNeeded(Boolean(pushed.skillsChanged));
      if (pushed.warnings.length > 0) {
        console.warn(`${logPrefix} push warnings`, pushed.warnings);
      }
    },

    forceKill,

    cleanup: async () => {
      if (cleanupPromise) return cleanupPromise;
      cleanupPromise = (async () => {
        if (input.registerRunId) {
          unregisterActiveSandbox(input.registerRunId);
        }
        const currentSync = syncSession;
        const currentSandbox = sandbox;
        const currentWarm = warmRecord;
        const locked = hasWarmLock;
        syncSession = null;
        sandbox = null;
        warmRecord = null;
        hasWarmLock = false;
        sandboxPromise = null;

        if (currentSync && !sandboxEvicted) {
          try {
            const finalPush = await currentSync.pushAll();
            const defaultPlan = currentSync.plans.find((p) => p.isDefault);
            await invalidateSkillsIfNeeded(
              Boolean(finalPush.skillsChanged),
              defaultPlan?.storagePrefix,
            );
          } catch (err) {
            console.warn(`${logPrefix} final push failed`, err);
          }
        }
        if (!currentSandbox) {
          if (currentWarm) {
            await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
            if (locked) {
              await releaseWarmSandboxLock(currentWarm.sandboxId, lockToken);
            }
          }
          return;
        }
        if (warmForThisRun && currentWarm && !sandboxEvicted && warmTtlSeconds > 0) {
          try {
            await currentSandbox.renew(targetTimeoutSeconds);
            await parkWarmSandbox(currentWarm, lockToken, warmTtlSeconds);
            await currentSandbox.close().catch(() => undefined);
            return;
          } catch (err) {
            console.warn(`${logPrefix} warm sandbox park failed sandbox=${currentWarm.sandboxId}; tearing down`, err);
          }
        }
        if (currentWarm) {
          await removeWarmSandbox(currentWarm.sandboxId, currentWarm.conversationId);
          if (locked) {
            await releaseWarmSandboxLock(currentWarm.sandboxId, lockToken);
          }
        }
        await currentSandbox.kill().catch(() => undefined);
        await currentSandbox.close().catch(() => undefined);
      })();
      return cleanupPromise;
    },
  };
}
