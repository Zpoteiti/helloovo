import { describe, expect, it, vi } from "vitest";
import { McpWebSocketTransport, type WebSocketLike } from "../src/index.js";

function createFakeSocket() {
  const handlers = new Map<string, Set<(...args: any[]) => void>>();
  const sent: string[] = [];
  const socket: WebSocketLike = {
    readyState: 1,
    send: (data) => {
      sent.push(data);
    },
    close: vi.fn(),
    on: (event: string, listener: (...args: any[]) => void) => {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event)!.add(listener);
      return socket;
    },
    off: (event: string, listener: (...args: any[]) => void) => {
      handlers.get(event)?.delete(listener);
      return socket;
    },
  };
  const emit = (event: string, ...args: any[]) => {
    for (const fn of handlers.get(event) ?? []) fn(...args);
  };
  return { socket, sent, emit };
}

describe("McpWebSocketTransport", () => {
  it("filters control frames and forwards JSON-RPC messages", async () => {
    const { socket, sent, emit } = createFakeSocket();
    const received: unknown[] = [];
    const transport = new McpWebSocketTransport(socket, {
      onControlFrame: (frame) =>
        Boolean(frame && typeof frame === "object" && (frame as { type?: unknown }).type === "ping"),
    });
    transport.onmessage = (msg) => received.push(msg);
    await transport.start();

    emit("message", JSON.stringify({ type: "ping" }));
    emit("message", JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }));

    expect(received).toHaveLength(1);
    expect(received[0]).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list" });

    await transport.send({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
    expect(sent).toHaveLength(1);
    expect(JSON.parse(sent[0]!)).toEqual({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
  });
});
