import { AsyncLocalStorage } from "node:async_hooks";
import {
  ROOT_CONTEXT,
  SpanStatusCode,
  context as otelContext,
  trace as otelTrace,
  type Context,
} from "@opentelemetry/api";
import { resourceFromAttributes } from "@opentelemetry/resources";
import { NodeSDK } from "@opentelemetry/sdk-node";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseVercelAiSdkIntegration } from "@langfuse/vercel-ai-sdk";
import { propagateAttributes } from "@langfuse/tracing";
import { registerTelemetry } from "ai";
import { config } from "../config.js";

const telemetryConsentStore = new AsyncLocalStorage<boolean>();
const traceModelAliasStore = new AsyncLocalStorage<string | undefined>();

const MODEL_ATTRIBUTE_KEYS = [
  "gen_ai.response.model",
  "gen_ai.request.model",
  "langfuse.observation.model.name",
  "ai.model.id",
  "ai.response.model",
] as const;

const SENSITIVE_KEY_PATTERN =
  /^(api[-_]?key|authorization|proxy-authorization|cookie|set-cookie|password|passwd|secret|client[-_]?secret|access[-_]?token|refresh[-_]?token|id[-_]?token|private[-_]?key|x-api-key|open-sandbox-api-key|x-amz-signature)$/i;

const MAX_MASK_DEPTH = 12;

export function maskSensitiveString(value: string): string {
  return value
    .replace(/(sk-lf-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1***")
    .replace(/(pk-lf-[A-Za-z0-9_-]{6})[A-Za-z0-9_-]+/g, "$1***")
    .replace(/(sk-(?!lf-)[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1***")
    .replace(/(ovo_[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1***")
    .replace(/(AIza[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1***")
    .replace(/((?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{8})[A-Za-z0-9]+/g, "$1***")
    .replace(/(github_pat_[A-Za-z0-9_]{8})[A-Za-z0-9_]+/g, "$1***")
    .replace(/(xox[baprs]-[A-Za-z0-9-]{8})[A-Za-z0-9-]+/g, "$1***")
    .replace(/\b(AKIA[0-9A-Z]{4})[0-9A-Z]{12}\b/g, "$1***")
    .replace(/((?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***")
    .replace(
      /([?&](?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|password|secret|x-amz-signature|x-amz-credential|x-amz-security-token)=)[^&\s"'<>]+/gi,
      "$1***",
    );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function maskLangfuseData(
  data: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (typeof data === "string") {
    return maskSensitiveString(data);
  }
  if (depth >= MAX_MASK_DEPTH || typeof data !== "object" || data === null) {
    return data;
  }
  if (seen.has(data)) {
    return data;
  }
  seen.add(data);
  if (Array.isArray(data)) {
    return data.map((item) => maskLangfuseData(item, seen, depth + 1));
  }
  if (!isPlainObject(data)) {
    return data;
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = maskLangfuseData(value, seen, depth + 1);
    }
  }
  return out;
}

/**
 * Strict default-deny span processor gate: spans are only forwarded to Langfuse
 * when started inside a context explicitly opted in via `withLangfuseTrace({ optIn: true })`.
 * Also masks upstream model IDs when a trace declares a `modelAlias` (e.g. `OvO Free`).
 */
export class ConsentGatedSpanProcessor implements SpanProcessor {
  private readonly optedInSpanIds = new Set<string>();
  private readonly spanModelAliases = new Map<string, string>();

  constructor(private readonly delegate: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    const parentSpanId = span.parentSpanContext?.spanId;
    const optedIn =
      telemetryConsentStore.getStore() === true ||
      Boolean(parentSpanId && this.optedInSpanIds.has(parentSpanId));
    if (!optedIn) return;
    const spanId = span.spanContext().spanId;
    this.optedInSpanIds.add(spanId);
    const alias =
      traceModelAliasStore.getStore() ??
      (parentSpanId ? this.spanModelAliases.get(parentSpanId) : undefined);
    if (alias) {
      this.spanModelAliases.set(spanId, alias);
    }
    this.delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    const spanId = span.spanContext().spanId;
    if (!this.optedInSpanIds.delete(spanId)) return;
    const alias = this.spanModelAliases.get(spanId);
    this.spanModelAliases.delete(spanId);
    if (alias) {
      const attrs = (span as unknown as { attributes?: Record<string, unknown> }).attributes;
      if (attrs && typeof attrs === "object") {
        for (const key of MODEL_ATTRIBUTE_KEYS) {
          if (typeof attrs[key] === "string" && attrs[key] !== alias) {
            attrs[key] = alias;
          }
        }
      }
    }
    this.delegate.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    this.optedInSpanIds.clear();
    this.spanModelAliases.clear();
    return this.delegate.shutdown();
  }
}

export function withTelemetryConsentContext<T>(
  optIn: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  return telemetryConsentStore.run(optIn, fn);
}

export function withTraceModelAliasContext<T>(
  modelAlias: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return traceModelAliasStore.run(modelAlias, fn);
}

/**
 * Run `fn` detached from any active OpenTelemetry span context so queued jobs
 * (e.g. `setImmediate` wakeups) never attach onto a parent run's trace.
 */
export function runWithDetachedOtelContext<T>(fn: () => T): T {
  return otelContext.with(ROOT_CONTEXT, fn);
}

let sdk: NodeSDK | null = null;
let initialized = false;
let enabled = false;

export function initLangfuse(): boolean {
  if (initialized) return enabled;
  initialized = true;
  const cfg = config.langfuse;
  if (!cfg) {
    enabled = false;
    return false;
  }
  try {
    const processor = new LangfuseSpanProcessor({
      publicKey: cfg.publicKey,
      secretKey: cfg.secretKey,
      baseUrl: cfg.baseUrl,
      environment: cfg.environment,
      mask: ({ data }) => maskLangfuseData(data),
    });
    sdk = new NodeSDK({
      resource: resourceFromAttributes({
        "service.name": "helloovo-server",
        ...(cfg.environment ? { "deployment.environment.name": cfg.environment } : {}),
      }),
      spanProcessors: [new ConsentGatedSpanProcessor(processor)],
    });
    sdk.start();
    registerTelemetry(new LangfuseVercelAiSdkIntegration());
    enabled = true;
  } catch (error) {
    console.warn("[langfuse] disabled after init failure:", error);
    enabled = false;
  }
  return enabled;
}

export interface TraceContext {
  userId?: string;
  sessionId?: string;
  traceName?: string;
  tags?: string[];
  environment?: string;
  /** Rewrite provider/response model attributes to this alias on all spans in the trace. */
  modelAlias?: string;
  /**
   * Detach from any active parent OTel span so this call starts its own root trace.
   * Defaults to `true` so independent runs never merge via inherited AsyncLocalStorage.
   */
  detachContext?: boolean;
  /** Must be explicitly true for the user's run spans to export to Langfuse. */
  optIn?: boolean;
}

export async function withLangfuseTrace<T>(
  ctx: TraceContext,
  fn: () => Promise<T>,
): Promise<T> {
  const detach = ctx.detachContext !== false;
  const runBody = () => {
    if (!enabled || ctx.optIn !== true) {
      return withTelemetryConsentContext(false, () =>
        traceModelAliasStore.run(undefined, fn),
      );
    }
    const environment = ctx.environment ?? config.langfuse?.environment;
    return withTelemetryConsentContext(true, () =>
      traceModelAliasStore.run(ctx.modelAlias, () =>
        propagateAttributes(
          {
            userId: ctx.userId,
            sessionId: ctx.sessionId,
            traceName: ctx.traceName,
            tags: ctx.tags,
            environment,
          },
          fn,
        ),
      ),
    );
  };
  return detach ? otelContext.with(ROOT_CONTEXT, runBody) : runBody();
}

/**
 * Emit a standalone error span for pre-loop failures (e.g. `free_model_busy`)
 * so rejected runs remain visible in Langfuse when the user opted in.
 */
export async function recordLangfuseErrorSpan(
  ctx: TraceContext,
  error: { code: string; message: string },
): Promise<void> {
  if (!enabled || ctx.optIn !== true) return;
  await withLangfuseTrace(ctx, async () => {
    const tracer = otelTrace.getTracer("helloovo-server");
    const span = tracer.startSpan(ctx.traceName ?? `error:${error.code}`, {
      attributes: {
        "langfuse.observation.type": "span",
        "langfuse.observation.level": "ERROR",
        "langfuse.observation.status_message": maskSensitiveString(
          `${error.code}: ${error.message}`,
        ),
        "helloovo.error.code": error.code,
      },
    });
    span.setStatus({
      code: SpanStatusCode.ERROR,
      message: maskSensitiveString(`${error.code}: ${error.message}`),
    });
    span.end();
  }).catch(() => undefined);
}

/**
 * Emit a trace span wrapping a standalone operation (such as manual `/compact`)
 * when the user opted in to telemetry.
 */
export async function withLangfuseOperationSpan<T>(
  ctx: TraceContext,
  operationName: string,
  attributes: Record<string, string | number | boolean>,
  fn: () => Promise<T>,
): Promise<T> {
  if (!enabled || ctx.optIn !== true) {
    return withLangfuseTrace({ ...ctx, optIn: false }, fn);
  }
  return withLangfuseTrace(ctx, async () => {
    const tracer = otelTrace.getTracer("helloovo-server");
    const span = tracer.startSpan(operationName, { attributes });
    try {
      const result = await otelContext.with(
        otelTrace.setSpan(otelContext.active(), span),
        fn,
      );
      span.setStatus({ code: SpanStatusCode.OK });
      return result;
    } catch (error) {
      const msg = maskSensitiveString(
        error instanceof Error ? error.message : String(error),
      );
      span.setStatus({ code: SpanStatusCode.ERROR, message: msg });
      span.setAttribute("langfuse.observation.level", "ERROR");
      span.setAttribute("langfuse.observation.status_message", msg);
      throw error;
    } finally {
      span.end();
    }
  });
}

export async function shutdownLangfuse(): Promise<void> {
  if (!sdk) return;
  try {
    await sdk.shutdown();
  } catch (error) {
    console.warn("[langfuse] shutdown error:", error);
  } finally {
    sdk = null;
    enabled = false;
  }
}
