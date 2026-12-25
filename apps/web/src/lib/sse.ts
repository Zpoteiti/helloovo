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
  if (!res.ok || !res.body) {
    let message = `Stream failed (${res.status})`;
    let code = `http_${res.status}`;
    try {
      const data = (await res.json()) as { error?: { code?: string; message?: string } };
      if (data.error?.message) message = data.error.message;
      if (data.error?.code) code = data.error.code;
    } catch {
      // Ignore.
    }
    const errorEvent = {
      seq: afterSeq,
      runId,
      type: "error",
      code,
      message,
    } as RunStreamEvent;
    onEvent(errorEvent);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let dataLines: string[] = [];

  const dispatch = () => {
    if (dataLines.length === 0) return;
    const raw = dataLines.join("\n").trim();
    dataLines = [];
    if (!raw || raw === "[DONE]") return;
    try {
      const parsed = JSON.parse(raw) as RunStreamEvent;
      if (parsed && typeof parsed === "object" && "type" in parsed) {
        onEvent(parsed);
      }
    } catch {
      // Ignore malformed frames.
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex = buffer.indexOf("\n");
      while (newlineIndex !== -1) {
        let line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          dispatch();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).replace(/^ /, ""));
        }
        newlineIndex = buffer.indexOf("\n");
      }
    }
    if (buffer.trim()) {
      const line = buffer.trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    dispatch();
  } catch (error) {
    if ((error as Error).name === "AbortError") return;
    throw error;
  }
}

export function getSseErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Stream disconnected";
}
