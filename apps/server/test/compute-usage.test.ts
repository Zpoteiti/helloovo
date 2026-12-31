
import { afterEach, describe, expect, it, vi } from "vitest";
import { getRedisClient } from "../src/infra/redis.js";
import { computeUsage, leaseTimeout, timedComputer, watchComputeTime } from "../src/agent/compute-usage.js";
import { createFakeSandbox } from "./helpers/fake-sandbox.js";

vi.mock("../src/config.js", async original => {
  const mod = await original<typeof import("../src/config.js")>();
  return { ...mod, config: { ...mod.config, openSandbox: { dailySeconds: 60 } } };
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("compute allowances", () => {
  it("bounds new and renewed leases but preserves the cleanup window", async () => {
    expect(leaseTimeout(900)).toBe(900);
    expect(leaseTimeout(900, 0)).toBe(120);
    expect(leaseTimeout(90, 5000)).toBe(90);
    const node = createFakeSandbox({ id: "short" });
    vi.spyOn(getRedisClient(), "eval").mockResolvedValue([55_100, 1]);
    await timedComputer(node.sandbox, "owner").renew(600);
    expect(node.renew).toHaveBeenCalledWith(125);
  });

  it("rejects stale file handles after expiry while leaving final storage sync possible", async () => {
    vi.spyOn(getRedisClient(), "eval").mockResolvedValue([60_000, 1]);
    const { sandbox, fs } = createFakeSandbox({ id: "disk" });
    const file = "/workspaces/default/kept.txt";
    const held = timedComputer(sandbox, "owner");
    for (const op of [
      held.readFile(file), held.writeFile(file, "denied"), held.listFiles("/workspaces/default"),
      held.exec("true"), held.renew(600),
    ]) await expect(op).rejects.toMatchObject({ status: 429, code: "computer_time_exhausted" });
    expect(fs.has(file)).toBe(false);
    await sandbox.writeFile(file, "saved");
    expect(fs.get(file)?.toString()).toBe("saved");
  });

  it("interrupts an in-progress task when a sibling uses the remaining time", async () => {
    vi.useFakeTimers();
    const check = vi.spyOn(getRedisClient(), "eval")
      .mockResolvedValueOnce([0, 1]).mockResolvedValueOnce([59_500, 1]);
    const { sandbox } = createFakeSandbox({ id: "running" });
    const drained = Promise.withResolvers<void>();
    vi.spyOn(sandbox, "exec").mockImplementation(async (_, options) => {
      options?.signal?.addEventListener("abort", () => drained.resolve(), { once: true });
      await drained.promise;
      return { exitCode: 130, stdout: "", stderr: "" };
    });
    const running = timedComputer(sandbox, "owner").exec("sleep 60");
    await vi.advanceTimersByTimeAsync(3499);
    expect(check).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sandbox.exec).mock.calls[0]?.[1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(running).resolves.toMatchObject({ exitCode: 130 });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails closed on missing bindings, unknown samples and a stalled meter", async () => {
    vi.useFakeTimers();
    const gone = timedComputer(createFakeSandbox({ id: "gone" }).sandbox, "owner");
    vi.spyOn(getRedisClient(), "eval").mockResolvedValueOnce([1, 0])
      .mockResolvedValueOnce(["nan", 1]).mockImplementation(() => new Promise(() => undefined));
    await expect(gone.exec("true")).rejects.toMatchObject({ code: "computer_gone" });
    await expect(computeUsage("owner", "gone")).rejects.toThrow(/Invalid compute usage/);
    const expired = vi.fn();
    const done = watchComputeTime("owner", "gone", 5100, expired);
    await vi.advanceTimersByTimeAsync(5101);
    expect(expired).toHaveBeenCalledOnce();
    done();
    expect(vi.getTimerCount()).toBe(0);
  });
});
