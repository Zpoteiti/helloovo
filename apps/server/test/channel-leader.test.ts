import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChannelLeaderLease } from "../src/channels/leader-lease.js";
import { getRedisClient } from "../src/infra/redis.js";

const key = "ovo:channel-leader";
const leases: ChannelLeaderLease[] = [];
function replica() {
  const ready = vi.fn(async (_term: string) => {});
  const lost = vi.fn(async () => {});
  const lease = new ChannelLeaderLease(ready, lost);
  leases.push(lease);
  return { lease, ready, lost };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  await Promise.all(leases.splice(0).map(lease => lease.stop()));
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("channel replica handoff", () => {
  it("has one current owner and fences a displaced term on every send and cursor update", async () => {
    const a = replica(), b = replica();
    await Promise.all([a.lease.start(), b.lease.start()]);
    const old = a.lease.current;
    expect(old).toBeTruthy();
    expect(b.lease.current).toBeUndefined();
    await vi.advanceTimersByTimeAsync(26_000);
    expect(a.lease.current).toBe(old);
    expect(a.ready).toHaveBeenCalledOnce();
    expect(b.ready).not.toHaveBeenCalled();

    const redis = getRedisClient();
    await redis.set(key, "successor");
    await expect(a.lease.verify(old)).rejects.toMatchObject({ code: "not_leader" });
    expect(a.lost).toHaveBeenCalledOnce();
    expect(a.lease.current).toBeUndefined();
    await a.lease.stop();
    expect(await redis.get(key)).toBe("successor");
    await redis.del(key);
    await vi.advanceTimersByTimeAsync(5_000);
    await b.lease.verify();
    expect(b.lease.current).not.toBe(old);
    expect(b.ready).toHaveBeenCalledOnce();
    await expect(b.lease.verify(old)).rejects.toMatchObject({ code: "not_leader" });
    await b.lease.verify();
  });

  it("expires locally while a Redis renewal is blocked and never adopts its late success", async () => {
    const { lease, ready, lost } = replica();
    const held = Promise.withResolvers<number>();
    const redis = getRedisClient();
    const original = redis.eval.bind(redis);
    vi.spyOn(redis, "eval").mockImplementation((script, ...args) =>
      script.includes('redis.call("expire"') ? held.promise : original(script, ...args));
    await lease.start();
    await vi.advanceTimersByTimeAsync(19_500);
    expect(lease.current).toBeUndefined();
    expect(lost).toHaveBeenCalledOnce();
    await redis.set(key, "other");
    held.resolve(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(await redis.get(key)).toBe("other");
    expect(ready).toHaveBeenCalledOnce();
    expect(lease.current).toBeUndefined();
  });

  it("does not launch adapters when stopping races a pending acquisition", async () => {
    const { lease, ready } = replica();
    const redis = getRedisClient();
    const held = Promise.withResolvers<string>();
    const original = redis.set.bind(redis);
    vi.spyOn(redis, "set").mockImplementationOnce(async (...args) => {
      await original(...args);
      return held.promise;
    });
    const start = lease.start();
    await lease.stop();
    held.resolve("OK");
    await start;
    expect(await redis.get(key)).toBeNull();
    expect(ready).not.toHaveBeenCalled();
    expect(lease.current).toBeUndefined();
  });
});
