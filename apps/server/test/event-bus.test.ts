import { afterEach, describe, expect, it, vi } from "vitest";
import { RunEventBus } from "../src/agent/event-bus.js";
import { getRedisClient } from "../src/infra/redis.js";

describe("RunEventBus handoff", () => {
  const first = new RunEventBus(4, "first");
  const next = new RunEventBus(4, "next");
  const run = "handoff";
  const stream = `ovo:run:${run}:events`;
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  afterEach(() => {
    first.reset();
    next.reset();
    vi.useRealTimers();
  });

  it("continues a persisted stream and wakes an old replica waiting for the terminal event", async () => {
    first.initCluster();
    next.initCluster();
    const before = first.append(run, { type: "text_delta", text: "before takeover" });
    await flush();
    const waiting = first.waitForEvents(run, before.seq, 500);
    await flush();
    await next.restoreRun(run);
    const done = next.appendDone(run, "interrupted");
    expect(done.seq).toBe(2);
    expect((await waiting)?.events).toEqual([done]);
    await flush();
    expect((await next.getSinceAsync(run)).events).toEqual([before, done]);
    expect((await first.getSinceAsync(run)).events).toEqual([before, done]);
    expect((await next.waitForEvents(run, 1, 50))?.events).toEqual([done]);
    expect((await getRedisClient().xrange(stream, "-", "+"))).toHaveLength(2);
  });

  it("recovers on a former owner with an older local prefix, without replaying events to listeners", async () => {
    const start = first.append(run, { type: "step_start", stepIndex: 0 });
    await flush();
    await next.restoreRun(run);
    const mid = next.append(run, { type: "text_delta", text: "resumed" });
    await flush();
    const listener = vi.fn();
    first.subscribe(run, listener);
    await first.restoreRun(run);
    const done = first.appendDone(run, "completed");
    expect([start.seq, mid.seq, done.seq]).toEqual([1, 2, 3]);
    expect(listener).toHaveBeenCalledExactlyOnceWith(done);
    expect((await first.getSinceAsync(run)).events).toEqual([start, mid, done]);
    await flush();
    await next.restoreRun(run);
    expect(next.isDone(run)).toBe(true);
    expect(next.appendDone(run, "cancelled")).toEqual(done);
    expect(await next.getDoneStatusAsync(run)).toBe("completed");
    await flush();
    expect(await getRedisClient().xrange(stream, "-", "+")).toHaveLength(3);
  });

  it("continues from the largest persisted sequence after trimming and expires the restored cache", async () => {
    for (let i = 0; i < 6; i++) first.append(run, { type: "step_start", stepIndex: i });
    const done = first.appendDone(run, "completed");
    await flush();
    vi.useFakeTimers();
    await next.restoreRun(run);
    expect(next.getSince(run).events.map((event) => event.seq)).toEqual([4, 5, 6, 7]);
    expect(next.getSince(run, 6).events).toEqual([done]);
    expect(next.isDone(run)).toBe(true);
    await vi.advanceTimersByTimeAsync(300_001);
    expect(next.getSince(run).events).toEqual([]);
    expect(next.isDone(run)).toBe(false);
  });

  it("never rewinds local writes when Redis loses historical entries", async () => {
    first.append(run, { type: "step_start", stepIndex: 0 });
    await flush();
    await getRedisClient().del(stream);
    await first.restoreRun(run);
    expect(first.appendDone(run, "completed").seq).toBe(2);
    await flush();
  });

  it.each([0, 1])("recovers missed takeover broadcasts when reconnecting after sequence %i", async (afterSeq) => {
    const before = first.append(run, { type: "step_start", stepIndex: 0 });
    await flush();
    await next.restoreRun(run);
    const mid = next.append(run, { type: "text_delta", text: "after" });
    const done = next.appendDone(run, "completed");
    await flush();
    // Neither bus subscribed to pub/sub. The first still has only the start.
    expect(first.getSince(run).events).toEqual([before]);
    expect((await first.waitForEvents(run, afterSeq, 100))?.events).toEqual([before, mid, done].slice(afterSeq));
    expect((await first.getSinceAsync(run)).events).toEqual([before, mid, done]);
    expect(first.isDone(run)).toBe(true);
  });
});

describe("RunEventBus.waitForEvents", () => {
  it("waits instead of spin-looping when a run has no events yet", async () => {
    const bus = new RunEventBus();
    const start = Date.now();
    const result = await bus.waitForEvents("fresh-run", 0, 80);
    expect(result).toBeNull();
    expect(Date.now() - start).toBeGreaterThanOrEqual(60);
  });

  it("wakes immediately when the first event arrives on an unseen run", async () => {
    const bus = new RunEventBus();
    const waiting = bus.waitForEvents("next-run", 0, 2_000);
    setTimeout(() => {
      bus.append("next-run", { type: "step_start", stepIndex: 0 });
    }, 20);
    const result = await waiting;
    expect(result?.events).toHaveLength(1);
    expect(result?.events[0]?.type).toBe("step_start");
  });
});
