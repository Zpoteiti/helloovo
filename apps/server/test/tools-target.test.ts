import { describe, expect, it, vi } from "vitest";
import {
  createFrozenTools,
  executeFrozenTool,
  type ToolContext,
} from "../src/agent/tools.js";

function baseCtx(overrides: Partial<ToolContext> = {}): ToolContext {
  return {
    runId: "run-1",
    conversationId: "conv-1",
    userId: "user-1",
    permissionMode: "build",
    unattended: false,
    triggerSource: "web",
    workspacePrefix: "ws",
    storage: {} as never,
    sandboxProvider: {
      enabled: false,
      kind: "disabled",
      create: async () => {
        throw new Error("disabled");
      },
    },
    getSandbox: async () => {
      throw new Error("disabled");
    },
    emit: () => ({}) as never,
    requestApproval: vi.fn(async () => ({ approved: true })),
    ...overrides,
  };
}

describe("ovo_target_device routing", () => {
  it("pins targets before policy and passes only the approved IDs to command, transfer and background dispatch", async () => {
    const bindDevice = vi.fn(async (name: string) => name === "A" ? "a/id1" : "b/id2");
    const callDeviceBuiltin = vi.fn();
    const fileTransfer = vi.fn();
    const runBackgroundExec = vi.fn();
    const ctx = baseCtx({ bindDevice, callDeviceBuiltin, fileTransfer, runBackgroundExec, resumingApproval: true });
    await executeFrozenTool(ctx, "exec", { command: "ls", ovo_target_device: "A" }, "1");
    expect(ctx.requestApproval).toHaveBeenCalledWith(expect.objectContaining({ targetDevice: "a/id1" }));
    expect(callDeviceBuiltin).toHaveBeenCalledWith("a/id1", "exec", { command: "ls" });
    await executeFrozenTool(ctx, "exec", { command: "ls", background: true, ovo_target_device: "B" }, "2");
    expect(runBackgroundExec).toHaveBeenCalledWith(expect.objectContaining({ targetDevice: "b/id2" }));
    await executeFrozenTool(ctx, "file_transfer", { src_device: "A", dst_device: "B", src_path: "x", dst_path: "y" }, "3");
    const targets = { src_device: "a/id1", dst_device: "b/id2" };
    expect(ctx.requestApproval).toHaveBeenLastCalledWith(expect.objectContaining({ args: expect.objectContaining(targets) }));
    expect(fileTransfer).toHaveBeenCalledWith(expect.objectContaining(targets));
  });

  it("blocks a shared device before policy when the binding cannot be verified", async () => {
    const bindDevice = vi.fn().mockRejectedValue(Object.assign(new Error("revoked"), { code: "forbidden" }));
    const callDeviceBuiltin = vi.fn();
    const ctx = baseCtx({ bindDevice, callDeviceBuiltin });
    expect(await executeFrozenTool(ctx, "exec", { command: "ls", ovo_target_device: "A" }, "1")).toMatchObject({
      ok: false, error: { code: "forbidden" },
    });
    expect(ctx.requestApproval).not.toHaveBeenCalled();
    expect(callDeviceBuiltin).not.toHaveBeenCalled();
  });

  it.each(["exec", "read_file", "write_file", "edit_file", "glob", "grep"])(
    "%s requires an explicit target before any I/O, approval or background dispatch",
    async (name) => {
      const getSandbox = vi.fn();
      const getWarmSandbox = vi.fn();
      const ensureReachable = vi.fn();
      const callDeviceBuiltin = vi.fn();
      const runBackgroundExec = vi.fn();
      const ctx = baseCtx({
        permissionMode: "unrestricted", getSandbox, getWarmSandbox, callDeviceBuiltin, runBackgroundExec,
        sandboxProvider: { ...baseCtx().sandboxProvider, enabled: true, ensureReachable },
      });
      const schema = createFrozenTools(ctx)[name]!.inputSchema;
      expect(await schema.jsonSchema).toMatchObject({ required: expect.arrayContaining(["ovo_target_device"]) });
      for (const target of [{}, { target_device: "cloud" }, ...[null, "", " ", "server", "Sandbox", 7].map(
        (ovo_target_device) => ({ ovo_target_device }),
      )]) {
        const result = await executeFrozenTool(ctx, name, {
          ...target, path: "a", command: "ls", background: true, pattern: "*",
        }, "missing-target");
        expect(result).toMatchObject({ ok: false, error: { code: "validation_error", message: expect.stringContaining("cloud") } });
      }
      for (const fn of [ctx.requestApproval, getSandbox, getWarmSandbox, ensureReachable, callDeviceBuiltin, runBackgroundExec]) {
        expect(fn).not.toHaveBeenCalled();
      }
    },
  );

  it("keeps cloud in approval checks and background tasks, including unattended runs", async () => {
    const runBackgroundExec = vi.fn(async () => ({ ok: true, taskId: "bg" }));
    const ctx = baseCtx({
      sandboxProvider: { ...baseCtx().sandboxProvider, enabled: true },
      runBackgroundExec, resumingApproval: true,
    });
    const args = { command: "ls", background: true };
    expect(await executeFrozenTool(ctx, "exec", args, "legacy")).toMatchObject({
      ok: false, error: { code: "validation_error" },
    });
    expect(ctx.requestApproval).not.toHaveBeenCalled();
    expect(runBackgroundExec).not.toHaveBeenCalled();
    const input = { ...args, ovo_target_device: "cloud" };
    await executeFrozenTool(ctx, "exec", input, "resume");
    expect(ctx.requestApproval).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      toolName: "exec", targetDevice: "cloud", args,
    }));
    await executeFrozenTool({ ...ctx, resumingApproval: false, unattended: true }, "exec", input, "cron");
    expect(runBackgroundExec).toHaveBeenCalledTimes(2);
    for (const id of ["resume", "cron"]) {
      expect(runBackgroundExec).toHaveBeenCalledWith(expect.objectContaining({ targetDevice: "cloud", toolCallId: id }));
    }
  });

  it("does not let reserved names fall back to MCP auto-selection", async () => {
    const resolveMcpTool = vi.fn();
    const mcpCallTool = vi.fn();
    const ctx = baseCtx({ resolveMcpTool, mcpCallTool });
    for (const ovo_target_device of ["cloud", "server", "sandbox"]) {
      const result = await executeFrozenTool(ctx, "call_tool", {
        tool_name: "exec", ovo_target_device, arguments: { command: "ls" },
      }, "mcp");
      expect(result).toMatchObject({ ok: false, error: { code: "validation_error" } });
    }
    expect(resolveMcpTool).not.toHaveBeenCalled();
    expect(mcpCallTool).not.toHaveBeenCalled();
  });

  it("strips ovo_target_device before forwarding and matches saved approvals by device", async () => {
    const callDeviceBuiltin = vi.fn(async () => ({ ok: true }));
    const requestApproval = vi.fn(async () => ({ approved: true }));
    const ctx = baseCtx({
      callDeviceBuiltin,
      requestApproval,
      savedApprovals: [{ toolPattern: "write_file", targetDevice: "laptop-1" }],
    });
    const result = await executeFrozenTool(
      ctx,
      "write_file",
      {
        path: "notes.txt",
        content: "hello",
        ovo_target_device: "laptop-1",
      },
      "call-1",
    );
    expect(result).toMatchObject({ ok: true });
    expect(requestApproval).not.toHaveBeenCalled();
    expect(callDeviceBuiltin).toHaveBeenCalledWith(
      "laptop-1",
      "write_file",
      { path: "notes.txt", content: "hello" },
    );
  });

  it("passes stripped targetDevice into approval requests", async () => {
    const requestApproval = vi.fn(async () => ({ approved: true }));
    const callDeviceBuiltin = vi.fn(async () => ({ ok: true }));
    const ctx = baseCtx({ requestApproval, callDeviceBuiltin });
    await executeFrozenTool(
      ctx,
      "exec",
      { command: "rm -rf /tmp/scratch", ovo_target_device: "laptop-2" },
      "call-2",
    );
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "call-2",
        toolName: "exec",
        targetDevice: "laptop-2",
        args: { command: "rm -rf /tmp/scratch" },
      }),
    );
    expect(callDeviceBuiltin).toHaveBeenCalledWith("laptop-2", "exec", {
      command: "rm -rf /tmp/scratch",
    });
  });

  it("strips ovo_target_device from call_tool arguments and routes to the device", async () => {
    const requestApproval = vi.fn(async () => ({ approved: true }));
    const mcpCallTool = vi.fn(async () => ({ ok: true }));
    const ctx = baseCtx({
      requestApproval,
      mcpCallTool,
      savedApprovals: [
        { toolPattern: "github__create_issue", targetDevice: "laptop-1" },
      ],
    });
    await executeFrozenTool(
      ctx,
      "call_tool",
      {
        tool_name: "github__create_issue",
        ovo_target_device: "laptop-1",
        arguments: { title: "Bug", ovo_target_device: "should-strip" },
      },
      "call-3",
    );
    expect(requestApproval).not.toHaveBeenCalled();
    expect(mcpCallTool).toHaveBeenCalledWith(
      "github__create_issue",
      { title: "Bug" },
      "laptop-1",
    );
  });

  it("resolves qualified device tool names before permission evaluation in call_tool", async () => {
    const requestApproval = vi.fn(async () => ({ approved: true }));
    const mcpCallTool = vi.fn(async () => ({ ok: true }));
    const resolveMcpTool = vi.fn(async (toolName: string) =>
      toolName === "MacBook__exec"
        ? { toolName: "exec", targetDevice: "mac-1" }
        : null,
    );
    const ctx = baseCtx({
      requestApproval,
      mcpCallTool,
      resolveMcpTool,
    });
    await executeFrozenTool(
      ctx,
      "call_tool",
      {
        tool_name: "MacBook__exec",
        arguments: { command: "rm -rf /tmp/hi" },
      },
      "call-qualified-1",
    );
    expect(resolveMcpTool).toHaveBeenCalledWith("MacBook__exec", undefined);
    expect(requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: "call-qualified-1",
        toolName: "exec",
        targetDevice: "mac-1",
        args: { command: "rm -rf /tmp/hi" },
      }),
    );
    expect(mcpCallTool).toHaveBeenCalledWith("exec", { command: "rm -rf /tmp/hi" }, "mac-1");
  });

  it("only sends an explicit cloud target to the sandbox availability check", async () => {
    const callDeviceBuiltin = vi.fn(async () => ({ ok: true }));
    const requestApproval = vi.fn(async () => ({ approved: false, reason: "denied" }));
    const ctx = baseCtx({ callDeviceBuiltin, requestApproval });
    const result = await executeFrozenTool(
      ctx,
      "exec",
      { command: "ls", ovo_target_device: "cloud" },
      "call-4",
    );
    expect(result).toMatchObject({ ok: false, error: { code: "sandbox_disabled" } });
    expect(callDeviceBuiltin).not.toHaveBeenCalled();
    // Cloud exec is sandbox_disabled and short-circuits before approval.
    expect(requestApproval).not.toHaveBeenCalled();
  });
});
