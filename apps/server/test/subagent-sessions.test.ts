import { describe, expect, it, vi } from "vitest";
import { ConversationKindSchema } from "@helloovo/shared";
import {
  clearSubagentSteers,
  countSubagentSteers,
  drainSubagentSteers,
  enqueueSubagentSteer,
  hasActiveBackgroundTask,
  registerBackgroundTask,
  reserveSubagentResumeSlot,
  unregisterBackgroundTask,
} from "../src/agent/background-tasks.js";
import {
  cloneConversationMessages,
  repairDanglingToolCalls,
} from "../src/db/conversation-repo.js";
import { isDreamEligibleConversation } from "../src/scheduler/tasks.js";
import { appendDrainedSteers } from "../src/agent/subagent-runner.js";
import { executeFrozenTool, type ToolContext } from "../src/agent/tools.js";
import { buildVoiceToolSpecs } from "../src/voice/tools.js";
import { clampSubagentMode } from "../src/security/permission-engine.js";
import { CapabilityMismatchError, createLanguageModel } from "../src/models/registry.js";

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

describe("Phase 2: resumable, steerable, forkable subagents", () => {
  it("adds subagent conversation kind and excludes it from Dream consolidation", () => {
    expect(ConversationKindSchema.safeParse("subagent").success).toBe(true);
    expect(isDreamEligibleConversation({ kind: "subagent", title: "Researcher" })).toBe(false);
    expect(isDreamEligibleConversation({ kind: "automation", title: "Cron" })).toBe(false);
    expect(isDreamEligibleConversation({ kind: "main", title: "OvO" })).toBe(true);
  });

  it("manages per-task steer queues cleanly", () => {
    const taskId = "steer-task-1";
    clearSubagentSteers(taskId);
    expect(countSubagentSteers(taskId)).toBe(0);
    expect(enqueueSubagentSteer(taskId, "   ")).toBe(0);
    expect(enqueueSubagentSteer(taskId, "Focus on auth.ts")).toBe(1);
    expect(enqueueSubagentSteer(taskId, "Skip UI files")).toBe(2);
    expect(countSubagentSteers(taskId)).toBe(2);
    expect(drainSubagentSteers(taskId)).toEqual([
      "Focus on auth.ts",
      "Skip UI files",
    ]);
    expect(countSubagentSteers(taskId)).toBe(0);
    expect(drainSubagentSteers(taskId)).toEqual([]);

    enqueueSubagentSteer(taskId, "Will be cleared");
    clearSubagentSteers(taskId);
    expect(countSubagentSteers(taskId)).toBe(0);

    // Only freshly drained steers are appended per step (no duplicate accumulation across steps).
    const step0 = [{ role: "user" as const, content: "initial" }];
    const afterSteer = appendDrainedSteers(step0, ["Steer A"]);
    expect(afterSteer).toEqual([
      { role: "user", content: "initial" },
      { role: "user", content: "Steer A" },
    ]);
    expect(appendDrainedSteers(afterSteer, [])).toBe(afterSteer);
  });

  it("repairs dangling assistant tool-calls both mid-history and at tail without touching paired calls", () => {
    const rows = [
      {
        role: "user",
        partsJson: [{ type: "text", text: "go" }],
        supersededBySeq: null,
      },
      {
        role: "assistant",
        partsJson: [
          { type: "tool-call", toolCallId: "ok-1", toolName: "glob", input: { pattern: "*" } },
          { type: "tool-call", toolCallId: "miss-1", toolName: "read_file", input: { path: "a.ts" } },
        ],
        supersededBySeq: null,
      },
      {
        role: "tool",
        partsJson: [
          { type: "tool-result", toolCallId: "ok-1", toolName: "glob", output: { type: "json", value: {} } },
        ],
        supersededBySeq: null,
      },
      {
        role: "user",
        partsJson: [{ type: "text", text: "continue" }],
        supersededBySeq: null,
      },
      {
        role: "assistant",
        partsJson: [
          { type: "tool-call", toolCallId: "tail-1", toolName: "exec", input: { command: "ls" } },
        ],
        supersededBySeq: null,
      },
    ];

    const repaired = repairDanglingToolCalls(rows);
    expect(repaired.syntheticCount).toBe(2);
    expect(repaired.syntheticToolResults.map((r) => r.toolCallId)).toEqual([
      "miss-1",
      "tail-1",
    ]);
    expect(repaired.tailSyntheticToolResults.map((r) => r.toolCallId)).toEqual([
      "tail-1",
    ]);
    // Mid-history partial completion merges synthetic tool(miss-1) into the contiguous tool block.
    expect(repaired.messages[2]?.role).toBe("tool");
    const mergedMidParts = repaired.messages[2]?.partsJson as Array<{ toolCallId: string }>;
    expect(mergedMidParts.map((p) => p.toolCallId)).toEqual(["ok-1", "miss-1"]);
    expect(repaired.messages[3]?.role).toBe("user");
    // Tail synthetic tool message lands right after the tail assistant row.
    expect(repaired.messages[5]?.role).toBe("tool");
    expect((repaired.messages[5]?.partsJson as Array<{ toolCallId: string }>)[0]?.toolCallId).toBe("tail-1");
  });

  it("tracks in-memory active handles so dead running rows reject steers", () => {
    const tid = "dead-steer-check-1";
    expect(hasActiveBackgroundTask(tid)).toBe(false);
    registerBackgroundTask({
      taskId: tid,
      conversationId: "c-dead",
      parentRunId: null,
      userId: "u-dead",
      abort: new AbortController(),
    });
    expect(hasActiveBackgroundTask(tid)).toBe(true);
    unregisterBackgroundTask(tid);
    expect(hasActiveBackgroundTask(tid)).toBe(false);
  });

  it("extends manage_task schema with send/fork and hides background param on voice tool specs", async () => {
    const manageTasks = vi.fn(async () => ({ ok: true, mode: "resumed" }));
    const res = await executeFrozenTool(
      baseCtx({ manageTasks }),
      "manage_task",
      {
        action: "send",
        task_id: "t-1",
        message: "Switch to cheaper model and summarize",
        model: "gpt-4.1-mini",
        reasoning: "low",
        background: true,
      },
      "call-send-1",
    );
    expect(manageTasks).toHaveBeenCalledWith({
      action: "send",
      taskId: "t-1",
      message: "Switch to cheaper model and summarize",
      model: "gpt-4.1-mini",
      reasoning: "low",
      background: true,
    });
    expect(res).toMatchObject({ ok: true, mode: "resumed" });

    // `send` requires `message`.
    const missingMsg = await executeFrozenTool(
      baseCtx({ manageTasks }),
      "manage_task",
      { action: "send", task_id: "t-1" },
      "call-send-2",
    );
    expect(missingMsg).toMatchObject({ ok: false, error: { code: "validation_error" } });

    // `fork` allows omitting `message`.
    await executeFrozenTool(
      baseCtx({ manageTasks }),
      "manage_task",
      { action: "fork", task_id: "t-1", model: "gemini-2.5-flash" },
      "call-fork-1",
    );
    expect(manageTasks).toHaveBeenLastCalledWith({
      action: "fork",
      taskId: "t-1",
      model: "gemini-2.5-flash",
    });

    const voiceSpecs = buildVoiceToolSpecs();
    const voiceManageSpec = voiceSpecs.find((s) => s.name === "manage_task")!;
    const props = voiceManageSpec.parameters.properties as Record<string, unknown>;
    expect(props.action).toBeDefined();
    expect(props.message).toBeDefined();
    expect(props.model).toBeDefined();
    expect(props.background).toBeUndefined();
    expect(voiceManageSpec.description).toContain("ALWAYS run asynchronously");
  });

  it("enforces atomic guards in reserveSubagentResumeSlot (running, cross-user, limits, happy path)", async () => {
    function makeFakeDb(opts: {
      taskRow: Record<string, unknown> | null;
      convRunning?: number;
      userRunning?: number;
      updateReturnsRow?: boolean;
    }) {
      let selectIdx = 0;
      const tx = {
        execute: vi.fn(async () => undefined),
        select: vi.fn(() => ({
          from: () => ({
            where: () => {
              const idx = selectIdx++;
              if (idx === 0) {
                return { limit: async () => (opts.taskRow ? [opts.taskRow] : []) };
              }
              if (idx === 1) return Promise.resolve([{ value: opts.convRunning ?? 0 }]);
              return Promise.resolve([{ value: opts.userRunning ?? 0 }]);
            },
          }),
        })),
        update: vi.fn(() => ({
          set: (vals: Record<string, unknown>) => ({
            where: () => ({
              returning: async () =>
                opts.updateReturnsRow === false
                  ? []
                  : [{ ...opts.taskRow, ...vals }],
            }),
          }),
        })),
      };
      return {
        transaction: vi.fn(async (fn: (t: unknown) => Promise<unknown>) => fn(tx)),
      };
    }

    const baseInput = {
      taskId: "t-1",
      userId: "u-1",
      conversationId: "c-1",
      parentRunId: null,
      permissionMode: "plan" as const,
      triggerSource: "web" as const,
      modelId: "gpt-4.1-mini",
      provider: "openai",
      credentialId: "cred-1",
      reasoning: null,
    };

    // Cross-user / missing task rejected.
    expect(
      await reserveSubagentResumeSlot(baseInput, makeFakeDb({ taskRow: null }) as never),
    ).toMatchObject({ ok: false, code: "not_found" });

    // Already running rejected.
    expect(
      await reserveSubagentResumeSlot(
        baseInput,
        makeFakeDb({
          taskRow: { id: "t-1", kind: "subagent", status: "running", subagentConversationId: "sc-1" },
        }) as never,
      ),
    ).toMatchObject({ ok: false, code: "already_running" });

    // Limit reached rejected.
    expect(
      await reserveSubagentResumeSlot(
        baseInput,
        makeFakeDb({
          taskRow: { id: "t-1", kind: "subagent", status: "completed", subagentConversationId: "sc-1" },
          convRunning: 4,
        }) as never,
      ),
    ).toMatchObject({ ok: false, code: "task_limit_reached" });

    // Happy path transitions same taskId back to running.
    const ok = await reserveSubagentResumeSlot(
      baseInput,
      makeFakeDb({
        taskRow: { id: "t-1", kind: "subagent", status: "cancelled", subagentConversationId: "sc-1" },
      }) as never,
    );
    expect(ok).toMatchObject({
      ok: true,
      task: { id: "t-1", status: "running", permissionMode: "plan", modelId: "gpt-4.1-mini" },
    });
  });

  it("clones conversation messages deeply without mutating source rows", async () => {
    const sourceRows = [
      {
        id: "m-1",
        conversationId: "src-conv",
        seq: 1,
        role: "user",
        partsJson: [{ type: "text", text: "original", meta: { nested: true } }],
        supersededBySeq: null,
        isCompactedSummary: false,
        userId: "u-1",
        createdAt: new Date("2026-12-27T00:00:00.000Z"),
        updatedAt: new Date("2026-12-27T00:00:00.000Z"),
      },
    ];
    let inserted: Array<Record<string, unknown>> = [];
    const fakeDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            orderBy: async () => sourceRows,
          }),
        }),
      }),
      insert: () => ({
        values: async (vals: Array<Record<string, unknown>>) => {
          inserted = vals;
        },
      }),
    };
    const count = await cloneConversationMessages("src-conv", "fork-conv", fakeDb as never);
    expect(count).toBe(1);
    expect(inserted[0]?.conversationId).toBe("fork-conv");
    expect(inserted[0]?.seq).toBe(1);
    // Mutating cloned partsJson must not affect sourceRows.
    const clonedParts = inserted[0]?.partsJson as Array<{ meta: { nested: boolean } }>;
    clonedParts[0]!.meta.nested = false;
    expect((sourceRows[0]!.partsJson[0] as { meta: { nested: boolean } }).meta.nested).toBe(true);
  });

  it("enforces permission double-clamping and voice_realtime isolation on resume/fork", () => {
    expect(clampSubagentMode("plan", "unrestricted")).toBe("plan");
    expect(clampSubagentMode("build", "unrestricted")).toBe("build");
    expect(() =>
      createLanguageModel(
        { id: "cred-voice", provider: "openai", capability: "voice_realtime", apiKey: "sk-test" },
        "gpt-4.1-mini",
        { capability: "chat" },
      ),
    ).toThrow(CapabilityMismatchError);
  });
});
