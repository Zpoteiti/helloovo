import { describe, expect, it, vi } from "vitest";
import {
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

  it("treats reserved cloud targets as cloud (no device routing)", async () => {
    const callDeviceBuiltin = vi.fn(async () => ({ ok: true }));
    const requestApproval = vi.fn(async () => ({ approved: false, reason: "denied" }));
    const ctx = baseCtx({ callDeviceBuiltin, requestApproval });
    await executeFrozenTool(
      ctx,
      "exec",
      { command: "ls", ovo_target_device: "server" },
      "call-4",
    );
    expect(callDeviceBuiltin).not.toHaveBeenCalled();
    // Cloud exec is sandbox_disabled and short-circuits before approval.
    expect(requestApproval).not.toHaveBeenCalled();
  });
});
