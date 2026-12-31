import { describe, expect, it, vi } from "vitest";
import { createFrozenTools, executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import type { SandboxExecResult, SandboxInstance } from "../src/agent/sandbox.js";

function makeCtx(overrides: Partial<ToolContext>): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-1",
    permissionMode: "unrestricted",
    unattended: false,
    triggerSource: "web",
    workspaceId: "ws-1",
    workspacePrefix: "users/user-1/workspace",
    storage: {} as never,
    sandboxProvider: {
      enabled: true,
      create: vi.fn(),
    } as never,
    getSandbox: vi.fn(),
    savedApprovals: [],
    emit: vi.fn(),
    requestApproval: vi.fn().mockResolvedValue({ decision: "approved" }),
    ...overrides,
  };
}

describe("exec auto-background", () => {
  it.each([false, true])("cancels only one foreground process on a shared computer (auto=%s)", async (auto) => {
    const active = new Map<string, AbortSignal>();
    const pending = Promise.withResolvers<SandboxExecResult>();
    const started = Promise.withResolvers<void>();
    const sandbox = {
      renew: vi.fn(), kill: vi.fn(),
      exec: vi.fn((cmd: string, { signal }: { signal: AbortSignal }) => {
        active.set(cmd, signal);
        if (active.size === 2) started.resolve();
        return new Promise<SandboxExecResult>((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("cancelled")), { once: true });
          pending.promise.then(resolve, reject);
        });
      }),
    };
    const ctx = makeCtx({ getSandbox: vi.fn().mockResolvedValue(sandbox), runBackgroundExec: auto ? vi.fn() : undefined });
    const run = createFrozenTools(ctx).exec!.execute!;
    const one = new AbortController();
    const two = new AbortController();
    const a = run({ command: "a", ovo_target_device: "cloud" }, { toolCallId: "a", messages: [], abortSignal: one.signal });
    const b = run({ command: "b", ovo_target_device: "cloud" }, { toolCallId: "b", messages: [], abortSignal: two.signal });
    await started.promise;
    one.abort();
    await expect(a).resolves.toMatchObject({ ok: false });
    expect(active.get("a")?.aborted).toBe(true);
    expect(active.get("b")?.aborted).toBe(false);
    pending.resolve({ exitCode: 0, stdout: "b", stderr: "" });
    await expect(b).resolves.toMatchObject({ exitCode: 0, stdout: "b" });
    expect(sandbox.kill).not.toHaveBeenCalled();
  });

  it("reports a failed commit separately from successful execution and never repeats the command", async () => {
    const exec = vi.fn().mockResolvedValue({ exitCode: 0, stdout: "created", stderr: "" });
    const ctx = makeCtx({
      getSandbox: vi.fn().mockResolvedValue({ renew: vi.fn(), exec }),
      afterSandboxExec: vi.fn().mockRejectedValue(new Error("storage unavailable")),
    });
    expect(await executeFrozenTool(ctx, "exec", { ovo_target_device: "cloud", command: "touch a" }, "1"))
      .toMatchObject({ ok: false, exitCode: 0, executed: true, error: { code: "sync_failed" } });
    expect(exec).toHaveBeenCalledOnce();
  });

  it.each([false, true])("reacquires an expired sandbox once and syncs only the successful command (auto=%s)", async (auto) => {
    const expired = new Error("sandbox old not found");
    const result = { exitCode: 0, stdout: "fresh", stderr: "", timedOut: false };
    const renew = vi.fn().mockResolvedValue(undefined);
    const exec = vi.fn().mockRejectedValueOnce(expired).mockResolvedValueOnce(result);
    const getSandbox = vi.fn().mockResolvedValue({ renew, exec });
    const invalidateSandbox = vi.fn().mockResolvedValue(undefined);
    const afterSandboxExec = vi.fn().mockResolvedValue(undefined);
    const runBackgroundExec = vi.fn();
    const ctx = makeCtx({
      getSandbox, invalidateSandbox, afterSandboxExec,
      runBackgroundExec: auto ? runBackgroundExec : undefined,
    });
    expect(await executeFrozenTool(ctx, "exec", { ovo_target_device: "cloud", command: "pwd" }, "retry")).toEqual(result);
    expect(invalidateSandbox).toHaveBeenCalledTimes(1);
    expect(getSandbox).toHaveBeenCalledTimes(2);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(afterSandboxExec).toHaveBeenCalledTimes(1);
    expect(runBackgroundExec).not.toHaveBeenCalled();
  });

  it.each([false, true])("never retries arbitrary command failures (auto=%s)", async (auto) => {
    const exec = vi.fn().mockRejectedValue(new Error("workdir: no such file or directory"));
    const invalidateSandbox = vi.fn();
    const ctx = makeCtx({
      getSandbox: vi.fn().mockResolvedValue({ renew: vi.fn(), exec }),
      invalidateSandbox,
      runBackgroundExec: auto ? vi.fn() : undefined,
    });
    const out = await executeFrozenTool(ctx, "exec", { ovo_target_device: "cloud", command: "pwd", cwd: "/missing" }, "once");
    expect(out).toMatchObject({ ok: false, error: { code: "workdir_not_found" } });
    expect(exec).toHaveBeenCalledTimes(1);
    expect(invalidateSandbox).not.toHaveBeenCalled();
  });

  it("returns fast cloud commands inline without creating a background task", async () => {
    const afterSandboxExec = vi.fn().mockResolvedValue(undefined);
    const runBackgroundExec = vi.fn();
    const sandbox = {
      renew: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn().mockResolvedValue({
        exitCode: 0,
        stdout: "hello",
        stderr: "",
        timedOut: false,
      } satisfies SandboxExecResult),
    } as unknown as SandboxInstance;
    const tools = createFrozenTools(
      makeCtx({
        getSandbox: vi.fn().mockResolvedValue(sandbox),
        afterSandboxExec,
        runBackgroundExec,
        autoBackgroundMs: 50,
      }),
    );

    const out = await (tools.exec as { execute: (a: unknown, o: unknown) => Promise<unknown> }).execute(
      { ovo_target_device: "cloud", command: "echo hello" },
      { toolCallId: "tc-1", messages: [] },
    );
    expect(out).toMatchObject({ exitCode: 0, stdout: "hello" });
    expect(runBackgroundExec).not.toHaveBeenCalled();
    expect(afterSandboxExec).toHaveBeenCalledTimes(1);
  });

  it("adopts slow running cloud exec into background without restarting or killing it", async () => {
    let resolveCmd!: (v: SandboxExecResult) => void;
    const execPromise = new Promise<SandboxExecResult>((resolve) => {
      resolveCmd = resolve;
    });
    const sandboxExec = vi.fn().mockReturnValue(execPromise);
    const sandbox = {
      renew: vi.fn().mockResolvedValue(undefined),
      exec: sandboxExec,
    } as unknown as SandboxInstance;
    let adoptedSignal: AbortSignal | undefined;
    let adoptedPromise: Promise<SandboxExecResult> | undefined;
    const runBackgroundExec = vi.fn().mockImplementation(async (input) => {
      adoptedSignal = input.adopted?.abort.signal;
      adoptedPromise = input.adopted?.promise;
      return { ok: true, taskId: "bg-1", status: "running" as const, note: "bg" };
    });

    const tools = createFrozenTools(
      makeCtx({
        getSandbox: vi.fn().mockResolvedValue(sandbox),
        runBackgroundExec,
        autoBackgroundMs: 20,
      }),
    );

    const out = await (tools.exec as { execute: (a: unknown, o: unknown) => Promise<unknown> }).execute(
      { ovo_target_device: "cloud", command: "python3 -u crawl.py", timeout_seconds: 920 },
      { toolCallId: "tc-2", messages: [] },
    );

    expect(out).toMatchObject({
      ok: true,
      taskId: "bg-1",
      status: "running",
      autoBackgrounded: true,
    });
    expect(sandboxExec).toHaveBeenCalledTimes(1);
    expect(sandboxExec).toHaveBeenCalledWith(
      "python3 -u crawl.py",
      expect.objectContaining({ timeoutSeconds: 920 }),
    );
    expect(runBackgroundExec).toHaveBeenCalledTimes(1);
    expect(adoptedSignal?.aborted).toBe(false);
    resolveCmd({ exitCode: 0, stdout: "done", stderr: "", timedOut: false });
    await expect(adoptedPromise).resolves.toMatchObject({ exitCode: 0, stdout: "done" });
  });

  it("keeps awaiting the running command if background slot reservation fails", async () => {
    const afterSandboxExec = vi.fn().mockResolvedValue(undefined);
    const sandbox = {
      renew: vi.fn().mockResolvedValue(undefined),
      exec: vi.fn().mockImplementation(
        () =>
          new Promise<SandboxExecResult>((resolve) =>
            setTimeout(
              () => resolve({ exitCode: 0, stdout: "finished", stderr: "", timedOut: false }),
              40,
            ),
          ),
      ),
    } as unknown as SandboxInstance;
    const runBackgroundExec = vi.fn().mockResolvedValue({
      ok: false,
      error: { code: "max_tasks", message: "limit reached" },
    });

    const tools = createFrozenTools(
      makeCtx({
        getSandbox: vi.fn().mockResolvedValue(sandbox),
        afterSandboxExec,
        runBackgroundExec,
        autoBackgroundMs: 10,
      }),
    );

    const out = await (tools.exec as { execute: (a: unknown, o: unknown) => Promise<unknown> }).execute(
      { ovo_target_device: "cloud", command: "sleep 0.04 && echo finished" },
      { toolCallId: "tc-3", messages: [] },
    );
    expect(runBackgroundExec).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ exitCode: 0, stdout: "finished" });
    expect(afterSandboxExec).toHaveBeenCalledTimes(1);
  });
});
