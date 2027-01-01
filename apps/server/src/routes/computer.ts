import { upgradeWebSocket } from "@hono/node-server";
import { Hono } from "hono";
import { and, desc, eq } from "drizzle-orm";
import { TerminalInputSchema, TerminalQuerySchema, type ComputerStatus, type TerminalEvent, type TerminalInput } from "@helloovo/shared";
import type WebSocket from "ws";
import { getActiveBackgroundTaskLogTailAsync, getBackgroundTaskForUser } from "../agent/background-tasks.js";
import { computeUsage, requireComputeTime, watchComputeTime } from "../agent/compute-usage.js";
import { loadComputerScope } from "../agent/computer-scope.js";
import { ptyOutput, stdin, type PtyClient } from "../agent/execd-pty.js";
import { createManagedSandbox, type ManagedSandbox } from "../agent/managed-sandbox.js";
import { createSandboxProvider } from "../agent/sandbox.js";
import { computerActivity } from "../agent/sandbox-registry.js";
import {
  activeTerminals, controlTerminal, findTerminal, forgetTerminal, openTerminal, terminalError,
  terminalSummary, verifyTerminal, withTerminal, type ComputerTerminal,
} from "../agent/terminals.js";
import { auth } from "../auth/index.js";
import { config } from "../config.js";
import { getOrCreateMainConversation } from "../db/conversation-repo.js";
import { db } from "../db/index.js";
import { backgroundTasks } from "../db/schema.js";
import { workspaceStorage } from "../storage/index.js";
import { getUserWorkspaceUsage } from "../storage/quota.js";
import { handleRouteError, requireUser } from "./helpers.js";
import { createTerminalInputQueue } from "./terminal-input-queue.js";

const MAX_TERMINAL_REMOTE_BUFFERED_BYTES = 2_000_000;

export const computerRoutes = new Hono();
computerRoutes.onError((err, c) => handleRouteError(c, err));

computerRoutes.get("/api/computer", async c => {
  const { id } = await requireUser(c);
  c.header("Cache-Control", "private, no-store");
  const provider = createSandboxProvider();
  const [tasks, terminals, state, usage] = await Promise.all([
    db.select({ id: backgroundTasks.id, label: backgroundTasks.label,
      conversationId: backgroundTasks.conversationId, targetDevice: backgroundTasks.targetDevice,
      status: backgroundTasks.status, startedAt: backgroundTasks.startedAt, finishedAt: backgroundTasks.finishedAt })
      .from(backgroundTasks).where(and(eq(backgroundTasks.userId, id), eq(backgroundTasks.kind, "exec")))
      .orderBy(desc(eq(backgroundTasks.status, "running")), desc(backgroundTasks.startedAt)).limit(40),
    activeTerminals(id), provider.enabled ? computerActivity(id) : "disabled" as const, computeUsage(id),
  ]);
  const body: ComputerStatus = {
    state, idleSeconds: provider.warmTtlSeconds ?? 0,
    ...(usage && { compute: {
      usedSeconds: Math.floor(usage.usedMs / 1000), limitSeconds: usage.limitSeconds, resetAt: usage.resetAt,
    } }),
    terminals: terminals.map(terminalSummary),
    tasks: tasks.map(t => ({ ...t, kind: "exec", startedAt: t.startedAt.toISOString(), finishedAt: t.finishedAt?.toISOString() ?? null })),
  };
  if (c.req.query("usage") === "1") {
    const disk = await getUserWorkspaceUsage(id, workspaceStorage);
    body.storage = {
      usedBytes: disk.usedBytes, limitBytes: config.workspaceQuotaBytes,
      environmentPersistent: Boolean(config.encryptionKey && provider.enabled && config.persistComputerHome),
      savedAt: disk.savedAt?.toISOString() ?? null,
    };
  }
  return c.json(body);
});

computerRoutes.get("/api/computer/commands/:id", async c => {
  const user = await requireUser(c);
  c.header("Cache-Control", "private, no-store");
  const task = await getBackgroundTaskForUser(c.req.param("id"), user.id);
  if (task?.kind !== "exec") return c.json({ error: { code: "not_found", message: "Command not found" } }, 404);
  const tail = task.status === "running" ? await getActiveBackgroundTaskLogTailAsync(task.id) : null;
  return c.json({ status: task.status, output: tail ?? task.resultSummary ?? "", error: task.errorMessage });
});

export function terminalOriginAllowed(origin?: string) {
  return Boolean(origin && (origin === new URL(config.publicBaseUrl).origin ||
    (!config.isProduction && /^(http:\/\/(localhost|127\.0\.0\.1):5173)$/.test(origin))));
}

interface Viewer {
  send: (data: string | Uint8Array<ArrayBuffer>) => void;
  close: (code?: number) => void;
  readyState: number;
  raw?: unknown;
}

const liveViewers = new Set<() => Promise<void>>();
export async function drainComputerTerminals() {
  await Promise.all([...liveViewers].map(disconnect => disconnect()));
}

computerRoutes.get("/ws/computer/terminal", async (c, next) => {
  if (!terminalOriginAllowed(c.req.header("origin"))) return c.body(null, 403);
  const query = TerminalQuerySchema.safeParse(c.req.query());
  if (!query.success || c.req.header("upgrade")?.toLowerCase() !== "websocket") return c.body(null, 400);
  const getUser = async () => (await auth.api.getSession({
    headers: c.req.raw.headers, query: { disableCookieCache: true, disableRefresh: true },
  }))?.user.id;
  const user = await getUser();
  if (!user) return c.body(null, 401);
  const provider = createSandboxProvider();
  if (!provider.enabled || !provider.warmTtlSeconds) return c.body(null, 503);
  const userId = user;
  const idleMs = Math.min(provider.warmTtlSeconds, 300) * 1000;
  const webToken = crypto.randomUUID();
  let terminal: ComputerTerminal;
  let client: PtyClient, managed: ManagedSandbox, remote: WebSocket | undefined;
  let computer: Awaited<ReturnType<typeof loadComputerScope>>;
  let viewer: Viewer;
  let offset = query.data.since, closed = false, attached = false;
  let lastInput = Date.now(), pending = 0, dirty = false;
  let timer: ReturnType<typeof setInterval>;
  let chain = Promise.resolve();
  const notify = (event: TerminalEvent) => {
    if (!closed && viewer?.readyState === 1) viewer.send(JSON.stringify(event));
  };
  let cleanup: Promise<void> | undefined;
  let stopMeter: (() => void) | undefined;
  const disconnect = async () => { close(); await cleanup; };
  const close = (code?: string) => {
    if (closed) return;
    if (code) notify({ type: "error", code });
    closed = true;
    clearInterval(timer);
    inputQueue.clear();
    stopMeter?.();
    remote?.close();
    if (viewer?.readyState === 1) viewer.close(code ? 4000 : 1000);
    cleanup = chain.then(() => managed?.cleanup()).catch(() => console.warn("[terminal] failed to release computer"))
      .finally(() => liveViewers.delete(disconnect));
  };
  const enqueue = (fn: () => Promise<void>): Promise<void> => {
    if (closed) return Promise.resolve();
    if (++pending > 128) { close("terminal_busy"); return Promise.resolve(); }
    const task = chain.then(() => closed ? undefined : fn()).catch((error: unknown) => {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      close(/^terminal_\w+$/.test(code) || code === "computer_time_exhausted" ? code : "terminal_unavailable");
    }).finally(() => { pending--; });
    chain = task;
    return task;
  };
  const inputQueue = createTerminalInputQueue({
    dispatch: msg => enqueue(() => input(msg)),
    onOverflow: () => close("terminal_busy"),
  });
  const attach = () => {
    if (closed) return;
    const prior = remote;
    attached = false;
    const role = terminal.controller;
    const ws = client.socket(terminal.remote, role === "agent" ? "viewer" : "takeover", offset);
    remote = ws;
    prior?.close();
    ws.on("error", () => { if (ws === remote) close("terminal_unavailable"); });
    ws.on("close", code => { if (ws === remote) close(code === 4001 ? "terminal_taken" : "terminal_closed"); });
    ws.on("message", (raw, binary) => {
      if (closed || ws !== remote) return;
      if (binary && Buffer.isBuffer(raw)) {
        const frame = ptyOutput(raw, offset);
        if (!frame) return;
        if ((viewer.raw as WebSocket | undefined)?.bufferedAmount && (viewer.raw as WebSocket).bufferedAmount > 2_000_000) {
          return close("terminal_busy");
        }
        const payload = Buffer.allocUnsafe(8 + frame.data.length);
        payload.writeBigUInt64BE(BigInt(frame.offset));
        frame.data.copy(payload, 8);
        viewer.send(payload);
        offset = frame.next;
      } else {
        let event;
        try { event = JSON.parse(raw.toString()); } catch { close("terminal_protocol"); return; }
        if (event.type === "connected") {
          attached = true; notify({ type: "ready", id: terminal.id, controller: role });
        } else if (event.type === "exit") {
          void forgetTerminal(userId, terminal.id).catch(() => console.warn("[terminal] failed to forget closed session"));
          notify({ type: "exit" }); close();
        }
      }
    });
  };
  const save = async (manual: boolean) => {
    try {
      await managed.afterSandboxExec();
      dirty = false;
      if (manual) notify({ type: "saved" });
    } catch { notify({ type: "error", code: "sync_failed" }); }
  };
  const finish = async (expired = false) => {
    const ws = remote;
    remote = undefined;
    attached = false;
    ws?.close();
    await client.close(terminal.remote);
    await forgetTerminal(userId, terminal.id);
    if (expired) return close("terminal_expired");
    notify({ type: "exit" }); close();
  };
  const check = async () => {
    if (await getUser() !== userId) throw terminalError("terminal_forbidden");
    if (Date.now() >= terminal.expiresAt) return finish(true);
    if (Date.now() - lastInput >= idleMs) return close("terminal_idle");
    await requireComputeTime(userId, terminal.sandboxId);
    const latest = await findTerminal(userId, terminal.id);
    await verifyTerminal(latest, computer, terminal.sandboxId);
    if (latest.controller === "user" && latest.webToken !== webToken) {
      if (latest.webToken || terminal.controller === "user") throw terminalError("terminal_taken");
      // The agent disconnected without seeing the exit status. Let a viewer take over.
      terminal = await controlTerminal(computer, terminal.sandboxId, terminal.id, webToken);
      attach();
    }
    if (dirty && Date.now() - lastInput > 1500) await save(false);
  };
  const init = async () => {
    const found = query.data.session === "new" ? undefined : await findTerminal(userId, query.data.session);
    const main = found ?? await getOrCreateMainConversation(userId);
    const conversationId = found?.conversationId ?? main.id;
    computer = await loadComputerScope({ userId, conversationId, permissionMode: main.permissionMode, triggerSource: "web" }, false);
    if (found) await verifyTerminal(found, computer, found.sandboxId);
    managed = createManagedSandbox({
      userId, conversationId, computer, warm: true, workspaceId: computer.workspaceId, workspacePrefix: computer.workspacePrefix,
      storage: workspaceStorage, sandboxProvider: provider, registerRunId: "terminal:" + webToken,
    });
    const sandbox = await managed.getSandbox();
    if (closed || !sandbox.terminal) throw terminalError();
    client = await sandbox.terminal();
    if (closed) return;
    const created = found ?? await openTerminal(computer, sandbox, client, conversationId, "user");
    if (!closed) terminal = await controlTerminal(computer, sandbox.id, created.id, webToken);
    if (closed) {
      if (!found) { await client.close(created.remote); await forgetTerminal(userId, created.id); }
      return;
    }
    const remaining = await requireComputeTime(userId, sandbox.id);
    if (closed) return;
    stopMeter = watchComputeTime(userId, sandbox.id, remaining, () => close("computer_time_exhausted"));
    attach();
    timer = setInterval(() => enqueue(check), 8_000);
    timer.unref();
  };
  const input = async (msg: TerminalInput) => {
    if (closed || !attached || !terminal) return;
    if (Date.now() >= terminal.expiresAt) return finish(true);
    if (msg.type === "control" || msg.type === "close" || msg.type === "interrupt") {
      if (await getUser() !== userId) throw terminalError("terminal_forbidden");
    }
    if (msg.type === "control") {
      if (msg.controller === terminal.controller) return notify({ type: "control", controller: terminal.controller });
      terminal = await controlTerminal(computer, terminal.sandboxId, terminal.id, webToken, msg.controller);
      lastInput = Date.now();
      attach();
      return;
    }
    await withTerminal(computer, terminal.sandboxId, terminal.id, async current => {
      if (current.controller !== "user" || current.webToken !== webToken) throw terminalError("terminal_taken");
      if (msg.type === "close") return finish();
      if (msg.type === "save") return;
      if (closed || !remote || remote.readyState !== 1) throw terminalError();
      if ((remote.bufferedAmount ?? 0) > MAX_TERMINAL_REMOTE_BUFFERED_BYTES) throw terminalError("terminal_busy");
      if (msg.type !== "resize") { lastInput = Date.now(); dirty = true; }
      remote.send(msg.type === "input" ? stdin(msg.data) : JSON.stringify(msg.type === "interrupt"
        ? { type: "signal", signal: "SIGINT" } : msg));
    });
    if (msg.type === "save") await save(true);
  };
  return upgradeWebSocket(() => ({
    onOpen(_, ws) { viewer = ws; liveViewers.add(disconnect); enqueue(init); },
    onMessage(event) {
      if (typeof event.data !== "string" || event.data.length > 65536) return close("terminal_protocol");
      try {
        const msg = TerminalInputSchema.parse(JSON.parse(event.data));
        inputQueue.push(msg);
      } catch { close("terminal_protocol"); }
    },
    onClose() { close(); },
    onError() { close("terminal_closed"); },
  }))(c, next);
});
