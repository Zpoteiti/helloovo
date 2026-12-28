import { AsyncLocalStorage } from "node:async_hooks";
import type { Context } from "@opentelemetry/api";
import { NodeSDK } from "@opentelemetry/sdk-node";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace-base";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseVercelAiSdkIntegration } from "@langfuse/vercel-ai-sdk";
import { propagateAttributes } from "@langfuse/tracing";
import { registerTelemetry } from "ai";
import { config } from "../config.js";

const telemetryConsentStore = new AsyncLocalStorage<boolean>();

/**
 * Strict default-deny span processor gate: spans are only forwarded to Langfuse
 * when started inside a context explicitly opted in via `withLangfuseTrace({ optIn: true })`.
 */
export class ConsentGatedSpanProcessor implements SpanProcessor {
  private readonly optedInSpanIds = new Set<string>();

  constructor(private readonly delegate: SpanProcessor) {}

  onStart(span: Span, parentContext: Context): void {
    const parentSpanId = span.parentSpanContext?.spanId;
    const optedIn =
      telemetryConsentStore.getStore() === true ||
      Boolean(parentSpanId && this.optedInSpanIds.has(parentSpanId));
    if (!optedIn) return;
    this.optedInSpanIds.add(span.spanContext().spanId);
    this.delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    const spanId = span.spanContext().spanId;
    if (!this.optedInSpanIds.delete(spanId)) return;
    this.delegate.onEnd(span);
  }

  forceFlush(): Promise<void> {
    return this.delegate.forceFlush();
  }

  shutdown(): Promise<void> {
    this.optedInSpanIds.clear();
    return this.delegate.shutdown();
  }
}

export function withTelemetryConsentContext<T>(
  optIn: boolean,
  fn: () => Promise<T>,
): Promise<T> {
  return telemetryConsentStore.run(optIn, fn);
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
      mask: ({ data }) => {
        if (typeof data === "string") {
          return data
            .replace(/(sk-[A-Za-z0-9_-]{8})[A-Za-z0-9_-]+/g, "$1***")
            .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, "$1***");
        }
        return data;
      },
    });
    sdk = new NodeSDK({ spanProcessors: [new ConsentGatedSpanProcessor(processor)] });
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
  /** Must be explicitly true for the user's run spans to export to Langfuse. */
  optIn?: boolean;
}

export async function withLangfuseTrace<T>(
  ctx: TraceContext,
  fn: () => Promise<T>,
): Promise<T> {
  if (!enabled || ctx.optIn !== true) {
    return withTelemetryConsentContext(false, fn);
  }
  const environment = ctx.environment ?? config.langfuse?.environment;
  return withTelemetryConsentContext(true, () =>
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
  );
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
