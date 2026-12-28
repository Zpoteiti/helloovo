import { describe, expect, it } from "vitest";
import { RunEventBus } from "../src/agent/event-bus.js";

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
