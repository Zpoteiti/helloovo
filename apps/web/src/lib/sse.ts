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
