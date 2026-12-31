import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { computerKey, type ComputerScope } from "../src/agent/computer-scope.js";
import type { PtyClient } from "../src/agent/execd-pty.js";
import type { SandboxInstance } from "../src/agent/sandbox.js";
import { activeTerminals, controlTerminal, findTerminal, openTerminal, runTerminalCommand, verifyTerminal } from "../src/agent/terminals.js";

const { checkMountAccess, getWarmSandboxForConversation, warmBindings } = vi.hoisted(() => {
  const warmBindings = new Map<string, { sandboxId: string; userId: string }>();
  return {
    warmBindings, checkMountAccess: vi.fn(async (_scope: ComputerScope) => {}),
    getWarmSandboxForConversation: vi.fn(async (key: string) => warmBindings.get(key) ?? null),
  };
});
vi.mock("../src/agent/sandbox-registry.js", () => ({ getWarmSandboxForConversation }));
vi.mock("../src/agent/computer-scope.js", async (orig) => ({ ...(await orig<typeof import("../src/agent/computer-scope.js")>()), checkMountAccess }));

function queue<T>() {
  const items: T[] = [], waiters: Array<(v: T) => void> = [];
  let idx = 0;
  return {
    items, push(v: T) { items.push(v); const w = waiters.shift(); if (w) { idx++; w(v); } },
    next(): Promise<T> { const v = items[idx]; return v !== undefined ? (idx++, Promise.resolve(v)) : new Promise((r) => waiters.push(r)); },
  };
}

class FakeWs extends EventEmitter {
  readyState = 1;
  closed = 0;
  private q = queue<Buffer>();
  get sent() { return this.q.items; }
  send(data: Buffer) { this.q.push(data); }
  nextSend() { return this.q.next(); }
  close(code = 1000) { if (this.readyState !== 3) { this.readyState = 3; this.closed++; this.emit("close", code); } }
  connect(role: "holder" | "viewer" = "holder") { this.emit("message", Buffer.from(JSON.stringify({ type: "connected", role })), false); }
  chunk(data: Buffer, ch: 1 | 2 = 1) { this.emit("message", Buffer.concat([Buffer.of(ch), data]), true); }
}

function makeEnv(id = "sb-1", overrides: Partial<ComputerScope> = {}) {
  const q = queue<FakeWs>();
  const pty: PtyClient = {
    create: vi.fn(async () => crypto.randomUUID()), status: vi.fn(async () => ({ running: true, output_offset: 0 })), close: vi.fn(async () => {}),
    socket: vi.fn(() => { const ws = new FakeWs(); q.push(ws); return ws as unknown as ReturnType<PtyClient["socket"]>; }),
  };
  const userId = overrides.userId ?? "u1";
  const scope: ComputerScope = {
    userId, audience: "personal", permissionMode: "build", workspaceId: `ws-${userId}`, workspacePrefix: `users/${userId}/default`, plans: [], ...overrides,
  };
  const sandbox: SandboxInstance = {
    id, terminal: async () => pty, exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }), readFile: async () => Buffer.alloc(0),
    writeFile: async () => {}, listFiles: async () => [], renew: async () => {}, kill: async () => {}, close: async () => {},
  };
  const key = computerKey(scope);
  if (key) warmBindings.set(key, { sandboxId: id, userId });
  const run = (termId: string, command: string, conv = "conv-1", sc = scope, sb = sandbox) =>
    runTerminalCommand(sb, sc, conv, { id: termId, command, timeoutSeconds: 5 });
  return { pty, sockets: q.items, nextSocket: () => q.next(), scope, sandbox, run };
}

function markerOf(raw: Buffer): string {
  expect(raw[0]).toBe(0);
  const m = /\\036(ovo-[0-9a-f-]+):/.exec(raw.subarray(1).toString("utf8"))?.[1];
  if (!m) throw new Error("missing command marker");
  return m;
}

describe("agent/terminals", () => {
  beforeEach(() => { warmBindings.clear(); checkMountAccess.mockReset().mockResolvedValue(undefined); getWarmSandboxForConversation.mockClear(); });

  it("decodes multi-chunk UTF-8 + split marker, ignores replay, and uniquely releases ownership", async () => {
    const { run, nextSocket } = makeEnv();
    const cmd = run("new", "echo ok");
    const ws = await nextSocket(); ws.connect();
    const marker = markerOf(await ws.nextSend());
    const [live] = await activeTerminals("u1");
    if (!live) throw new Error("expected active terminal");
    expect(live.activeCommand).toBeTruthy();
    const replay = Buffer.alloc(9); replay[0] = 3;
    ws.emit("message", Buffer.concat([replay, Buffer.from(`stale\x1e${marker}:9\x1f\n`)]), true);
    const full = Buffer.from(`\x1b[32m你好🚀\x1b[0m\n\x1e${marker}:0\x1f\n`, "utf8");
    ws.chunk(full.subarray(0, 7), 1); ws.chunk(full.subarray(7, 13), 2);
    ws.chunk(full.subarray(13, 30), 1); ws.chunk(full.subarray(30), 1);
    ws.chunk(Buffer.from("trailing"), 1); ws.emit("close", 1006);
    await expect(cmd).resolves.toEqual({ ok: true, terminal_id: live.id, executed: true, exitCode: 0, stdout: "你好🚀\n" });
    const state84 = await findTerminal("u1", live.id);
    expect(state84).not.toHaveProperty("activeCommand");
    expect(state84).toMatchObject({ controller: "agent" });
    expect(ws.closed).toBe(1); expect(checkMountAccess).toHaveBeenCalled();
  });

  it("handles web takeover, preserves token on stale agent kick, and verifies handback", async () => {
    const { pty, sandbox, scope, nextSocket, run } = makeEnv();
    const term = await openTerminal(scope, sandbox, pty, "conv-1", "agent");
    const cmd1 = run(term.id, "sleep 9");
    const ws1 = await nextSocket(); ws1.connect(); markerOf(await ws1.nextSend());
    expect(await controlTerminal(scope, sandbox.id, term.id, "web-1")).toMatchObject({ controller: "agent", activeCommand: expect.any(String) });
    expect(await controlTerminal(scope, sandbox.id, term.id, "web-1", "user")).toMatchObject({ controller: "user", webToken: "web-1", activeCommand: undefined });
    ws1.close(4001);
    await expect(cmd1).resolves.toMatchObject({ ok: false, terminal_id: term.id, executed: true, error: { code: "terminal_taken" } });
    const state97 = await findTerminal("u1", term.id);
    expect(state97).not.toHaveProperty("activeCommand");
    expect(state97).toMatchObject({ controller: "user", webToken: "web-1" });
    await expect(run(term.id, "pwd")).rejects.toMatchObject({ code: "terminal_taken" });
    await expect(controlTerminal(scope, sandbox.id, term.id, "web-other", "agent")).rejects.toMatchObject({ code: "terminal_taken" });
    expect(await controlTerminal(scope, sandbox.id, term.id, "web-1", "agent")).toMatchObject({ controller: "agent", webToken: undefined, activeCommand: undefined });
    const cmd2 = run(term.id, "echo hi");
    const ws2 = await nextSocket(); ws2.connect();
    ws2.chunk(Buffer.from(`hi\n\x1e${markerOf(await ws2.nextSend())}:0\x1f\n`));
    await expect(cmd2).resolves.toEqual({ ok: true, terminal_id: term.id, executed: true, exitCode: 0, stdout: "hi\n" });
  });

  it("rejects concurrent commands on the same PTY both in-flight and pre-socket", async () => {
    const { pty, sockets, sandbox, scope, nextSocket, run } = makeEnv();
    const term = await openTerminal(scope, sandbox, pty, "conv-1", "agent");
    const p1 = run(term.id, "echo 1"), p2 = run(term.id, "echo 2");
    const ws1 = await nextSocket(), ws2 = await nextSocket();
    ws1.connect();
    const m1 = markerOf(await ws1.nextSend());
    ws2.connect();
    await expect(p2).resolves.toMatchObject({ ok: false, terminal_id: term.id, executed: false, error: { code: "terminal_busy" } });
    expect(ws2.sent).toHaveLength(0); expect(ws2.closed).toBe(1);
    await expect(run(term.id, "echo 3")).rejects.toMatchObject({ code: "terminal_busy" });
    expect(sockets).toHaveLength(2);
    ws1.chunk(Buffer.from(`1\n\x1e${m1}:0\x1f\n`));
    await expect(p1).resolves.toEqual({ ok: true, terminal_id: term.id, executed: true, exitCode: 0, stdout: "1\n" });
    expect((await findTerminal("u1", term.id)).activeCommand).toBeUndefined();
  });

  it("returns control to user on disconnect after input, but keeps control before input", async () => {
    const { pty, sandbox, scope, nextSocket, run } = makeEnv();
    const term = await openTerminal(scope, sandbox, pty, "conv-1", "agent");
    const p0 = run(term.id, "echo pre");
    (await nextSocket()).emit("error", new Error("drop-before-send"));
    await expect(p0).resolves.toMatchObject({ ok: false, executed: false, error: { code: "terminal_unavailable" } });
    const state130 = await findTerminal("u1", term.id);
    expect(state130).not.toHaveProperty("activeCommand");
    expect(state130).toMatchObject({ controller: "agent" });
    const p1 = run(term.id, "long-cmd");
    const ws1 = await nextSocket(); ws1.connect(); markerOf(await ws1.nextSend());
    ws1.chunk(Buffer.from("partial")); ws1.close(1006);
    await expect(p1).resolves.toMatchObject({ ok: false, terminal_id: term.id, executed: true, error: { code: "terminal_closed" }, stdout: "partial" });
    const state135 = await findTerminal("u1", term.id);
    expect(state135).not.toHaveProperty("activeCommand");
    expect(state135).not.toHaveProperty("webToken");
    expect(state135).toMatchObject({ controller: "user" });
    await expect(run(term.id, "retry")).rejects.toMatchObject({ code: "terminal_taken" });
  });

  it("blocks cross-user, cross-conversation, cross-scope, cross-sandbox, plan/group, and revoked reuse", async () => {
    const { pty, sockets, sandbox, scope, run } = makeEnv("sb-1", { userId: "u1" });
    const other = makeEnv("sb-1", { userId: "u2" });
    const term = await openTerminal(scope, sandbox, pty, "conv-1", "agent");
    await expect(findTerminal("u2", term.id)).rejects.toMatchObject({ code: "terminal_gone" });
    await expect(controlTerminal(other.scope, "sb-1", term.id, "tok", "user")).rejects.toMatchObject({ code: "terminal_gone" });
    await expect(run(term.id, "id", "conv-1", other.scope)).rejects.toMatchObject({ code: "terminal_gone" });
    await expect(verifyTerminal(term, other.scope, "sb-1")).rejects.toMatchObject({ code: "terminal_gone" });
    await expect(run(term.id, "id", "conv-2")).rejects.toMatchObject({ code: "terminal_taken" });
    await expect(run(term.id, "id", "conv-1", { ...scope, permissionMode: "unrestricted" })).rejects.toMatchObject({ code: "terminal_gone" });
    await expect(run(term.id, "id", "conv-1", scope, { ...sandbox, id: "sb-2" })).rejects.toMatchObject({ code: "terminal_gone" });
    await expect(run(term.id, "id", "conv-1", { ...scope, permissionMode: "plan" })).rejects.toMatchObject({ code: "terminal_forbidden" });
    await expect(run(term.id, "id", "conv-1", { ...scope, audience: "group" })).rejects.toMatchObject({ code: "terminal_forbidden" });
    checkMountAccess.mockRejectedValueOnce(new Error("mount revoked"));
    await expect(run(term.id, "id")).rejects.toThrow("mount revoked");
    expect(sockets).toHaveLength(0);
  });
});
