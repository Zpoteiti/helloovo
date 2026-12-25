import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import { JSONRPCMessageSchema, type JSONRPCMessage, type MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js";

/**
 * Minimal Node `ws` compatible interface so server and daemon share one transport
 * without forcing a duplicate `ws` instance or exposing any URL token params.
 */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(event: "message", listener: (data: Buffer | string | ArrayBuffer | Buffer[]) => void): unknown;
  on(event: "close", listener: (code: number, reason: Buffer) => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  off?(event: string, listener: (...args: any[]) => void): unknown;
}

const WS_OPEN = 1;

export interface McpWebSocketTransportOptions {
  /**
   * Optional JSON frame envelope filter. Return `true` if a non-MCP control frame
   * (such as handshake/ping) was handled and should not be parsed as JSON-RPC.
   */
  onControlFrame?: (frame: unknown) => boolean;
  /** Optional prefix envelope key when multiplexing MCP over a single WSS socket. */
  envelopeType?: string;
}

/**
 * Reverse MCP-over-WSS transport: wraps an already-authenticated outbound WebSocket
 * (daemon -> server) as a standard MCP `Transport` speaking JSON-RPC 2.0.
 */
export class McpWebSocketTransport implements Transport {
  private started = false;
  private closed = false;
  private readonly socket: WebSocketLike;
  private readonly opts: McpWebSocketTransportOptions;

  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: <T extends JSONRPCMessage>(message: T, extra?: MessageExtraInfo) => void;
  sessionId?: string;

  constructor(socket: WebSocketLike, opts: McpWebSocketTransportOptions = {}) {
    this.socket = socket;
    this.opts = opts;
  }

  private readonly handleMessage = (raw: Buffer | string | ArrayBuffer | Buffer[]) => {
    if (this.closed) return;
    try {
      const text =
        typeof raw === "string"
          ? raw
          : Buffer.isBuffer(raw)
            ? raw.toString("utf8")
            : Array.isArray(raw)
              ? Buffer.concat(raw).toString("utf8")
              : Buffer.from(raw).toString("utf8");

      const parsed: unknown = JSON.parse(text);
      if (this.opts.onControlFrame?.(parsed)) return;

      const payload =
        this.opts.envelopeType &&
        typeof parsed === "object" &&
        parsed !== null &&
        "type" in parsed &&
        (parsed as Record<string, unknown>).type === this.opts.envelopeType &&
        "message" in parsed
          ? (parsed as Record<string, unknown>).message
          : parsed;

      const msg = JSONRPCMessageSchema.parse(payload);
      this.onmessage?.(msg);
    } catch (err) {
      this.onerror?.(err instanceof Error ? err : new Error(String(err)));
    }
  };

  private readonly handleClose = () => {
    if (this.closed) return;
    this.closed = true;
    this.onclose?.();
  };

  private readonly handleError = (err: Error) => {
    this.onerror?.(err instanceof Error ? err : new Error(String(err)));
  };

  async start(): Promise<void> {
    if (this.started) {
      throw new Error("McpWebSocketTransport already started");
    }
    this.started = true;
    this.socket.on("message", this.handleMessage);
    this.socket.on("close", this.handleClose);
    this.socket.on("error", this.handleError);
  }

  async send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    if (this.closed || this.socket.readyState !== WS_OPEN) {
      throw new Error("WebSocket transport is not open");
    }
    const wire = this.opts.envelopeType
      ? { type: this.opts.envelopeType, message }
      : message;
    this.socket.send(JSON.stringify(wire));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.socket.off?.("message", this.handleMessage);
    this.socket.off?.("close", this.handleClose);
    this.socket.off?.("error", this.handleError);
    if (this.socket.readyState === WS_OPEN) {
      this.socket.close(1000, "transport closed");
    }
    this.onclose?.();
  }
}
