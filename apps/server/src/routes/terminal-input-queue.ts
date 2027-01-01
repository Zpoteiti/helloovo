import type { TerminalInput } from "@helloovo/shared";

export const TERMINAL_INPUT_BATCH_DELAY_MS = 10;
export const TERMINAL_INPUT_MAX_BATCH_BYTES = 16 * 1024;
export const TERMINAL_INPUT_MAX_BUFFERED_BYTES = 256 * 1024;
export const TERMINAL_INPUT_MAX_BUFFERED_ITEMS = 1024;

interface QueuedItem {
  msg: TerminalInput;
  bytes: number;
}

export interface TerminalInputQueueOptions {
  dispatch: (msg: TerminalInput) => Promise<void>;
  onOverflow: () => void;
  batchDelayMs?: number;
  maxBatchBytes?: number;
  maxBufferedBytes?: number;
  maxBufferedItems?: number;
}

export interface TerminalInputQueue {
  push: (msg: TerminalInput) => boolean;
  flush: () => void;
  clear: () => void;
  readonly bufferedBytes: number;
}

// A JS input event is limited by UTF-16 length. execd and the queue are
// bounded in bytes, so split large pastes only at complete code points.
function splitInput(data: string, limit: number): QueuedItem[] {
  const chunks: QueuedItem[] = [];
  let start = 0, end = 0, bytes = 0;
  for (const char of data) {
    const size = Buffer.byteLength(char);
    if (bytes + size > limit) {
      chunks.push({ msg: { type: "input", data: data.slice(start, end) }, bytes });
      start = end;
      bytes = 0;
    }
    bytes += size;
    end += char.length;
  }
  chunks.push({ msg: { type: "input", data: data.slice(start) }, bytes });
  return chunks;
}

export function createTerminalInputQueue(options: TerminalInputQueueOptions): TerminalInputQueue {
  const batchDelayMs = options.batchDelayMs ?? TERMINAL_INPUT_BATCH_DELAY_MS;
  const maxBatchBytes = options.maxBatchBytes ?? TERMINAL_INPUT_MAX_BATCH_BYTES;
  const maxBufferedBytes = options.maxBufferedBytes ?? TERMINAL_INPUT_MAX_BUFFERED_BYTES;
  const maxBufferedItems = options.maxBufferedItems ?? TERMINAL_INPUT_MAX_BUFFERED_ITEMS;
  if (maxBatchBytes < 4) throw new RangeError("maxBatchBytes must be at least 4");

  const queue: QueuedItem[] = [];
  let queuedBytes = 0;
  let inFlightBytes = 0;
  let inFlight = false;
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const activeItems = () => queue.length + (inFlight ? 1 : 0);
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const overflow = () => {
    options.onOverflow();
    return false;
  };
  const pump = () => {
    if (closed || inFlight) return;
    const item = queue.shift();
    if (!item) return;
    queuedBytes -= item.bytes;
    inFlight = true;
    inFlightBytes = item.bytes;
    void options.dispatch(item.msg).finally(() => {
      inFlight = false;
      inFlightBytes = 0;
      if (!closed && queue.length > 0) pump();
    });
  };
  const flush = () => {
    if (closed) return;
    clearTimer();
    pump();
  };
  const schedule = () => {
    if (closed || inFlight || timer !== undefined || queue.length === 0) return;
    timer = setTimeout(() => {
      timer = undefined;
      pump();
    }, batchDelayMs);
    timer.unref?.();
  };
  const clear = () => {
    closed = true;
    clearTimer();
    queue.length = 0;
    queuedBytes = 0;
  };
  const push = (msg: TerminalInput): boolean => {
    if (closed) return false;
    const last = queue.at(-1);
    const input = msg.type === "input";
    const resize = msg.type === "resize";
    if (input && !msg.data.length) return true;
    const tail = (resize || input) && last?.msg.type === msg.type ? last : undefined;
    // Recount the join as one string in case a surrogate pair crosses events.
    const next: TerminalInput = input && tail?.msg.type === "input"
      ? { type: "input", data: tail.msg.data + msg.data } : msg;
    const bytes = Buffer.byteLength(next.type === "input" ? next.data : JSON.stringify(next));
    const total = queuedBytes - (tail?.bytes ?? 0) + bytes;
    if (total + inFlightBytes > maxBufferedBytes) return overflow();
    const parts = next.type === "input" && bytes > maxBatchBytes
      ? splitInput(next.data, maxBatchBytes) : [{ msg: next, bytes }];
    if (activeItems() - Number(Boolean(tail)) + parts.length > maxBufferedItems) return overflow();
    if (tail) queue.pop();
    queue.push(...parts);
    queuedBytes = total;
    if ((!resize && !input) || (input && bytes >= maxBatchBytes)) flush();
    else schedule();
    return true;
  };

  return {
    push,
    flush,
    clear,
    get bufferedBytes() {
      return queuedBytes + inFlightBytes;
    },
  };
}
