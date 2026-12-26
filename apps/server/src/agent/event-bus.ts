import type { RunStreamEvent, RunStatus } from "@helloovo/shared";

type DistributiveOmit<T, K extends keyof T> = T extends unknown ? Omit<T, K> : never;
export type RunEventInput = DistributiveOmit<RunStreamEvent, "seq" | "runId">;

export interface BufferedEvents {
  events: RunStreamEvent[];
  nextSeq: number;
  latestSeq: number;
}

type Listener = (event: RunStreamEvent) => void;

interface RunChannel {
  events: RunStreamEvent[];
  nextSeq: number;
  lastSeq: number;
  done: boolean;
  listeners: Set<Listener>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

const DEFAULT_CAPACITY = 2000;
const DONE_RETENTION_MS = 5 * 60_000;

export class RunEventBus {
  private readonly runs = new Map<string, RunChannel>();
  private readonly capacity: number;

  constructor(capacity = DEFAULT_CAPACITY) {
    this.capacity = capacity;
  }

  private channel(runId: string): RunChannel {
    let channel = this.runs.get(runId);
    if (!channel) {
      channel = {
        events: [],
        nextSeq: 1,
        lastSeq: 0,
        done: false,
        listeners: new Set(),
      };
      this.runs.set(runId, channel);
    }
    return channel;
  }

  append(runId: string, payload: RunEventInput): RunStreamEvent {
    const channel = this.channel(runId);
    const event = {
      ...payload,
      runId,
      seq: channel.nextSeq,
    } as RunStreamEvent;
    channel.nextSeq += 1;
    channel.lastSeq = event.seq;
    channel.events.push(event);
    if (channel.events.length > this.capacity) {
      channel.events.splice(0, channel.events.length - this.capacity);
    }
    for (const listener of channel.listeners) {
      try {
        listener(event);
      } catch {
        // Listener errors must never break the run.
      }
    }
    if (event.type === "done") channel.done = true;
    return event;
  }

  getSince(runId: string, afterSeq = 0): BufferedEvents {
    const channel = this.runs.get(runId);
    if (!channel) {
      return { events: [], nextSeq: Math.max(0, afterSeq), latestSeq: 0 };
    }
    const events = channel.events.filter((event) => event.seq > afterSeq);
    return {
      events,
      nextSeq: events.length
        ? events[events.length - 1]!.seq
        : afterSeq,
      latestSeq: channel.lastSeq,
    };
  }

  isDone(runId: string): boolean {
    return this.runs.get(runId)?.done ?? false;
  }

  hasActiveListeners(runId: string): boolean {
    return (this.runs.get(runId)?.listeners.size ?? 0) > 0;
  }

  subscribe(runId: string, listener: Listener): () => void {
    const channel = this.channel(runId);
    channel.listeners.add(listener);
    return () => {
      channel.listeners.delete(listener);
    };
  }

  async waitForEvents(
    runId: string,
    afterSeq: number,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<BufferedEvents | null> {
    const existing = this.getSince(runId, afterSeq);
    if (existing.events.length > 0 || this.isDone(runId)) {
      return existing;
    }
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      const finish = (value: BufferedEvents | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        unsubscribe?.();
        resolve(value);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), timeoutMs);
      if (signal) {
        if (signal.aborted) {
          finish(null);
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
      }
      unsubscribe = this.subscribe(runId, (event) => {
        if (event.seq > afterSeq) finish(this.getSince(runId, afterSeq));
      });
      const refresh = this.getSince(runId, afterSeq);
      if (refresh.events.length > 0) finish(refresh);
    });
  }

  appendDone(runId: string, status: RunStatus): RunStreamEvent {
    const event = this.append(runId, { type: "done", status });
    const channel = this.runs.get(runId);
    if (channel) {
      if (channel.cleanupTimer) clearTimeout(channel.cleanupTimer);
      channel.cleanupTimer = setTimeout(() => {
        this.clear(runId);
      }, DONE_RETENTION_MS);
      channel.cleanupTimer.unref?.();
    }
    return event;
  }

  clear(runId: string): void {
    const channel = this.runs.get(runId);
    if (!channel) return;
    if (channel.cleanupTimer) clearTimeout(channel.cleanupTimer);
    channel.listeners.clear();
    this.runs.delete(runId);
  }

  reset(): void {
    for (const channel of this.runs.values()) {
      if (channel.cleanupTimer) clearTimeout(channel.cleanupTimer);
    }
    this.runs.clear();
  }
}

export const eventBus = new RunEventBus();
