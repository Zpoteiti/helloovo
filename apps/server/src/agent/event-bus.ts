import type { RunStreamEvent, RunStatus } from "@helloovo/shared";
import {
  REDIS_CHANNELS,
  REPLICA_ID,
  getRedisClient,
  publishJson,
  subscribeJson,
} from "../infra/redis.js";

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
  lastSeq: number;
  done: boolean;
  listeners: Set<Listener>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

interface RedisRunEventPayload {
  runId?: string;
  originReplicaId?: string;
  event?: RunStreamEvent;
}

const DEFAULT_CAPACITY = 2000;
const DONE_RETENTION_MS = 5 * 60_000;
const ACTIVE_STREAM_TTL_SECONDS = 3600;
const DONE_STREAM_TTL_SECONDS = 300;

function runEventsKey(runId: string): string {
  return `ovo:run:${runId}:events`;
}

function runDoneKey(runId: string): string {
  return `ovo:run:${runId}:done`;
}

function parseStreamEntries(
  entries: Array<[string, string[]]>,
  afterSeq: number,
): BufferedEvents {
  const events: RunStreamEvent[] = [];
  let latestSeq = 0;
  for (const [, fields] of entries) {
    let rawData: string | null = null;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i] === "data") {
        rawData = fields[i + 1] ?? null;
        break;
      }
    }
    if (!rawData) continue;
    try {
      const event = JSON.parse(rawData) as RunStreamEvent;
      if (!event || typeof event !== "object" || typeof event.seq !== "number") {
        continue;
      }
      if (event.seq > latestSeq) latestSeq = event.seq;
      if (event.seq > afterSeq) events.push(event);
    } catch {
      // Skip malformed stream entries.
    }
  }
  events.sort((a, b) => a.seq - b.seq);
  return {
    events,
    nextSeq: events.length ? events[events.length - 1]!.seq : Math.max(0, afterSeq),
    latestSeq,
  };
}

export class RunEventBus {
  private readonly runs = new Map<string, RunChannel>();
  private readonly remoteListeners = new Map<string, Set<Listener>>();
  private readonly writeChains = new Map<string, Promise<void>>();
  private clusterUnsubscribe: (() => void) | null = null;
  private readonly capacity: number;

  constructor(capacity = DEFAULT_CAPACITY, private readonly replicaId = REPLICA_ID) {
    this.capacity = capacity;
  }

  /** Called once after taking ownership, before the first synchronous append. */
  async restoreRun(runId: string): Promise<void> {
    await this.writeChains.get(runId);
    const history = await this.readStream(runId, 0);
    if (history.latestSeq <= (this.runs.get(runId)?.lastSeq ?? 0)) return;
    const channel = this.channel(runId);
    channel.events = history.events.slice(-this.capacity);
    channel.lastSeq = history.latestSeq;
    channel.done = channel.events.at(-1)?.type === "done";
    this.scheduleCleanup(runId, channel);
  }

  private channel(runId: string): RunChannel {
    let channel = this.runs.get(runId);
    if (!channel) {
      channel = {
        events: [],
        lastSeq: 0,
        done: false,
        listeners: new Set(),
      };
      this.runs.set(runId, channel);
    }
    return channel;
  }

  private hasLocalState(runId: string): boolean {
    const channel = this.runs.get(runId);
    return Boolean(channel && (channel.events.length > 0 || channel.done));
  }

  initCluster(): void {
    if (this.clusterUnsubscribe) return;
    this.clusterUnsubscribe = subscribeJson(
      REDIS_CHANNELS.RUN_EVENTS,
      (payload: unknown) => {
        const msg = payload as RedisRunEventPayload | null;
        if (!msg || typeof msg.runId !== "string" || !msg.event) return;
        if (msg.originReplicaId === this.replicaId) return;
        // A newer writer took over. The old prefix must not mask the Redis stream.
        const local = this.runs.get(msg.runId);
        if (local?.events.length && msg.event.seq > local.lastSeq) this.clear(msg.runId);
        const listeners = this.remoteListeners.get(msg.runId);
        if (!listeners || listeners.size === 0) return;
        for (const listener of listeners) {
          try {
            listener(msg.event);
          } catch {
            // Listener errors must never break sibling listeners.
          }
        }
      },
    );
  }

  private enqueueRedisAppend(runId: string, event: RunStreamEvent): void {
    const prev = this.writeChains.get(runId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const client = getRedisClient();
        const streamKey = runEventsKey(runId);
        const ttl =
          event.type === "done"
            ? DONE_STREAM_TTL_SECONDS
            : ACTIVE_STREAM_TTL_SECONDS;
        await client.xadd(
          streamKey,
          "MAXLEN",
          "~",
          this.capacity,
          "*",
          "seq",
          String(event.seq),
          "data",
          JSON.stringify(event),
        );
        await client.expire(streamKey, ttl);
        if (event.type === "done") {
          await client.set(
            runDoneKey(runId),
            event.status,
            "EX",
            DONE_STREAM_TTL_SECONDS,
          );
        }
        await publishJson(REDIS_CHANNELS.RUN_EVENTS, {
          runId,
          originReplicaId: this.replicaId,
          event,
        });
      })
      .catch(() => undefined)
      .finally(() => {
        if (this.writeChains.get(runId) === next) {
          this.writeChains.delete(runId);
        }
      });
    this.writeChains.set(runId, next);
  }

  append(runId: string, payload: RunEventInput): RunStreamEvent {
    const channel = this.channel(runId);
    const previous = channel.events.at(-1);
    if (previous?.type === "done") return previous;
    const event = {
      ...payload,
      runId,
      seq: channel.lastSeq + 1,
    } as RunStreamEvent;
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
    if (channel.done || channel.cleanupTimer) this.scheduleCleanup(runId, channel);
    this.enqueueRedisAppend(runId, event);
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

  async getSinceAsync(runId: string, afterSeq = 0): Promise<BufferedEvents> {
    if (!this.hasLocalState(runId)) return this.readStream(runId, afterSeq);
    // A reconnect can follow a missed takeover broadcast. Refresh only on
    // replay or at a remote terminal marker, never on every streamed token.
    if (!this.isDone(runId) && !this.writeChains.has(runId) &&
        (!afterSeq || await this.isDoneAsync(runId))) {
      await this.restoreRun(runId);
    }
    return this.getSince(runId, afterSeq);
  }

  private async readStream(runId: string, afterSeq: number): Promise<BufferedEvents> {
    try {
      const client = getRedisClient();
      const entries = await client.xrange(runEventsKey(runId), "-", "+");
      return parseStreamEntries(entries, afterSeq);
    } catch (error) {
      console.warn(`[event-bus] stream read failed run=${runId}`, error);
      return this.getSince(runId, afterSeq);
    }
  }

  isDone(runId: string): boolean {
    return this.runs.get(runId)?.done ?? false;
  }

  async isDoneAsync(runId: string): Promise<boolean> {
    if (this.isDone(runId)) return true;
    try {
      const client = getRedisClient();
      return (await client.exists(runDoneKey(runId))) > 0;
    } catch {
      return false;
    }
  }

  async getDoneStatusAsync(runId: string): Promise<RunStatus | null> {
    const localDone = this.runs.get(runId)?.events.find((e) => e.type === "done");
    if (localDone && localDone.type === "done") return localDone.status;
    try {
      const client = getRedisClient();
      const status = await client.get(runDoneKey(runId));
      if (
        status === "completed" ||
        status === "failed" ||
        status === "cancelled" ||
        status === "interrupted"
      ) {
        return status;
      }
      return null;
    } catch {
      return null;
    }
  }

  subscribe(runId: string, listener: Listener): () => void {
    const channel = this.channel(runId);
    channel.listeners.add(listener);
    return () => {
      channel.listeners.delete(listener);
    };
  }

  private subscribeRemote(runId: string, listener: Listener): () => void {
    let set = this.remoteListeners.get(runId);
    if (!set) {
      set = new Set();
      this.remoteListeners.set(runId, set);
    }
    set.add(listener);
    return () => {
      const current = this.remoteListeners.get(runId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.remoteListeners.delete(runId);
      }
    };
  }

  async waitForEvents(
    runId: string,
    afterSeq: number,
    timeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<BufferedEvents | null> {
    // The hot path is a listener caught up with the local writer. The
    // terminal-marker check below also covers a missed remote handoff.
    const current = () => afterSeq > 0 && this.runs.get(runId)?.lastSeq === afterSeq
      ? this.getSince(runId, afterSeq)
      : this.getSinceAsync(runId, afterSeq);
    const existing = await current();
    if (existing.events.length > 0) {
      return existing;
    }
    if (await this.isDoneAsync(runId)) {
      return this.getSinceAsync(runId, afterSeq);
    }
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribeLocal: (() => void) | null = null;
      let unsubscribeRemote: (() => void) | null = null;
      const finish = (value: BufferedEvents | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        unsubscribeLocal?.();
        unsubscribeRemote?.();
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
      unsubscribeLocal = this.subscribe(runId, (event) => {
        if (event.seq > afterSeq) finish(this.getSince(runId, afterSeq));
      });
      unsubscribeRemote = this.subscribeRemote(runId, (event) => {
        if (event.seq <= afterSeq) return;
        if (this.hasLocalState(runId)) {
          finish(this.getSince(runId, afterSeq));
          return;
        }
        void this.getSinceAsync(runId, afterSeq)
          .then((batch) => {
            if (batch.events.length > 0) {
              finish(batch);
            } else {
              finish({
                events: [event],
                nextSeq: event.seq,
                latestSeq: event.seq,
              });
            }
          })
          .catch(() => {
            finish({
              events: [event],
              nextSeq: event.seq,
              latestSeq: event.seq,
            });
          });
      });
      const localRefresh = this.getSince(runId, afterSeq);
      if (localRefresh.events.length > 0) {
        finish(localRefresh);
        return;
      }
      void Promise.all([
        current(),
        this.isDoneAsync(runId),
      ])
        .then(([refresh, done]) => {
          if (settled) return;
          if (refresh.events.length > 0) {
            finish(refresh);
          } else if (done) {
            void this.getSinceAsync(runId, afterSeq)
              .then((recheck) => finish(recheck))
              .catch(() => finish(refresh));
          }
        })
        .catch(() => undefined);
    });
  }

  appendDone(runId: string, status: RunStatus): RunStreamEvent {
    return this.append(runId, { type: "done", status });
  }

  private scheduleCleanup(runId: string, channel: RunChannel) {
    if (channel.cleanupTimer) clearTimeout(channel.cleanupTimer);
    const ttl = channel.done ? DONE_RETENTION_MS : ACTIVE_STREAM_TTL_SECONDS * 1000;
    channel.cleanupTimer = setTimeout(() => this.clear(runId), ttl);
    channel.cleanupTimer.unref?.();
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
    this.remoteListeners.clear();
    this.writeChains.clear();
    this.clusterUnsubscribe?.();
    this.clusterUnsubscribe = null;
  }
}

export const eventBus = new RunEventBus();

export function initEventBusCluster(): void {
  eventBus.initCluster();
}
