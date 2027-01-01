import { eq } from "drizzle-orm";
import { visibleToolInput } from "../settings/virtual-file.js";
import {
  isCustomModelEndpoint,
  type ConcreteReasoningTier,
  type ProviderKind,
  type ToolResultImage,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import { modelEndpoints, providerCredentials, usageLedger } from "../db/schema.js";
import { computeUsageCost, findCatalogEntry, type UsageCostOverride } from "../models/catalog.js";
import { parseReasoningLevelsJson } from "../models/connection-test.js";
import { isSystemFreeCredentialId, recordSystemFreeTokenUsage } from "../models/system-free.js";
import { fetchPricingOverrideForCredential } from "./run-resources.js";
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

function hasConfiguredCost(override: UsageCostOverride | null | undefined): boolean {
  if (!override) return false;
  return (
    override.inputCostPerMillion != null ||
    override.outputCostPerMillion != null ||
    override.cacheReadCostPerMillion != null ||
    override.cacheWriteCostPerMillion != null
  );
}

function extractEndpointPricing(
  row:
    | {
        inputCostPerMillion?: number | null;
        outputCostPerMillion?: number | null;
        cacheReadCostPerMillion?: number | null;
        cacheWriteCostPerMillion?: number | null;
      }
    | undefined,
): UsageCostOverride | null {
  if (!row) return null;
  const toNum = (v: number | null | undefined) =>
    typeof v === "number" && Number.isFinite(v) ? v : null;
  const candidate: UsageCostOverride = {
    inputCostPerMillion: toNum(row.inputCostPerMillion),
    outputCostPerMillion: toNum(row.outputCostPerMillion),
    cacheReadCostPerMillion: toNum(row.cacheReadCostPerMillion),
    cacheWriteCostPerMillion: toNum(row.cacheWriteCostPerMillion),
  };
  return hasConfiguredCost(candidate) ? candidate : null;
}

export interface ChatModelCapabilities {
  isCustom: boolean;
  catalogEntry: ReturnType<typeof findCatalogEntry>;
  supportsVision: boolean;
  supportsPdf: boolean;
  contextWindow: number | null;
  reasoningLevels: ConcreteReasoningTier[] | null;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverrideForCredential>>;
  endpointPricing: UsageCostOverride | null;
}

export async function resolveChatModelCapabilities(input: {
  credential: Pick<typeof providerCredentials.$inferSelect, "id" | "provider" | "baseUrl"> &
    Partial<Pick<typeof providerCredentials.$inferSelect, "userId" | "orgId" | "label">>;
  modelId: string;
  userId?: string;
}): Promise<ChatModelCapabilities> {
  const isCustom = isCustomModelEndpoint(input.credential.provider, input.credential.baseUrl);
  const catalogEntry = isCustom ? undefined : findCatalogEntry(input.modelId);
  const endpointRows = await db
    .select({
      modelId: modelEndpoints.modelId,
      supportsVision: modelEndpoints.supportsVision,
      contextWindow: modelEndpoints.contextWindow,
      reasoningLevelsJson: modelEndpoints.reasoningLevelsJson,
      inputCostPerMillion: modelEndpoints.inputCostPerMillion,
      outputCostPerMillion: modelEndpoints.outputCostPerMillion,
      cacheReadCostPerMillion: modelEndpoints.cacheReadCostPerMillion,
      cacheWriteCostPerMillion: modelEndpoints.cacheWriteCostPerMillion,
      customPricingUpdatedAt: modelEndpoints.customPricingUpdatedAt,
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
  const endpointPricing = isCustom ? extractEndpointPricing(exactEndpoint) : null;
  const hasExplicitEndpointPricing =
    isCustom && (endpointPricing !== null || exactEndpoint?.customPricingUpdatedAt != null);
  const pricingOverride = hasExplicitEndpointPricing
    ? null
    : await fetchPricingOverrideForCredential(input.credential, input.modelId);
  return {
    isCustom,
    catalogEntry,
    supportsVision,
    supportsPdf,
    contextWindow,
    reasoningLevels,
    pricingOverride,
    endpointPricing,
  };
}

export function computeStepUsageCost(input: {
  modelId: string;
  isCustom?: boolean;
  catalogEntry: ReturnType<typeof findCatalogEntry> | null;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverrideForCredential>>;
  endpointPricing?: UsageCostOverride | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}): number {
  const pricing = input.isCustom || (input.catalogEntry === undefined && input.isCustom !== false)
    ? null : input.catalogEntry;
  const override = hasConfiguredCost(input.pricingOverride)
    ? input.pricingOverride
    : (input.endpointPricing ?? input.pricingOverride ?? null);
  return computeUsageCost({
    modelId: input.modelId,
    pricing,
    override,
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
      input: visibleToolInput(tc.toolName, tc.input) ?? {},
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
  isCustom?: boolean;
  catalogEntry: ReturnType<typeof findCatalogEntry> | null;
  pricingOverride: Awaited<ReturnType<typeof fetchPricingOverrideForCredential>>;
  endpointPricing?: UsageCostOverride | null;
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
    isCustom: input.isCustom,
    catalogEntry: input.catalogEntry,
    pricingOverride: input.pricingOverride,
    endpointPricing: input.endpointPricing,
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
      input.credentialId,
      input.step.model.modelId,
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

export { createManagedSandbox, isSandboxNotFoundError, type ManagedSandbox } from "./managed-sandbox.js";
