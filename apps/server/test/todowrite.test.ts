import { describe, expect, it, vi } from "vitest";
import {
  MAX_TODO_ITEMS,
  extractLatestTodosFromMessages,
  formatRemainingTodosForCompaction,
  formatTodoSummary,
  normalizeTodoItems,
} from "@helloovo/shared";
import { buildCompactedSummary } from "../src/agent/compaction.js";
import {
  FROZEN_TOOL_NAMES,
  createFrozenTools,
  executeFrozenTool,
  type ToolContext,
} from "../src/agent/tools.js";
import { classifyTool, permissionEngine } from "../src/security/permission-engine.js";
import { InMemoryWorkspaceStorage } from "./helpers/memory-storage.js";

function makeCtx(
  permissionMode: ToolContext["permissionMode"],
  unattended = false,
): ToolContext {
  return {
    runId: "r1",
    conversationId: "c1",
    userId: "u1",
    permissionMode,
    unattended,
    triggerSource: unattended ? "heartbeat" : "web",
    workspacePrefix: "users/u1/workspace",
    storage: new InMemoryWorkspaceStorage(),
    sandboxProvider: {
      enabled: false,
      kind: "disabled",
      create: async () => {
        throw new Error("unused");
      },
    },
    getSandbox: async () => {
      throw new Error("unused");
    },
    emit: () => ({}) as never,
    requestApproval: vi.fn(async () => {
      throw new Error("todowrite should never request approval");
    }),
  };
}

describe("todowrite tool & compaction preservation", () => {
  it("registers todowrite as a frozen read-classified tool allowed in all modes", async () => {
    expect(FROZEN_TOOL_NAMES).toContain("todowrite");
    expect(classifyTool("todowrite")).toBe("read");

    for (const mode of ["plan", "build", "unrestricted"] as const) {
      const decision = permissionEngine.evaluate({
        mode,
        toolName: "todowrite",
        args: { todos: [] },
        unattended: false,
      });
      expect(decision.verdict).toBe("allow");

      const unattendedDecision = permissionEngine.evaluate({
        mode,
        toolName: "todowrite",
        args: { todos: [] },
        unattended: true,
      });
      expect(unattendedDecision.verdict).toBe("allow");

      const ctx = makeCtx(mode);
      const out = await executeFrozenTool(
        ctx,
        "todowrite",
        {
          todos: [
            { content: "Inspect codebase", status: "completed" },
            { content: "Implement todowrite tool", status: "in_progress" },
            { content: "Run full test suite", status: "pending" },
          ],
        },
        `tc-${mode}`,
      );
      expect(out).toMatchObject({
        ok: true,
        summary:
          'Todos updated: 1/3 completed, 1 in progress, 1 pending. In progress: "Implement todowrite tool"',
      });
      expect(ctx.requestApproval).not.toHaveBeenCalled();
    }
  });

  it("formats compact summaries, validates item cap, and emits short toModelOutput", async () => {
    expect(formatTodoSummary([])).toBe("Todos cleared (0 items).");
    expect(
      formatTodoSummary([
        { content: "A", status: "completed" },
        { content: "B", status: "cancelled" },
        { content: "C", status: "in_progress" },
        { content: "D", status: "pending" },
      ]),
    ).toBe('Todos updated: 1/4 completed, 1 in progress, 1 pending, 1 cancelled. In progress: "C"');

    const tooMany = Array.from({ length: MAX_TODO_ITEMS + 1 }, (_, i) => ({
      content: `Step ${i}`,
      status: "pending" as const,
    }));
    expect(normalizeTodoItems(tooMany)).toBeNull();

    const invalidOut = (await executeFrozenTool(
      makeCtx("build"),
      "todowrite",
      { todos: tooMany },
      "tc-invalid",
    )) as { ok?: boolean; error?: { code?: string } };
    expect(invalidOut.ok).toBe(false);
    expect(invalidOut.error?.code).toBe("validation_error");

    const frozen = createFrozenTools(makeCtx("build"));
    const modelOutput = frozen.todowrite.toModelOutput?.({
      toolCallId: "tc-1",
      input: { todos: [] },
      output: {
        ok: true,
        todos: [
          { content: "Step 1", status: "completed" },
          { content: "Step 2", status: "in_progress" },
        ],
        summary: 'Todos updated: 1/2 completed, 1 in progress. In progress: "Step 2"',
      },
    } as never);
    expect(modelOutput).toEqual({
      type: "text",
      value: 'Todos updated: 1/2 completed, 1 in progress. In progress: "Step 2"',
    });
  });

  it("preserves only pending/in_progress items from the latest valid todowrite on /compact", () => {
    const active = [
      { role: "user", partsJson: [{ type: "text", text: "Do a big refactor" }] },
      {
        role: "tool",
        partsJson: [
          {
            type: "tool-result",
            toolCallId: "t1",
            toolName: "todowrite",
            output: {
              type: "json",
              value: {
                ok: true,
                todos: [{ content: "Old step", status: "pending" }],
                summary: "old",
              },
            },
          },
        ],
      },
      {
        role: "tool",
        partsJson: [
          {
            type: "tool-result",
            toolCallId: "t2",
            toolName: "todowrite",
            output: {
              type: "json",
              value: {
                ok: true,
                todos: [
                  { content: "Done step", status: "completed" },
                  { content: "Skipped step", status: "cancelled" },
                  { content: "Active step", status: "in_progress" },
                  { content: "Next step", status: "pending" },
                ],
                summary: "new",
              },
            },
          },
        ],
      },
      {
        role: "tool",
        partsJson: [
          {
            type: "tool-result",
            toolCallId: "t3",
            toolName: "todowrite",
            output: {
              type: "json",
              value: { ok: false, error: { code: "validation_error", message: "bad" } },
            },
          },
        ],
      },
    ];

    const latest = extractLatestTodosFromMessages(active);
    expect(latest).toHaveLength(4);
    expect(formatRemainingTodosForCompaction(latest)).toBe(
      "[Active todos preserved across compaction]\n- [in_progress] Active step\n- [pending] Next step",
    );

    const compacted = buildCompactedSummary(active);
    expect(compacted).toContain("[Active todos preserved across compaction]");
    expect(compacted).toContain("- [in_progress] Active step");
    expect(compacted).toContain("- [pending] Next step");
    expect(compacted).not.toContain("Done step");
    expect(compacted).not.toContain("Skipped step");
    expect(compacted).not.toContain("Old step");

    expect(
      formatRemainingTodosForCompaction([
        { content: "Only done", status: "completed" },
        { content: "Only cancelled", status: "cancelled" },
      ]),
    ).toBeNull();
  });
});
