import { stripVTControlCharacters } from "node:util";
import { PermissionModeSchema, TerminalSummarySchema, type TerminalSummary } from "@helloovo/shared";
import { z } from "zod";
import { getRedisClient, withRedisLock } from "../infra/redis.js";
import { checkMountAccess, computerKey, type ComputerScope } from "./computer-scope.js";
import { requireComputeTime, watchComputeTime } from "./compute-usage.js";
import { getWarmSandboxForConversation } from "./sandbox-registry.js";
import type { SandboxInstance } from "./sandbox.js";
import { ptyOutput, stdin, type PtyClient } from "./execd-pty.js";
import { SANDBOX_DEFAULT_MOUNT_PATH } from "./sandbox-sync.js";

const record = TerminalSummarySchema.extend({
  sandboxId: z.string(), remote: z.uuid(), scope: z.string(), conversationId: z.string(),
  permissionMode: PermissionModeSchema, webToken: z.string().optional(), activeCommand: z.uuid().optional(),
});
export type ComputerTerminal = z.infer<typeof record>;
export const terminalError = (code = "terminal_unavailable") => Object.assign(new Error(code), { code });
const ttl = 1800;
const sessions = (user: string) => "ovo:terminals:" + user;

export function terminalSummary({ id, controller, createdAt, expiresAt }: ComputerTerminal): TerminalSummary {
  return { id, controller, createdAt, expiresAt };
}

export async function activeTerminals(userId: string, attached?: { sandboxId: string; client: PtyClient }) {
  const redis = getRedisClient();
  const rows = await redis.hgetall(sessions(userId));
  const live: ComputerTerminal[] = [];
  for (const [id, raw] of Object.entries(rows)) {
    const session = record.parse(JSON.parse(raw));
    const binding = await getWarmSandboxForConversation(session.scope);
    if (binding?.sandboxId !== session.sandboxId || binding.userId !== userId) {
      await redis.hdel(sessions(userId), id);
    } else if (session.expiresAt <= Date.now()) {
      if (attached?.sandboxId === session.sandboxId) {
        await attached.client.close(session.remote);
        await redis.hdel(sessions(userId), id);
      }
    } else live.push(session);
  }
  return live.sort((a,b) => a.createdAt - b.createdAt);
}

export async function findTerminal(user: string, id: string) {
  const raw = await getRedisClient().hget(sessions(user), id);
  if (!raw) throw terminalError("terminal_gone");
  const session = record.parse(JSON.parse(raw));
  if (session.expiresAt <= Date.now()) throw terminalError("terminal_expired");
  return session;
}

async function store(user: string, session: ComputerTerminal) {
  const redis = getRedisClient();
  await redis.hset(sessions(user), session.id, JSON.stringify(session));
  await redis.expire(sessions(user), ttl + 60);
  return session;
}

export const forgetTerminal = (user: string, id: string) => getRedisClient().hdel(sessions(user), id);

export async function openTerminal(
  scope: ComputerScope, sandbox: SandboxInstance, client: PtyClient, conversationId: string,
  controller: "user" | "agent", cwd = SANDBOX_DEFAULT_MOUNT_PATH,
) {
  const key = computerKey(scope);
  if (!key || scope.audience !== "personal") throw terminalError("terminal_forbidden");
  return withRedisLock(sessions(scope.userId) + ":open", async () => {
    await checkMountAccess(scope);
    const warm = await getWarmSandboxForConversation(key);
    if (warm?.sandboxId !== sandbox.id || warm.userId !== scope.userId) throw terminalError("terminal_unavailable");
    if ((await activeTerminals(scope.userId, { sandboxId: sandbox.id, client })).length >= 6) throw terminalError("terminal_limit");
    const remote = await client.create(cwd);
    const createdAt = Date.now();
    try {
      return await store(scope.userId, {
        id: crypto.randomUUID(), remote, scope: key, sandboxId: sandbox.id, permissionMode: scope.permissionMode,
        controller, conversationId, createdAt, expiresAt: createdAt + 1000 * ttl,
      });
    } catch (error) {
      await client.close(remote).catch(() => console.warn("[terminal] pending session cleanup failed"));
      throw error;
    }
  });
}

export async function verifyTerminal(session: ComputerTerminal, scope: ComputerScope, sandboxId: string) {
  if (scope.audience !== "personal" || computerKey(scope) !== session.scope || session.sandboxId !== sandboxId) {
    throw terminalError("terminal_gone");
  }
  await checkMountAccess(scope);
  const binding = await getWarmSandboxForConversation(session.scope);
  if (!binding || binding.userId !== scope.userId || binding.sandboxId !== sandboxId) throw terminalError("terminal_gone");
}

export function withTerminal<T>(scope: ComputerScope, sandboxId: string, id: string, fn: (s: ComputerTerminal) => Promise<T>) {
  return withRedisLock(sessions(scope.userId) + ":" + id, async check => {
    const session = await findTerminal(scope.userId, id);
    await verifyTerminal(session, scope, sandboxId);
    await check();
    return fn(session);
  }, { ttlSeconds: 15, waitMs: 10_000, retryMs: 20, renew: true });
}

/** Only a verified Web session can grant or withdraw the agent's input right. */
export function controlTerminal(scope: ComputerScope, sandboxId: string, id: string, webToken: string,
  target?: "user" | "agent") {
  return withTerminal(scope, sandboxId, id, async current => {
    if (target === "agent" && current.webToken !== webToken) throw terminalError("terminal_taken");
    const controller = target ?? current.controller;
    if (!target && controller === "agent") return current;
    return store(scope.userId, { ...current, controller, activeCommand: undefined, webToken: controller === "user" ? webToken : undefined });
  });
}

export async function runTerminalCommand(
  sandbox: SandboxInstance, scope: ComputerScope, conversationId: string,
  input: { id: string; command: string; cwd?: string; timeoutSeconds: number }, signal?: AbortSignal,
) {
  if (!sandbox.terminal || scope.audience !== "personal" || scope.permissionMode === "plan") throw terminalError("terminal_forbidden");
  signal?.throwIfAborted();
  const marker = "ovo-" + crypto.randomUUID();
  const quoted = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
  // One shell line keeps read prompts interactive. The marker never appears literally in the echo.
  const script = (input.cwd ? "cd -- " + quoted(input.cwd) + " && " : "") + "eval " + quoted(input.command);
  const line = script + "; printf '\\036" + marker + ":%s\\037\\n' \"$?\"\r";
  if (Buffer.byteLength(line) > 4000 || /[\x00-\x09\x0b-\x1f\x7f]/.test(script)) {
    throw terminalError("terminal_command_invalid");
  }
  if (input.id !== "new" && !z.uuid().safeParse(input.id).success) throw terminalError("terminal_gone");
  const client = await sandbox.terminal();
  const s = input.id === "new" ? await openTerminal(scope, sandbox, client, conversationId, "agent", input.cwd)
    : await findTerminal(scope.userId, input.id);
  const permitted = (current: ComputerTerminal) => {
    if (current.conversationId !== conversationId || current.controller !== "agent") throw terminalError("terminal_taken");
  };
  await verifyTerminal(s, scope, sandbox.id);
  permitted(s);
  if (s.activeCommand) throw terminalError("terminal_busy");
  signal?.throwIfAborted();
  const remaining = await requireComputeTime(scope.userId, sandbox.id);
  signal?.throwIfAborted();
  const commandId = crypto.randomUUID();
  const result = await new Promise<Record<string, unknown>>((resolve) => {
    const ws = client.socket(s.remote, "holder");
    const decoder = new TextDecoder();
    let output = "", sent = false, ended = false;
    const finish = (code?: string, exitCode?: number) => {
      if (ended) return;
      ended = true; clearTimeout(timer); stopMeter(); signal?.removeEventListener("abort", abort);
      ws.close();
      resolve({ ok: !code && exitCode === 0, terminal_id: s.id, executed: sent,
        ...(code && { error: { code, message: sent ? "Input was sent. Inspect the terminal before doing anything else. Do not replay." : "No input sent." } }),
        exitCode, stdout: stripVTControlCharacters(output).slice(-32000) });
    };
    const stopMeter = watchComputeTime(scope.userId, sandbox.id, remaining, () => finish("computer_time_exhausted"));
    const abort = () => finish("cancelled");
    const timer = setTimeout(() => finish("terminal_timeout"), Math.min(input.timeoutSeconds * 1000, s.expiresAt - Date.now()));
    signal?.addEventListener("abort", abort, { once: true });
    ws.on("error", () => finish("terminal_unavailable"));
    ws.on("close", code => finish(code === 4001 ? "terminal_taken" : "terminal_closed"));
    ws.on("message", (data, binary) => {
      if (binary && sent && Buffer.isBuffer(data)) {
        const frame = ptyOutput(data, 0);
        if (!frame || data[0] === 3) return;
        output = (output + decoder.decode(frame.data, { stream: true })).slice(-64000);
        const found = new RegExp("\\x1e" + marker + ":(\\d+)\\x1f").exec(output);
        if (found) { output = output.slice(0, found.index); finish(undefined, Number(found[1])); }
      } else if (!binary) {
        let event;
        try { event = JSON.parse(data.toString()); } catch { finish("terminal_protocol"); return; }
        if (event.type === "exit") {
          void forgetTerminal(scope.userId, s.id).catch(() => console.warn("[terminal] exited session cleanup failed"));
          finish("terminal_closed");
          return;
        }
        if (sent || event.type !== "connected") return;
        if (event.role !== "holder") return finish("terminal_taken");
        void withTerminal(scope, sandbox.id, s.id, async current => {
          permitted(current);
          if (ended || sent || signal?.aborted) return;
          if (current.activeCommand) throw terminalError("terminal_busy");
          await requireComputeTime(scope.userId, sandbox.id);
          if (ended || signal?.aborted) return;
          // Persist the claim before sending. Even a crashed replica cannot cause
          // the next command to become input to an unfinished interactive prompt.
          await store(scope.userId, { ...current, activeCommand: commandId });
          if (!ended && !signal?.aborted && ws.readyState === 1) { ws.send(stdin(line)); sent = true; }
        }).catch((error: unknown) => {
          const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
          finish(/^terminal_\w+$/.test(code) || code === "computer_time_exhausted" ? code : "terminal_unavailable");
        });
      }
    });
  });
  try {
    await withTerminal(scope, sandbox.id, s.id, async current => {
      // A human takeover (including a subsequent handback) invalidates our claim.
      if (current.activeCommand !== commandId) return;
      const uncertain = result.executed && result.error;
      await store(scope.userId, { ...current, activeCommand: undefined,
        ...(uncertain ? { controller: "user", webToken: undefined } as const : {}) });
    });
  } catch (error) {
    // Never turn an executed command into a retryable pre-dispatch failure.
    console.warn("[terminal] command ownership could not be released", error);
  }
  return result;
}
