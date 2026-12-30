import { afterEach, describe, expect, it, vi } from "vitest";
import { applyLiveRunEvent, createInitialLiveRun } from "../src/components/chat/messageSegments";
import { followRun, streamRun } from "../src/lib/sse";
import type { RunStreamEvent } from "../src/lib/types";

it("resolves only the matching approval, leaving the other tool and question pending", () => {
  let state = createInitialLiveRun("r");
  for (const id of ["a", "b"]) {
    state = applyLiveRunEvent(state, {
      type: "approval_required", toolName: "exec", toolCallId: "call-" + id, approvalId: id,
    });
  }
  state = applyLiveRunEvent(state, {
    type: "ask_question_requested", questionId: "ask", questions: [], toolCallId: "question",
  });
  const resolve = (approvalId: string, status: string) =>
    applyLiveRunEvent(state, { type: "approval_resolved", approvalId, status });
  expect(resolve("unknown", "approved")).toEqual(state);
  state = resolve("b", "rejected");
  expect(state.toolCalls.map(c => c.status)).toEqual(["pending_approval", "error", "pending_approval"]);
  expect(resolve("b", "approved")).toEqual(state);
  state = resolve("a", "approved");
  expect(state.toolCalls.map(c => c.status)).toEqual(["running", "error", "pending_approval"]);
  const rendered = state.segments.flatMap(s => s.kind === "work" ? s.steps.flatMap(step => step.toolCalls) : []);
  expect(rendered.map(c => c.status)).toEqual(["running", "error"]);
});

describe("run stream delivery", () => {
  afterEach(() => vi.unstubAllGlobals());
  function response(...parts: string[]) {
    const bytes = new TextEncoder().encode(parts.join(""));
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(body)));
  }
  const delta = (seq: number, runId = "r") => ({ seq, runId, type: "text_delta", text: "猫" });
  const frame = (value: unknown) => "data: " + JSON.stringify(value) + "\r\n\r\n";

  it("decodes fragmented UTF-8, multiline data, comments, and a final frame lacking a blank line", async () => {
    response(": connected\r\n\r\ndata: {bad json}\n\n", frame(delta(1)), 'data: {"runId":"r",\r\ndata: "seq":2,"type":"done","status":"completed"}');
    const seen: RunStreamEvent[] = [];
    await streamRun("r", 0, event => seen.push(event));
    expect(seen).toEqual([delta(1), { runId: "r", seq: 2, type: "done", status: "completed" }]);
  });

  it("ignores a replayed prefix, duplicates, unrelated runs and bytes after completion", async () => {
    const done = { runId: "r", seq: 3, type: "done", status: "completed" };
    response(...[delta(1), delta(2, "old"), delta(2), delta(2), done, delta(4)].map(frame));
    const seen: RunStreamEvent[] = [];
    await streamRun("r", 1, event => seen.push(event));
    expect(seen).toEqual([delta(2), done]);
  });

  it("drops already buffered events when changing conversations mid-frame", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(frame(delta(1)) + frame(delta(2)))));
    const seen: RunStreamEvent[] = [];
    await streamRun("r", 0, event => {
      seen.push(event);
      controller.abort();
    }, controller.signal);
    expect(seen).toEqual([delta(1)]);
  });

  it("does not mask consumer exceptions as malformed data", async () => {
    response(frame(delta(1)));
    await expect(streamRun("r", 0, () => { throw new Error("handler failed"); })).rejects.toThrow("handler failed");
  });

  it("keeps the HTTP error at the reconnect cursor", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "Offline" } }, { status: 503 })));
    const receive = vi.fn();
    await streamRun("r", 7, receive);
    expect(receive).toHaveBeenCalledExactlyOnceWith({ runId: "r", type: "error", seq: 7, code: "http_503", message: "Offline" });
  });

  it("reconnects from the last delivered sequence without replaying earlier text", async () => {
    const done = { runId: "r", seq: 3, type: "done", status: "completed" };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(frame(delta(1))))
      .mockResolvedValueOnce(new Response([delta(1), delta(2), done].map(frame).join("")));
    vi.stubGlobal("fetch", fetch);
    const seen: RunStreamEvent[] = [];
    await followRun("r", 0, event => seen.push(event), new AbortController().signal);
    expect(seen).toEqual([delta(1), delta(2), done]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/runs/r/stream?after_seq=0", "/api/runs/r/stream?after_seq=1",
    ]);
  });

  it("stops after a structured API error even if the code lacks an HTTP prefix", async () => {
    const error = { code: "not_found", message: "Gone" };
    const fetch = vi.fn().mockResolvedValue(Response.json({ error }, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    const receive = vi.fn();
    await followRun("r", 7, receive, new AbortController().signal);
    expect(fetch).toHaveBeenCalledOnce();
    expect(receive).toHaveBeenCalledExactlyOnceWith({ runId: "r", type: "error", seq: 7, ...error });
  });

  it("does not reconnect on a consumer failure or a conversation switch", async () => {
    response(frame(delta(1)));
    await expect(followRun("r", 0, () => { throw new Error("consumer"); }, new AbortController().signal))
      .rejects.toThrow("consumer");
    expect(fetch).toHaveBeenCalledOnce();
    const controller = new AbortController();
    response(frame(delta(1)));
    await followRun("r", 0, () => controller.abort(), controller.signal);
    expect(fetch).toHaveBeenCalledOnce();
  });
});
