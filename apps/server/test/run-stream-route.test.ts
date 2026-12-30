import { afterEach, expect, it, vi } from "vitest";
import { eventBus } from "../src/agent/event-bus.js";
import { conversationRoutes } from "../src/routes/conversations.js";

vi.mock("../src/routes/helpers.js", async (original) => ({
  ...await original<typeof import("../src/routes/helpers.js")>(),
  requireUser: async () => ({ id: "owner" }),
}));
vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  return { db: createSimpleSelectDb(() => [{ id: "run", userId: "owner", status: "running" }]) };
});

afterEach(() => {
  vi.restoreAllMocks();
  eventBus.reset();
});

it("delivers a burst of deltas through done without requiring a reconnect", async () => {
  const ready = Promise.withResolvers<void>();
  const subscribe = eventBus.subscribe.bind(eventBus);
  vi.spyOn(eventBus, "subscribe").mockImplementation((id, listener) => {
    const unsubscribe = subscribe(id, listener);
    ready.resolve();
    return unsubscribe;
  });
  const res = await conversationRoutes.request("/api/runs/run/stream");
  const stream = res.text();
  await ready.promise;
  eventBus.append("run", { type: "text_delta", text: "first" });
  eventBus.append("run", { type: "text_delta", text: "tail" });
  eventBus.appendDone("run", "completed");
  const body = await stream;
  expect(body.match(/^event: .+$/gm)).toEqual(["event: text_delta", "event: text_delta", "event: done"]);
  expect(body.match(/^id: .+$/gm)).toEqual(["id: 1", "id: 2", "id: 3"]);
  const resumed = await (await conversationRoutes.request("/api/runs/run/stream?after_seq=2")).text();
  expect(resumed.match(/^event: .+$/gm)).toEqual(["event: done"]);
});

it("flushes a terminal batch arriving during a heartbeat timeout", async () => {
  vi.spyOn(eventBus, "waitForEvents").mockImplementationOnce(async () => {
    eventBus.append("run", { type: "text_delta", text: "tail" });
    eventBus.appendDone("run", "completed");
    return null;
  });
  const res = await conversationRoutes.request("/api/runs/run/stream");
  expect((await res.text()).match(/^event: .+$/gm)).toEqual(["event: text_delta", "event: done"]);
});
