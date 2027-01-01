import { EventEmitter } from "node:events";
import type { TerminalEvent, TerminalInput } from "@helloovo/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computerKey, type ComputerScope } from "../src/agent/computer-scope.js";
import type { PtyClient } from "../src/agent/execd-pty.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import { controlTerminal, findTerminal } from "../src/agent/terminals.js";
import { config } from "../src/config.js";
import {
  TERMINAL_INPUT_MAX_BATCH_BYTES,
  TERMINAL_INPUT_MAX_BUFFERED_BYTES,
  createTerminalInputQueue,
} from "../src/routes/terminal-input-queue.js";

interface FakeWsHandlers {
  onOpen?: (event: Event, ws: FakeViewer) => void;
  onMessage?: (event: { data: string }, ws: FakeViewer) => void;
  onClose?: () => void;
  onError?: () => void;
}

class FakeViewer {
  readyState = 1;
  sent: Array<string | Uint8Array<ArrayBuffer>> = [];
  closeCodes: Array<number | undefined> = [];
  raw = { bufferedAmount: 0 };
  send(data: string | Uint8Array<ArrayBuffer>) {
    this.sent.push(data);
  }
  close(code?: number) {
    this.readyState = 3;
    this.closeCodes.push(code);
  }
  events(): TerminalEvent[] {
    return this.sent
      .filter((item): item is string => typeof item === "string")
      .map(raw => JSON.parse(raw) as TerminalEvent);
  }
}

class FakeRemoteWs extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  closed = 0;
  sent: Array<Buffer | string> = [];
  send(data: Buffer | string) {
    this.sent.push(data);
  }
  close() {
    if (this.readyState !== 3) {
      this.readyState = 3;
      this.closed++;
      this.emit("close", 1000);
    }
  }
  connect(role: "holder" | "viewer" = "holder") {
    this.emit("message", Buffer.from(JSON.stringify({ type: "connected", role })), false);
  }
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate: () => boolean, label = "condition") {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise(resolve => setTimeout(resolve, 2));
  }
}

const mocks = vi.hoisted(() => {
  const warmBindings = new Map<string, { sandboxId: string; userId: string }>();
  return {
    warmBindings,
    wsHandlers: undefined as FakeWsHandlers | undefined,
    getSession: vi.fn<() => Promise<{ user: { id: string } } | null>>(),
    checkMountAccess: vi.fn<(scope: ComputerScope) => Promise<void>>(),
    getWarmSandboxForConversation: vi.fn(async (key: string) => warmBindings.get(key) ?? null),
    loadComputerScope: vi.fn<() => Promise<ComputerScope>>(),
    getOrCreateMainConversation: vi.fn<() => Promise<{ id: string; permissionMode: "build" }>>(),
    requireComputeTime: vi.fn(async () => 60_000),
    watchComputeTime: vi.fn(() => () => {}),
    afterSandboxExec: vi.fn(async () => {}),
    managedCleanup: vi.fn(async () => {}),
    sandbox: undefined as SandboxInstance | undefined,
    providerEnabled: true,
    warmTtlSeconds: 120,
  };
});

vi.mock("@hono/node-server", () => ({
  upgradeWebSocket: (factory: () => FakeWsHandlers) => async (c: { text: (s: string, st: number) => Response }) => {
    mocks.wsHandlers = factory();
    return c.text("upgraded", 200);
  },
}));
vi.mock("../src/auth/index.js", () => ({ auth: { api: { getSession: mocks.getSession } } }));
vi.mock("../src/agent/sandbox.js", () => ({
  createSandboxProvider: () => ({ enabled: mocks.providerEnabled, warmTtlSeconds: mocks.warmTtlSeconds }),
}));
vi.mock("../src/agent/sandbox-registry.js", () => ({
  computerActivity: vi.fn(async () => "warm" as const),
  getWarmSandboxForConversation: mocks.getWarmSandboxForConversation,
}));
vi.mock("../src/agent/computer-scope.js", async orig => ({
  ...(await orig<typeof import("../src/agent/computer-scope.js")>()),
  checkMountAccess: mocks.checkMountAccess,
  loadComputerScope: mocks.loadComputerScope,
}));
vi.mock("../src/db/conversation-repo.js", () => ({
  getOrCreateMainConversation: mocks.getOrCreateMainConversation,
}));
vi.mock("../src/agent/compute-usage.js", () => ({
  computeUsage: vi.fn(async () => null),
  requireComputeTime: mocks.requireComputeTime,
  watchComputeTime: mocks.watchComputeTime,
}));
vi.mock("../src/agent/managed-sandbox.js", () => ({
  createManagedSandbox: () => ({
    getSandbox: async () => mocks.sandbox,
    afterSandboxExec: mocks.afterSandboxExec,
    cleanup: mocks.managedCleanup,
  }),
}));

const { computerRoutes } = await import("../src/routes/computer.js");

function decodeSent(sent: Array<Buffer | string>) {
  return sent.map(frame => {
    if (typeof frame === "string") return { kind: "json" as const, value: JSON.parse(frame) as Record<string, unknown> };
    expect(frame[0]).toBe(0);
    return { kind: "stdin" as const, value: frame.subarray(1).toString("utf8") };
  });
}

describe("createTerminalInputQueue", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("rejects maxBatchBytes below 4", () => {
    expect(() => createTerminalInputQueue({
      dispatch: async () => {},
      onOverflow: () => {},
      maxBatchBytes: 3,
    })).toThrow(RangeError);
  });

  it("coalesces a >128 keystroke burst within a fixed 10ms window without resetting the deadline", async () => {
    vi.useFakeTimers();
    const dispatched: TerminalInput[] = [];
    const onOverflow = vi.fn();
    const queue = createTerminalInputQueue({
      dispatch: async msg => { dispatched.push(msg); },
      onOverflow,
    });
    for (let i = 0; i < 200; i++) {
      expect(queue.push({ type: "input", data: "x" })).toBe(true);
      if (i === 50 || i === 150) await vi.advanceTimersByTimeAsync(4);
    }
    expect(dispatched).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(dispatched).toEqual([{ type: "input", data: "x".repeat(200) }]);
    expect(queue.bufferedBytes).toBe(0);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("coalesces bursts across a busy dispatch and drains immediately once released", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const dispatched: TerminalInput[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => {
        dispatched.push(msg);
        if (dispatched.length === 1) await gate.promise;
      },
      onOverflow: () => { throw new Error("unexpected overflow"); },
    });
    queue.push({ type: "input", data: "a" });
    await vi.advanceTimersByTimeAsync(10);
    expect(dispatched).toEqual([{ type: "input", data: "a" }]);
    for (let i = 0; i < 300; i++) queue.push({ type: "input", data: String(i % 10) });
    expect(dispatched).toHaveLength(1);
    gate.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(dispatched).toEqual([
      { type: "input", data: "a" },
      { type: "input", data: "0123456789".repeat(30) },
    ]);
    expect(queue.bufferedBytes).toBe(0);
  });

  it("splits multi-byte UTF-8 and surrogate pairs without breaking codepoints", async () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => {
        if (msg.type === "input") dispatched.push(msg.data);
      },
      onOverflow: () => { throw new Error("unexpected overflow"); },
      maxBatchBytes: 8,
    });
    // Boundary surrogate pair that joins within budget, then crosses maxBatchBytes.
    queue.push({ type: "input", data: "a\uD83D" });
    queue.push({ type: "input", data: "\uDE80" });
    queue.push({ type: "input", data: "你\uD83D" });
    queue.push({ type: "input", data: "\uDE80好🚀" });
    await vi.advanceTimersByTimeAsync(10);
    expect(dispatched.join("")).toBe("a🚀你🚀好🚀");
    for (const chunk of dispatched) {
      expect(Buffer.byteLength(chunk, "utf8")).toBeLessThanOrEqual(8);
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
    expect(queue.bufferedBytes).toBe(0);
  });

  it("recombines a boundary surrogate pair when it exactly fills maxBatchBytes", async () => {
    vi.useFakeTimers();
    const dispatched: string[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => {
        if (msg.type === "input") dispatched.push(msg.data);
      },
      onOverflow: () => { throw new Error("unexpected overflow"); },
      maxBatchBytes: 4,
    });
    queue.push({ type: "input", data: "\uD83D" });
    queue.push({ type: "input", data: "\uDE80" });
    await Promise.resolve();
    expect(dispatched).toEqual(["🚀"]);
    expect(queue.bufferedBytes).toBe(0);
  });

  it("deduplicates adjacent resize while preserving non-adjacent resize and FIFO order", async () => {
    vi.useFakeTimers();
    const dispatched: TerminalInput[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => { dispatched.push(msg); },
      onOverflow: () => { throw new Error("unexpected overflow"); },
    });
    queue.push({ type: "input", data: "ls" });
    queue.push({ type: "resize", cols: 80, rows: 24 });
    queue.push({ type: "resize", cols: 100, rows: 30 });
    queue.push({ type: "resize", cols: 120, rows: 40 });
    queue.push({ type: "input", data: " -la" });
    queue.push({ type: "resize", cols: 90, rows: 25 });
    await vi.advanceTimersByTimeAsync(10);
    expect(dispatched).toEqual([
      { type: "input", data: "ls" },
      { type: "resize", cols: 120, rows: 40 },
      { type: "input", data: " -la" },
      { type: "resize", cols: 90, rows: 25 },
    ]);
  });

  it("flushes immediately on control, save, interrupt, and close in exact FIFO order", async () => {
    vi.useFakeTimers();
    const dispatched: TerminalInput[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => { dispatched.push(msg); },
      onOverflow: () => { throw new Error("unexpected overflow"); },
    });
    queue.push({ type: "input", data: "a" });
    queue.push({ type: "save" });
    queue.push({ type: "input", data: "b" });
    queue.push({ type: "control", controller: "agent" });
    queue.push({ type: "input", data: "c" });
    queue.push({ type: "interrupt" });
    queue.push({ type: "input", data: "d" });
    queue.push({ type: "close" });
    expect(vi.getTimerCount()).toBe(0);
    for (let i = 0; i < 24; i++) await Promise.resolve();
    expect(dispatched).toEqual([
      { type: "input", data: "a" },
      { type: "save" },
      { type: "input", data: "b" },
      { type: "control", controller: "agent" },
      { type: "input", data: "c" },
      { type: "interrupt" },
      { type: "input", data: "d" },
      { type: "close" },
    ]);
    expect(queue.bufferedBytes).toBe(0);
  });

  it("enforces bounded total bytes (including in-flight) and item count atomically", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    const onOverflow = vi.fn();
    const dispatched: TerminalInput[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => {
        dispatched.push(msg);
        await gate.promise;
      },
      onOverflow,
      maxBatchBytes: 8,
      maxBufferedBytes: 12,
      maxBufferedItems: 3,
    });
    expect(queue.push({ type: "input", data: "123456" })).toBe(true);
    await vi.advanceTimersByTimeAsync(10);
    expect(queue.bufferedBytes).toBe(6);
    expect(queue.push({ type: "input", data: "7890" })).toBe(true);
    expect(queue.bufferedBytes).toBe(10);
    // Rejects atomically without mutating queued bytes.
    expect(queue.push({ type: "input", data: "abc" })).toBe(false);
    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(queue.bufferedBytes).toBe(10);
    gate.resolve();
    await vi.waitFor(() => expect(queue.bufferedBytes).toBe(0));

    const onItemOverflow = vi.fn();
    const itemQueue = createTerminalInputQueue({
      dispatch: async () => { await new Promise(() => {}); },
      onOverflow: onItemOverflow,
      maxBatchBytes: 8,
      maxBufferedBytes: 1024,
      maxBufferedItems: 2,
    });
    expect(itemQueue.push({ type: "input", data: "a" })).toBe(true);
    expect(itemQueue.push({ type: "resize", cols: 80, rows: 24 })).toBe(true);
    expect(itemQueue.push({ type: "input", data: "b" })).toBe(false);
    expect(onItemOverflow).toHaveBeenCalledTimes(1);
    itemQueue.clear();
    expect(itemQueue.bufferedBytes).toBe(0);
  });

  it("clear cancels pending timer, drops queued work, and ignores future pushes", async () => {
    vi.useFakeTimers();
    const dispatched: TerminalInput[] = [];
    const queue = createTerminalInputQueue({
      dispatch: async msg => { dispatched.push(msg); },
      onOverflow: () => {},
    });
    queue.push({ type: "input", data: "pending" });
    queue.clear();
    expect(queue.push({ type: "input", data: "after" })).toBe(false);
    await vi.advanceTimersByTimeAsync(50);
    expect(dispatched).toEqual([]);
    expect(queue.bufferedBytes).toBe(0);
  });
});

describe("GET /ws/computer/terminal batching and auth invariants", () => {
  const userId = "u1";
  const scope: ComputerScope = {
    userId,
    audience: "personal",
    permissionMode: "build",
    workspaceId: "ws-u1",
    workspacePrefix: "users/u1/default",
    plans: [],
  };
  let app: Hono;
  let viewer: FakeViewer;
  let remotes: FakeRemoteWs[];
  let ptyClose: ReturnType<typeof vi.fn<PtyClient["close"]>>;
  let handlers: FakeWsHandlers;

  async function openSession() {
    const origin = new URL(config.publicBaseUrl).origin;
    const res = await app.request("/ws/computer/terminal?session=new", {
      headers: { origin, upgrade: "websocket" },
    });
    expect(res.status).toBe(200);
    if (!mocks.wsHandlers) throw new Error("expected upgraded WS handlers");
    handlers = mocks.wsHandlers;
    handlers.onOpen?.({} as Event, viewer);
    await waitFor(() => remotes.length === 1, "remote socket");
    const remote = remotes[0]!;
    remote.connect("holder");
    await waitFor(() => viewer.events().some(event => event.type === "ready"), "ready event");
    const ready = viewer.events().find(event => event.type === "ready");
    if (!ready || ready.type !== "ready") throw new Error("expected ready event");
    return { remote, terminalId: ready.id };
  }

  function send(msg: TerminalInput) {
    handlers.onMessage?.({ data: JSON.stringify(msg) }, viewer);
  }

  beforeEach(() => {
    mocks.warmBindings.clear();
    mocks.wsHandlers = undefined;
    mocks.providerEnabled = true;
    mocks.warmTtlSeconds = 120;
    mocks.getSession.mockReset().mockResolvedValue({ user: { id: userId } });
    mocks.checkMountAccess.mockReset().mockResolvedValue(undefined);
    mocks.getWarmSandboxForConversation.mockClear();
    mocks.loadComputerScope.mockReset().mockResolvedValue(scope);
    mocks.getOrCreateMainConversation.mockReset().mockResolvedValue({ id: "conv-1", permissionMode: "build" });
    mocks.requireComputeTime.mockReset().mockResolvedValue(60_000);
    mocks.watchComputeTime.mockReset().mockReturnValue(() => {});
    mocks.afterSandboxExec.mockReset().mockResolvedValue(undefined);
    mocks.managedCleanup.mockReset().mockResolvedValue(undefined);

    viewer = new FakeViewer();
    remotes = [];
    ptyClose = vi.fn(async () => {});
    const pty: PtyClient = {
      create: vi.fn(async () => crypto.randomUUID()),
      status: vi.fn(async () => ({ running: true, output_offset: 0 })),
      close: ptyClose,
      socket: vi.fn(() => {
        const ws = new FakeRemoteWs();
        remotes.push(ws);
        return ws as unknown as ReturnType<PtyClient["socket"]>;
      }),
    };
    mocks.sandbox = {
      id: "sb-1",
      terminal: async () => pty,
      exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      readFile: async () => Buffer.alloc(0),
      writeFile: async () => {},
      listFiles: async () => [],
      renew: async () => {},
      kill: async () => {},
      close: async () => {},
    };
    const key = computerKey(scope);
    if (key) mocks.warmBindings.set(key, { sandboxId: "sb-1", userId });
    app = new Hono();
    app.route("/", computerRoutes);
  });

  afterEach(() => {
    handlers?.onClose?.();
  });

  it("handles a >128 keystroke burst across a busy lock as coalesced writes", async () => {
    const { remote } = await openSession();
    const lockGate = deferred();
    const enteredFirst = deferred();
    let mountChecks = 0;
    mocks.checkMountAccess.mockImplementation(async () => {
      mountChecks++;
      if (mountChecks === 1) {
        enteredFirst.resolve();
        await lockGate.promise;
      }
    });

    send({ type: "input", data: "A" });
    await enteredFirst.promise;
    for (let i = 0; i < 250; i++) send({ type: "input", data: "b" });
    expect(viewer.readyState).toBe(1);
    expect(viewer.events().some(event => event.type === "error")).toBe(false);

    lockGate.resolve();
    await waitFor(() => decodeSent(remote.sent).map(item => item.value).join("") === "A" + "b".repeat(250), "coalesced burst");
    expect(mountChecks).toBe(2);
    expect(decodeSent(remote.sent)).toEqual([
      { kind: "stdin", value: "A" },
      { kind: "stdin", value: "b".repeat(250) },
    ]);
  });

  it("preserves exact ordering across input, deduped resize, save, and close", async () => {
    const { remote } = await openSession();
    send({ type: "input", data: "ls" });
    send({ type: "resize", cols: 80, rows: 24 });
    send({ type: "resize", cols: 120, rows: 40 });
    send({ type: "input", data: " -la" });
    send({ type: "save" });
    send({ type: "close" });

    await waitFor(() => viewer.readyState === 3, "session closed");
    expect(decodeSent(remote.sent)).toEqual([
      { kind: "stdin", value: "ls" },
      { kind: "json", value: { type: "resize", cols: 120, rows: 40 } },
      { kind: "stdin", value: " -la" },
    ]);
    expect(mocks.afterSandboxExec).toHaveBeenCalledTimes(1);
    expect(ptyClose).toHaveBeenCalledTimes(1);
    expect(viewer.events().map(event => event.type)).toEqual(["ready", "saved", "exit"]);
  });

  it("cancels pending input when the viewer disconnects before flush", async () => {
    const { remote } = await openSession();
    send({ type: "input", data: "should-not-send" });
    handlers.onClose?.();
    await new Promise(resolve => setTimeout(resolve, 30));
    expect(remote.sent).toHaveLength(0);
    expect(mocks.managedCleanup).toHaveBeenCalledTimes(1);
  });

  it("closes with terminal_busy when queued bytes exceed the buffer limit or remote backs up", async () => {
    const { remote } = await openSession();
    const stall = deferred();
    const entered = deferred();
    mocks.checkMountAccess.mockImplementation(async () => {
      entered.resolve();
      await stall.promise;
    });
    send({ type: "input", data: "x".repeat(TERMINAL_INPUT_MAX_BATCH_BYTES) });
    await entered.promise;
    const chunk = "y".repeat(16_000);
    for (let total = 0; total <= TERMINAL_INPUT_MAX_BUFFERED_BYTES; total += chunk.length) {
      send({ type: "input", data: chunk });
    }
    expect(viewer.readyState).toBe(3);
    expect(viewer.events().at(-1)).toEqual({ type: "error", code: "terminal_busy" });
    stall.resolve();
    await waitFor(() => mocks.managedCleanup.mock.calls.length === 1, "cleanup after overflow");
    expect(remote.sent).toHaveLength(0);

    // Separate session: remote socket backpressure closes with terminal_busy before sending.
    mocks.checkMountAccess.mockReset().mockResolvedValue(undefined);
    mocks.managedCleanup.mockReset().mockResolvedValue(undefined);
    viewer = new FakeViewer();
    remotes = [];
    const second = await openSession();
    second.remote.bufferedAmount = 2_000_001;
    send({ type: "input", data: "hi" });
    await waitFor(() => viewer.readyState === 3, "remote backpressure close");
    expect(second.remote.sent).toHaveLength(0);
    expect(viewer.events().at(-1)).toEqual({ type: "error", code: "terminal_busy" });
  });

  it("rechecks mount access on each split chunk and blocks writes after revoke", async () => {
    const { remote } = await openSession();
    let calls = 0;
    mocks.checkMountAccess.mockImplementation(async () => {
      calls++;
      if (calls === 2) throw Object.assign(new Error("revoked"), { code: "terminal_forbidden" });
    });
    // 10,000 3-byte chars = 30,000 UTF-8 bytes -> splits into two <=16,384 byte chunks.
    send({ type: "input", data: "你".repeat(10_000) });
    await waitFor(() => viewer.readyState === 3, "revoked close");
    const sent = decodeSent(remote.sent);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.kind).toBe("stdin");
    expect(Buffer.byteLength(String(sent[0]?.value), "utf8")).toBeLessThanOrEqual(TERMINAL_INPUT_MAX_BATCH_BYTES);
    expect(sent[0]?.value).not.toContain("\uFFFD");
    expect(viewer.events().at(-1)).toEqual({ type: "error", code: "terminal_forbidden" });
  });

  it("rechecks session auth on control/interrupt/close and rejects takeover between batches", async () => {
    const { remote, terminalId } = await openSession();
    send({ type: "input", data: "ok" });
    await waitFor(() => remote.sent.length === 1, "first batch sent");

    // Takeover between batches rejects the next batch without sending to remote.
    const current = await findTerminal(userId, terminalId);
    expect(current.controller).toBe("user");
    await controlTerminal(scope, "sb-1", terminalId, "other-tab", "user");
    send({ type: "input", data: "blocked" });
    await waitFor(() => viewer.readyState === 3, "takeover close");
    expect(decodeSent(remote.sent)).toEqual([{ kind: "stdin", value: "ok" }]);
    expect(viewer.events().at(-1)).toEqual({ type: "error", code: "terminal_taken" });

    // Session revoke blocks control/interrupt/close on the next dispatch.
    for (const msg of [
      { type: "control", controller: "agent" },
      { type: "interrupt" },
      { type: "close" },
    ] satisfies TerminalInput[]) {
      viewer = new FakeViewer();
      remotes = [];
      ptyClose.mockClear();
      mocks.getSession.mockResolvedValue({ user: { id: userId } });
      const next = await openSession();
      mocks.getSession.mockResolvedValue(null);
      send(msg);
      await waitFor(() => viewer.readyState === 3, `revoked ${msg.type} close`);
      expect(next.remote.sent).toHaveLength(0);
      expect(ptyClose).not.toHaveBeenCalled();
      expect(viewer.events().at(-1)).toEqual({ type: "error", code: "terminal_forbidden" });
    }
  });
});
