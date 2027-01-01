import { createParser } from "eventsource-parser";
import type { RunStreamEvent } from "./types";

export async function streamRun(
  runId: string,
  afterSeq: number,
  onEvent: (event: RunStreamEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch(
    `/api/runs/${encodeURIComponent(runId)}/stream?after_seq=${encodeURIComponent(String(afterSeq))}`,
    {
      credentials: "include",
      headers: { Accept: "text/event-stream" },
      signal,
    },
  );
  if (signal?.aborted) return;
  if (!res.ok || !res.body) {
    let message = `Stream failed (${res.status})`;
    let code = `http_${res.status}`;
    try {
      const data = (await res.json()) as { error?: { code?: string; message?: string } };
      if (data.error?.message) message = data.error.message;
      if (data.error?.code) code = data.error.code;
    } catch (error) {
      if (signal?.aborted) return;
      console.warn("Cannot decode stream error response", res.status, error instanceof Error ? error.name : typeof error);
    }
    if (!signal?.aborted) onEvent({ seq: afterSeq, runId, type: "error", code, message });
    return;
  }

  let cursor = afterSeq;
  let ended = false;
  const parser = createParser({
    onEvent({ data }) {
      if (ended || signal?.aborted || !data || data.trim() === "[DONE]") return;
      let event: RunStreamEvent;
      try {
        event = JSON.parse(data);
      } catch (error) {
        console.warn("Malformed run event", runId, error instanceof Error ? error.name : typeof error);
        return;
      }
      if (event?.runId !== runId || !Number.isSafeInteger(event.seq) || event.seq <= cursor || !event.type) return;
      cursor = event.seq;
      ended = event.type === "done";
      onEvent(event);
    },
  });

  try {
    await res.body.pipeThrough(new TextDecoderStream()).pipeTo(new WritableStream({
      write: chunk => parser.feed(chunk),
      // Accept a complete JSON frame even if the server closes before the blank line.
      close: () => parser.feed("\n\n"),
    }), { signal });
  } catch (error) {
    if (!signal?.aborted) throw error;
  }
}

const STREAM_RETRY_DELAYS_MS = [400, 800, 1500, 2500, 4000] as const;

function waitWithSignal(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Reconnect both chat surfaces from the last consumed frame, never replaying its prefix. */
export async function followRun(
  runId: string,
  afterSeq: number,
  onEvent: (event: RunStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  let cursor = afterSeq;
  let terminal = false;
  for (let attempt = 0; !signal.aborted; attempt++) {
    let failure: unknown;
    let inHandler = false;
    try {
      await streamRun(runId, cursor, (event) => {
        // A non-SSE HTTP error has the request cursor, including structured API errors.
        terminal = event.type === "done" || (event.type === "error" && event.seq === cursor);
        inHandler = true;
        onEvent(event);
        inHandler = false;
        cursor = event.seq;
      }, signal);
    } catch (error) {
      if (inHandler) throw error;
      if (signal.aborted) return;
      failure = error;
    }
    if (terminal || signal.aborted) return;
    const delay = STREAM_RETRY_DELAYS_MS[attempt];
    if (delay === undefined) throw failure ?? new Error("Stream disconnected");
    if (!await waitWithSignal(delay, signal)) return;
  }
}
