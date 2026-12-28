import { describe, expect, it, vi } from "vitest";
import { createFrozenTools, type ToolContext } from "../src/agent/tools.js";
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
      { command: "echo hello" },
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
      { command: "python3 -u crawl.py", timeout_seconds: 920 },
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
      { command: "sleep 0.04 && echo finished" },
      { toolCallId: "tc-3", messages: [] },
    );
    expect(runBackgroundExec).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ exitCode: 0, stdout: "finished" });
    expect(afterSandboxExec).toHaveBeenCalledTimes(1);
  });
});
