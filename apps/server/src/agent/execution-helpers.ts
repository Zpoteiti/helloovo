import { eq } from "drizzle-orm";
import {
  findProviderPresetForCredential,
  type ProviderKind,
  type ToolResultImage,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { modelEndpoints, providerCredentials, usageLedger } from "../db/schema.js";
import { computeUsageCost, findCatalogEntry, resolveUsageRates } from "../models/catalog.js";
import { listAccessibleWorkspacesForUser } from "../security/access.js";
import { invalidateSkillsIndex, shouldInvalidateSkillsForPath } from "../skills/registry.js";
import type { WorkspaceStorage } from "../storage/index.js";
import { fetchPricingOverride } from "./run-resources.js";
import type { SandboxInstance, SandboxProvider } from "./sandbox.js";
import { registerActiveSandbox, unregisterActiveSandbox } from "./sandbox-registry.js";
import { SandboxSyncSession, resolveSandboxMountPlans } from "./sandbox-sync.js";
import { serializeToolOutputForPersistence } from "./tool-output-persistence.js";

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

export interface ChatModelCapabilities {
  catalogEntry: ReturnType<typeof findCatalogEntry>;
  supportsVision: boolean;
  supportsPdf: boolean;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverride>>;
}

export async function resolveChatModelCapabilities(input: {
  credential: Pick<typeof providerCredentials.$inferSelect, "id" | "provider" | "baseUrl">;
  modelId: string;
  userId: string;
}): Promise<ChatModelCapabilities> {
  const catalogEntry = findCatalogEntry(input.modelId);
  const preset = findProviderPresetForCredential(
    input.credential.provider,
    input.credential.baseUrl,
  );
  const endpointRows = await db
    .select({
      modelId: modelEndpoints.modelId,
      supportsVision: modelEndpoints.supportsVision,
    })
    .from(modelEndpoints)
    .where(eq(modelEndpoints.credentialId, input.credential.id));
  const explicitEndpoint =
    endpointRows.find((row) => row.modelId === input.modelId) ??
    endpointRows.find((row) => row.modelId === "*");
  const supportsVision = resolveVisionSupport({
    isCustom: Boolean(preset?.isCustom),
    catalogSupportsVision: catalogEntry?.supportsVision,
    endpointSupportsVision: explicitEndpoint?.supportsVision,
  });
  const supportsPdf = resolvePdfSupport({
    provider: input.credential.provider,
    isCustom: Boolean(preset?.isCustom),
    supportsVision,
    catalogSupportsPdf: catalogEntry?.supportsPdf,
  });
  const pricingOverride = await fetchPricingOverride(input.modelId, input.userId);
  return { catalogEntry, supportsVision, supportsPdf, pricingOverride };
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
  toolCalls: ReadonlyArray<PersistedStepToolCall>;
  toolResults: ReadonlyArray<PersistedStepToolResult>;
  getToolImages?: (toolCallId: string) => ToolResultImage[] | undefined;
  userId?: string | null;
}): StepMessageItem[] {
  const assistantParts: unknown[] = [];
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
  stepNumber: number;
  provider: string;
  modelId: string;
  triggerSource: string;
  metrics: StepUsageMetrics;
}): Promise<void> {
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
    costUsd: input.metrics.costUsd,
  });
}

export interface ManagedSandbox {
  getSandbox: () => Promise<SandboxInstance>;
  onCloudFileWrite: (relPath: string, data: string | Buffer) => Promise<void>;
  afterSandboxExec: () => Promise<void>;
  cleanup: () => Promise<void>;
}

/**
 * Shared lazy sandbox + bidirectional `SandboxSyncSession` lifecycle used by
 * `runtime.ts`, `subagent-runner.ts`, and `approval-resume.ts` so every cloud
 * execution path pulls/mirrors/pushes workspace files and invalidates skills
 * identically without leaking or leaving stale sandboxes behind.
 */
export function createManagedSandbox(input: {
  userId: string;
  workspaceId: string;
  workspacePrefix: string;
  storage: WorkspaceStorage;
  sandboxProvider: SandboxProvider;
  registerRunId?: string;
  logPrefix?: string;
}): ManagedSandbox {
  const logPrefix = input.logPrefix ?? "[sandbox-sync]";
  let sandbox: SandboxInstance | null = null;
  let sandboxEvicted = false;
  let syncSession: SandboxSyncSession | null = null;
  let sandboxPromise: Promise<SandboxInstance> | null = null;

  const invalidateSkillsIfNeeded = async (skillsChanged: boolean, prefix?: string) => {
    if (!skillsChanged) return;
    const targetPrefix = prefix ?? input.workspacePrefix;
    await invalidateSkillsIndex(input.userId, input.storage, targetPrefix);
  };

  return {
    getSandbox: async () => {
      if (sandbox) return sandbox;
      if (!sandboxPromise) {
        sandboxPromise = (async () => {
          const accessibleWorkspaces = await listAccessibleWorkspacesForUser(input.userId);
          const sandboxPlans = resolveSandboxMountPlans(accessibleWorkspaces);
          const instance = await input.sandboxProvider.create({
            workspaceId: input.workspaceId,
            env: { OVO_WORKSPACE: "/workspace" },
          });
          sandbox = instance;
          if (input.registerRunId) {
            registerActiveSandbox({
              runId: input.registerRunId,
              userId: input.userId,
              mountedWorkspaceIds: new Set(sandboxPlans.map((p) => p.workspaceId)),
              evict: async () => {
                sandboxEvicted = true;
                syncSession = null;
                sandboxPromise = null;
                const current = sandbox;
                sandbox = null;
                if (current) {
                  await current.kill().catch(() => undefined);
                  await current.close().catch(() => undefined);
                }
              },
            });
          }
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

    onCloudFileWrite: async (relPath, data) => {
      if (!syncSession) return;
      await syncSession.mirrorWrite(input.workspacePrefix, relPath, data);
      if (shouldInvalidateSkillsForPath(relPath)) {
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

    cleanup: async () => {
      if (input.registerRunId) {
        unregisterActiveSandbox(input.registerRunId);
      }
      if (syncSession && !sandboxEvicted) {
        try {
          const finalPush = await syncSession.pushAll();
          const defaultPlan = syncSession.plans.find((p) => p.isDefault);
          await invalidateSkillsIfNeeded(
            Boolean(finalPush.skillsChanged),
            defaultPlan?.storagePrefix,
          );
        } catch (err) {
          console.warn(`${logPrefix} final push failed`, err);
        }
      }
      syncSession = null;
      if (!sandbox) {
        sandboxPromise = null;
        return;
      }
      const current = sandbox;
      sandbox = null;
      sandboxPromise = null;
      await current.kill().catch(() => undefined);
      await current.close().catch(() => undefined);
    },
  };
}
