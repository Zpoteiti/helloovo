import { NodeSDK } from "@opentelemetry/sdk-node";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { LangfuseVercelAiSdkIntegration } from "@langfuse/vercel-ai-sdk";
import { propagateAttributes } from "@langfuse/tracing";
import { registerTelemetry } from "ai";
import { config } from "../config.js";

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
    sdk = new NodeSDK({ spanProcessors: [processor] });
    sdk.start();
    registerTelemetry(new LangfuseVercelAiSdkIntegration());
    enabled = true;
  } catch (error) {
    console.warn("[langfuse] disabled after init failure:", error);
    enabled = false;
  }
  return enabled;
}

export function isLangfuseEnabled(): boolean {
  return enabled;
}

export interface TraceContext {
  userId?: string;
  sessionId?: string;
  traceName?: string;
  tags?: string[];
  environment?: string;
}

export async function withLangfuseTrace<T>(
  ctx: TraceContext,
  fn: () => Promise<T>,
): Promise<T> {
  if (!enabled) return fn();
  const environment = ctx.environment ?? config.langfuse?.environment;
  return propagateAttributes(
    {
      userId: ctx.userId,
      sessionId: ctx.sessionId,
      traceName: ctx.traceName,
      tags: ctx.tags,
      environment,
    },
    fn,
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
