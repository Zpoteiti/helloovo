import { describe, expect, it, vi } from "vitest";
import {
  MAX_BACKGROUND_TASKS_PER_USER,
  MAX_BACKGROUND_WAKEUP_DEPTH,
  clearRunWakeups,
  countActiveBackgroundTasks,
  countWakeupDepth,
  drainRunWakeups,
  enqueueRunWakeup,
  formatBackgroundTaskNotice,
  registerBackgroundTask,
  unregisterBackgroundTask,
} from "../src/agent/background-tasks.js";
import { FROZEN_TOOL_NAMES, executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { buildApprovalCardText } from "../src/channels/approval-adapter.js";
import { classifyTool } from "../src/security/permission-engine.js";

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

describe("background subagents, wakeup notices, and HITL secret safety", () => {
  it("tracks active handles, deduplicates run wakeups, and formats XML notices", () => {
    const abort = new AbortController();
    registerBackgroundTask({
      taskId: "t-1",
      conversationId: "conv-bg-1",
      parentRunId: "run-bg-1",
      userId: "u-1",
      abort,
    });
    expect(countActiveBackgroundTasks("conv-bg-1")).toBe(1);
    unregisterBackgroundTask("t-1");
    expect(countActiveBackgroundTasks("conv-bg-1")).toBe(0);

    enqueueRunWakeup("run-bg-1", {
      taskId: "t-1",
      kind: "subagent",
      role: "Researcher",
      modelId: "gemini-2.5-flash",
      status: "completed",
      steps: 3,
      toolCallCount: 4,
      summary: "Done scanning",
    });
    // Duplicate ignored.
    enqueueRunWakeup("run-bg-1", {
      taskId: "t-1",
      kind: "subagent",
      role: "Researcher",
      status: "completed",
      steps: 3,
      toolCallCount: 4,
      summary: "Duplicate",
    });
    const drained = drainRunWakeups("run-bg-1");
    expect(drained).toHaveLength(1);
    expect(drainRunWakeups("run-bg-1")).toHaveLength(0);
    const formatted = formatBackgroundTaskNotice(drained[0]!);
    expect(formatted).toContain('id="t-1"');
    expect(formatted).toContain('model="gemini-2.5-flash"');
    expect(formatted).toContain("Done scanning");
    clearRunWakeups("run-bg-1");
  });

  it("keeps manage_task in FROZEN_TOOL_NAMES and forwards background=true on delegate_subagent", async () => {
    expect(FROZEN_TOOL_NAMES).toContain("manage_task");
    expect(classifyTool("manage_task")).toBe("read");

    const runSubagent = vi.fn(async () => ({
      ok: true,
      taskId: "bg-123",
      status: "running" as const,
      role: "Auditor",
    }));
    const res = await executeFrozenTool(
      baseCtx({ runSubagent }),
      "delegate_subagent",
      { task: "Check logs", role: "Auditor", background: true },
      "call-bg-1",
    );
    expect(runSubagent).toHaveBeenCalledWith(
      expect.objectContaining({ task: "Check logs", role: "Auditor", background: true }),
    );
    expect(res).toMatchObject({ ok: true, taskId: "bg-123", status: "running" });

    const manageTasks = vi.fn(async () => ({ ok: true, tasks: [] }));
    const listRes = await executeFrozenTool(
      baseCtx({ manageTasks }),
      "manage_task",
      { action: "list" },
      "call-mt-1",
    );
    expect(manageTasks).toHaveBeenCalledWith({ action: "list", taskId: undefined });
    expect(listRes).toMatchObject({ ok: true, tasks: [] });
  });

  it("warns IM users not to paste secrets in chat for requiresSecret approvals", () => {
    const text = buildApprovalCardText({
      channelType: "telegram",
      approval: {
        id: "app-1",
        runId: "run-1",
        conversationId: "conv-1",
        toolCallId: "tc-1",
        toolName: "ovo_model_add_credential",
        targetDevice: null,
        argumentsJson: {
          label: "Google",
          provider: "google",
          requiresSecret: true,
          secretFields: ["apiKey"],
        },
        requiredApproverUserId: "u-1",
        hmacSignature: "sig",
        status: "pending",
        decidedByUserId: null,
        decisionReason: null,
        secretValuesEncrypted: null,
        expiresAt: new Date("2026-12-26T12:00:00.000Z"),
        resolvedAt: null,
        createdAt: new Date("2026-12-26T11:50:00.000Z"),
      },
    });
    expect(text).toContain("do NOT paste secrets in chat");
    expect(text).not.toContain("requiresSecret");
    expect(text).not.toContain("secretFields");
  });

  it("counts consecutive background wakeup dividers since the last user message", () => {
    expect(MAX_BACKGROUND_TASKS_PER_USER).toBeGreaterThanOrEqual(4);
    expect(MAX_BACKGROUND_WAKEUP_DEPTH).toBeGreaterThanOrEqual(2);
    const msgs = [
      { role: "system_divider", partsJson: [{ type: "background-task-notice" }] },
      { role: "user", partsJson: [{ type: "text", text: "new turn" }] },
      { role: "assistant", partsJson: [{ type: "text", text: "launching" }] },
      { role: "system_divider", partsJson: [{ type: "background-task-notice" }] },
      { role: "assistant", partsJson: [{ type: "text", text: "got 1" }] },
      { role: "system_divider", partsJson: [{ type: "background-task-notice" }] },
    ];
    expect(countWakeupDepth(msgs)).toBe(2);
    expect(countWakeupDepth([...msgs, { role: "user", partsJson: [] }])).toBe(0);
  });
});
