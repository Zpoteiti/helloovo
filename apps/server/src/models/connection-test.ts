import {
  ConcreteReasoningTierSchema,
  type ConcreteReasoningTier,
  type DiscoveredModel,
  type TestConnectionInput,
} from "@helloovo/shared";
import { safeFetch } from "../lib/safe-fetch.js";

export interface TestConnectionResult {
  ok: boolean;
  latencyMs: number;
  message: string;
  models?: DiscoveredModel[];
}

const MAX_DISCOVERED_MODELS = 500;

function positiveInt(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  const n = Math.floor(value);
  return n > 0 && n <= 10_000_000 ? n : null;
}

function pickFirstPositiveInt(
  obj: Record<string, unknown>,
  keys: readonly string[],
): number | null {
  for (const key of keys) {
    const val = positiveInt(obj[key]);
    if (val !== null) return val;
  }
  return null;
}

function extractStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function parseReasoningLevels(obj: Record<string, unknown>): ConcreteReasoningTier[] | null {
  const raw = Array.isArray(obj.reasoning_effort_levels)
    ? obj.reasoning_effort_levels
    : Array.isArray(obj.supported_reasoning_efforts)
      ? obj.supported_reasoning_efforts
      : null;
  if (!raw) return null;
  const out: ConcreteReasoningTier[] = [];
  const seen = new Set<ConcreteReasoningTier>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const parsed = ConcreteReasoningTierSchema.safeParse(item.trim().toLowerCase());
    if (parsed.success && !seen.has(parsed.data)) {
      seen.add(parsed.data);
      out.push(parsed.data);
    }
  }
  return out.length > 0 ? out : null;
}

export function parseDiscoveredModels(
  payload: unknown,
  provider: TestConnectionInput["provider"],
): DiscoveredModel[] {
  let rawItems: unknown[] = [];
  if (Array.isArray(payload)) {
    rawItems = payload;
  } else if (payload && typeof payload === "object") {
    const rec = payload as Record<string, unknown>;
    if (Array.isArray(rec.data)) rawItems = rec.data;
    else if (Array.isArray(rec.models)) rawItems = rec.models;
  }
  const seen = new Set<string>();
  const models: DiscoveredModel[] = [];
  for (const item of rawItems) {
    if (models.length >= MAX_DISCOVERED_MODELS) break;
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    let id = "";
    if (typeof obj.id === "string" && obj.id.trim()) {
      id = obj.id.trim();
    } else if (typeof obj.name === "string" && obj.name.trim()) {
      id = obj.name.trim();
      if (provider === "google" && id.startsWith("models/")) {
        id = id.slice("models/".length);
      }
    }
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);

    const contextWindow = pickFirstPositiveInt(obj, [
      "context_length",
      "max_context_length",
      "max_model_len",
      "context_window",
      "max_input_tokens",
      "input_token_limit",
    ]);

    const arch =
      obj.architecture && typeof obj.architecture === "object"
        ? (obj.architecture as Record<string, unknown>)
        : null;
    const modalities =
      obj.modalities && typeof obj.modalities === "object"
        ? (obj.modalities as Record<string, unknown>)
        : null;
    const archInput = arch ? extractStringArray(arch.input_modalities) : [];
    const modInput = modalities ? extractStringArray(modalities.input) : [];
    const hasExplicitImage =
      archInput.some((m) => m.toLowerCase() === "image") ||
      modInput.some((m) => m.toLowerCase() === "image") ||
      obj.supports_vision === true;
    const hasExplicitNoImage =
      (archInput.length > 0 || modInput.length > 0 || obj.supports_vision === false) &&
      !hasExplicitImage;

    const reasoningLevels = parseReasoningLevels(obj);
    const supportedParams = extractStringArray(obj.supported_parameters).map((p) =>
      p.toLowerCase(),
    );
    const supportsReasoning =
      supportedParams.includes("reasoning") ||
      supportedParams.includes("include_reasoning") ||
      obj.supports_reasoning === true ||
      Boolean(reasoningLevels && reasoningLevels.length > 0);

    const entry: DiscoveredModel = { id };
    if (hasExplicitImage) entry.supportsVision = true;
    else if (hasExplicitNoImage) entry.supportsVision = false;
    if (contextWindow !== null) entry.contextWindow = contextWindow;
    if (reasoningLevels) entry.reasoningLevels = reasoningLevels;
    if (supportsReasoning) entry.supportsReasoning = true;
    models.push(entry);
  }
  return models;
}

export function parseReasoningLevelsJson(
  raw: string | null | undefined,
): ConcreteReasoningTier[] | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const out: ConcreteReasoningTier[] = [];
  const seen = new Set<ConcreteReasoningTier>();
  for (const item of parsed) {
    if (typeof item !== "string") continue;
    const res = ConcreteReasoningTierSchema.safeParse(item.trim().toLowerCase());
    if (res.success && !seen.has(res.data)) {
      seen.add(res.data);
      out.push(res.data);
    }
  }
  return out.length > 0 ? out : null;
}

export function serializeReasoningLevelsJson(
  levels: readonly ConcreteReasoningTier[] | null | undefined,
): string | null {
  if (!levels || levels.length === 0) return null;
  const deduped = Array.from(new Set(levels));
  return deduped.length > 0 ? JSON.stringify(deduped) : null;
}

function defaultBaseUrl(input: TestConnectionInput): string | null {
  if (input.baseUrl?.trim()) return input.baseUrl.trim().replace(/\/$/, "");
  switch (input.provider) {
    case "openai":
      return "https://api.openai.com/v1";
    case "anthropic":
      return "https://api.anthropic.com/v1";
    case "google":
      return "https://generativelanguage.googleapis.com/v1beta";
    case "openai_compatible":
      return null;
  }
}

/**
 * Pure connectivity check: never saves, clears, or mutates any database state.
 */
export async function testModelConnection(
  input: TestConnectionInput,
): Promise<TestConnectionResult> {
  const started = Date.now();
  const baseUrl = defaultBaseUrl(input);
  if (!baseUrl) {
    return {
      ok: false,
      latencyMs: 0,
      message: "A base URL is required for OpenAI-compatible providers",
    };
  }
  const url = new URL(`${baseUrl}/models`);
  const headers: Record<string, string> = { accept: "application/json" };
  if (input.provider === "anthropic") {
    headers["x-api-key"] = input.apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (input.provider === "google") {
    url.searchParams.set("key", input.apiKey);
  } else {
    headers.authorization = `Bearer ${input.apiKey}`;
  }
  try {
    const response = await safeFetch(url, {
      method: "GET",
      headers,
      timeoutMs: 8_000,
    });
    const latencyMs = Date.now() - started;
    if (response.ok) {
      let models: DiscoveredModel[] | undefined;
      try {
        const json = await response.json();
        const parsed = parseDiscoveredModels(json, input.provider);
        if (parsed.length > 0) models = parsed;
      } catch {
        // Non-JSON or empty body still counts as connected.
      }
      return {
        ok: true,
        latencyMs,
        message: `Connected to ${input.provider} (${input.capability})`,
        ...(models ? { models } : {}),
      };
    }
    const body = await response.text().catch(() => "");
    return {
      ok: false,
      latencyMs,
      message: `Provider returned ${response.status}${body ? `: ${body.slice(0, 160)}` : ""}`,
    };
  } catch (error) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: error instanceof Error ? error.message : "Connection failed",
    };
  }
}
