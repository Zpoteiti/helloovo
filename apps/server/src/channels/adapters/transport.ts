import WebSocket from "ws";
import type {
  ChannelHttpRequest,
  ChannelHttpResponse,
  ChannelHttpTransport,
  ChannelSendResult,
  InboundAttachment,
} from "../types.js";

function combineSignals(
  signal: AbortSignal | undefined,
  timeoutMs: number,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!signal) return timeout;
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any([signal, timeout]);
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) controller.abort(signal.reason);
  else signal.addEventListener("abort", onAbort, { once: true });
  timeout.addEventListener("abort", () => controller.abort(timeout.reason), {
    once: true,
  });
  return controller.signal;
}

export const defaultHttpTransport: ChannelHttpTransport = async (
  request: ChannelHttpRequest,
): Promise<ChannelHttpResponse> => {
  const timeoutMs = request.timeoutMs ?? 20_000;
  const signal = combineSignals(request.signal, timeoutMs);
  const hasBody = request.body !== undefined && request.method !== "GET";
  const response = await fetch(request.url, {
    method: request.method ?? (hasBody ? "POST" : "GET"),
    headers: {
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      ...(request.headers ?? {}),
    },
    body: hasBody
      ? typeof request.body === "string"
        ? request.body
        : JSON.stringify(request.body)
      : undefined,
    signal,
  });
  const text = await response.text();
  let json: unknown;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
  }
  return { status: response.status, json, text };
};

export function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export { asRecord } from "../../lib/value.js";

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return "";
}

export function randomRequestId(prefix = "ovo"): string {
  return `${prefix}-${crypto.randomUUID()}`;
}

export function buildUrlAttachment(
  url: string,
  filename: string,
  contentType = "application/octet-stream",
): InboundAttachment {
  return {
    kind: contentType.startsWith("image/") ? "image" : "file",
    url,
    filename,
    contentType,
  };
}

export async function bestEffortRequest(
  request: ChannelHttpRequest,
  options: { transport?: ChannelHttpTransport } = {},
): Promise<boolean> {
  const transport = options.transport ?? defaultHttpTransport;
  try {
    await transport({ timeoutMs: 5_000, ...request });
    return true;
  } catch {
    return false;
  }
}

export async function sendChannelPost(input: {
  request: ChannelHttpRequest;
  options?: { transport?: ChannelHttpTransport };
  fallbackError: string;
  parseResult: (response: ChannelHttpResponse) => ChannelSendResult;
}): Promise<ChannelSendResult> {
  const transport = input.options?.transport ?? defaultHttpTransport;
  try {
    const response = await transport({
      method: "POST",
      timeoutMs: 15_000,
      ...input.request,
    });
    return input.parseResult(response);
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.name : input.fallbackError,
    };
  }
}

export function closeWsQuietly(ws: WebSocket): void {
  try {
    ws.close();
  } catch {
    // ignore close errors during teardown
  }
}

export async function runChannelWebSocket(opts: {
  url: string;
  signal: AbortSignal;
  onOpen?: (ws: WebSocket) => void;
  onMessage: (
    raw: WebSocket.RawData,
    ws: WebSocket,
    closeAndFinish: () => void,
  ) => void | Promise<void>;
  onCleanup?: () => void;
  cooldownMs?: number;
}): Promise<void> {
  let pending = Promise.resolve();
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      opts.onCleanup?.();
      opts.signal.removeEventListener("abort", onAbort);
      resolve();
    };
    const ws = new WebSocket(opts.url);
    const closeAndFinish = () => {
      closeWsQuietly(ws);
      finish();
    };
    const onAbort = () => closeAndFinish();
    if (opts.signal.aborted) {
      onAbort();
      return;
    }
    opts.signal.addEventListener("abort", onAbort, { once: true });
    if (opts.onOpen) ws.on("open", () => opts.onOpen!(ws));
    // Preserve socket order through receipt commits. A failed commit must not
    // let later frames advance a protocol sequence or acknowledge lost data.
    let failed = false;
    let backlog = 0;
    ws.on("message", raw => {
      if (++backlog === 64) ws.pause();
      pending = pending.then(async () => {
        if (!failed && !opts.signal.aborted) await opts.onMessage(raw, ws, closeAndFinish);
      }).catch(error => {
        failed = true;
        console.warn("[channels] socket receipt failed", error instanceof Error ? error.name : "unknown");
        closeAndFinish();
      }).finally(() => {
        if (--backlog === 32 && ws.isPaused && !settled) ws.resume();
      });
    });
    ws.on("close", finish);
    ws.on("error", closeAndFinish);
  });
  await pending;
  await sleepAbortable(opts.cooldownMs ?? 1_000, opts.signal);
}
