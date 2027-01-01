import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import {
  buildSyntheticApprovalToolResult,
  isApprovalSupersededByNewerMessage,
  queueApprovalResume,
} from "../src/agent/approval-resume.js";
import {
  approvalManager,
  cancelPendingApprovalsForConversation,
} from "../src/agent/approvals.js";
import {
  REAPABLE_RUN_STATUSES,
  collectDanglingToolCalls,
} from "../src/agent/reaper.js";

describe("durable approval resume queueing", () => {
  it("enqueues a pg-boss job when available", async () => {
    const enqueue = vi.fn(async () => "job-1");
    const fallback = vi.fn(async () => undefined);
    const outcome = await queueApprovalResume("approval-1", enqueue, fallback);
    expect(outcome).toBe("queued");
    expect(enqueue).toHaveBeenCalledWith("approval-1");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("falls back to direct processing when no queue is available", async () => {
    const enqueue = vi.fn(async () => null);
    const fallback = vi.fn(async () => "skipped");
    const outcome = await queueApprovalResume("approval-2", enqueue, fallback);
    expect(outcome).toBe("fallback");
    expect(fallback).toHaveBeenCalledWith("approval-2");
  });

  it("builds synthetic tool-result parts closing the toolCallId", () => {
    const part = buildSyntheticApprovalToolResult(
      { toolCallId: "call-1", toolName: "exec" },
      "Approval rejected; no action was taken.",
    );
    expect(part).toMatchObject({
      type: "tool-result",
      toolCallId: "call-1",
      toolName: "exec",
      output: {
        type: "text",
        value: "Approval rejected; no action was taken.",
      },
    });
  });

  it("detects a newer user message superseding an approval", () => {
    const approvalCreatedAt = new Date("2026-12-25T10:00:00Z");
    expect(
      isApprovalSupersededByNewerMessage(approvalCreatedAt, [
        { role: "user", createdAt: new Date("2026-12-25T09:59:00Z") },
        { role: "assistant", createdAt: new Date("2026-12-25T10:01:00Z") },
      ]),
    ).toBe(false);
    expect(
      isApprovalSupersededByNewerMessage(approvalCreatedAt, [
        { role: "user", createdAt: new Date("2026-12-25T10:00:01Z") },
      ]),
    ).toBe(true);
  });
});

describe("waiting_approval cancellation on new message", () => {
  it("cancels pending approvals and appends synthetic tool results", async () => {
    const pending = [
      {
        id: "approval-1",
        conversationId: "conv-1",
        runId: "run-1",
        toolCallId: "call-1",
        toolName: "exec",
      },
    ];
    const updates: Array<Record<string, unknown>> = [];
    const inserts: Array<Record<string, unknown>> = [];
    const fakeDb = {
      async execute() {
        return undefined;
      },
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        return fn(fakeDb);
      },
      select(fields?: Record<string, unknown>) {
        return {
          from() {
            return {
              where: async () => {
                if (fields && "maxSeq" in fields) return [{ maxSeq: 0 }];
                return pending;
              },
            };
          },
        };
      },
      update() {
        return {
          set(values: Record<string, unknown>) {
            updates.push(values);
            return {
              where: (filter: SQL) => ({
                returning: async () => {
                  const { sql, params } = new PgDialect().sqlToQuery(filter);
                  expect(sql).toContain('"conversation_id" =');
                  expect(sql).toContain('"status" =');
                  expect(params).toEqual(expect.arrayContaining(["conv-1", "pending"]));
                  return pending.splice(0);
                },
              }),
            };
          },
        };
      },
      insert() {
        return {
          values(values: Array<Record<string, unknown>>) {
            inserts.push(...values);
            return {
              returning: async () => values.map((row) => ({ ...row, id: "msg-1" })),
            };
          },
        };
      },
    };

    const waiter = approvalManager.waitForDecision("approval-1", "conv-1", 5_000);
    const cancel = () => cancelPendingApprovalsForConversation(
      "conv-1",
      "superseded_by_new_message",
      fakeDb as never,
    );
    const [count, competingCount] = await Promise.all([cancel(), cancel()]);
    expect(count).toBe(1);
    expect(competingCount).toBe(0);
    expect(updates[0]).toMatchObject({
      status: "cancelled",
      decisionReason: "superseded_by_new_message",
    });
    expect(inserts).toHaveLength(1);
    expect(inserts[0]).toMatchObject({ conversationId: "conv-1", role: "tool" });
    const parts = inserts[0]!.partsJson as Array<Record<string, unknown>>;
    expect(parts[0]).toMatchObject({
      type: "tool-result",
      toolCallId: "call-1",
      toolName: "exec",
    });
    await expect(waiter).resolves.toEqual({
      approved: false,
      reason: "superseded_by_new_message",
    });
  });
});

describe("reaper safety", () => {
  it("never reaps waiting_approval runs as crashed", () => {
    expect(REAPABLE_RUN_STATUSES).not.toContain("waiting_approval");
    expect([...REAPABLE_RUN_STATUSES]).toEqual(["queued", "running"]);
  });

  it("detects dangling tool calls without retrying them", () => {
    const dangling = collectDanglingToolCalls([
      {
        role: "assistant",
        partsJson: [
          { type: "tool-call", toolCallId: "call-1", toolName: "exec", input: {} },
          { type: "tool-call", toolCallId: "call-2", toolName: "write_file", input: {} },
        ],
      },
      {
        role: "tool",
        partsJson: [
          { type: "tool-result", toolCallId: "call-1", toolName: "exec", output: { type: "text", value: "ok" } },
        ],
      },
    ]);
    expect(dangling).toEqual([{ toolCallId: "call-2", toolName: "write_file" }]);
  });
});
