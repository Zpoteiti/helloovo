import { beforeAll, describe, expect, it, vi } from "vitest";
import {
  approvalDecisionConfirmation,
  buildApprovalCardText,
  buildApprovalMarkupForChannel,
  evaluateApprovalAction,
  isAuthorizedApprover,
  parseApprovalCallbackData,
  parseApprovalDecisionText,
} from "../src/channels/approval-adapter.js";
import {
  sanitizeImOutbound,
  stripReasoningFields,
  stripThinkBlocks,
} from "../src/channels/formatting.js";
import { assertConversationWritable } from "../src/routes/conversations.js";

vi.mock("../src/auth/context.js", () => ({
  resolveRequestUser: async () => ({
    id: "user-1",
    email: "test@example.com",
    name: "Test User",
    image: null,
  }),
}));

vi.mock("../src/db/conversation-repo.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/conversation-repo.js")>();
  return {
    ...actual,
    findConversationForUser: async (id: string, userId: string) => {
      if (id === "mirror-1") {
        return {
          id,
          ownerUserId: userId,
          kind: "channel_mirror",
          permissionMode: "read_only",
          allowOthersPersonalResources: false,
          lastUsedModelJson: null,
        };
      }
      return null;
    },
  };
});

let app: (typeof import("../src/app.js"))["app"];

beforeAll(async () => {
  const mod = await import("../src/app.js");
  app = mod.app;
});

describe("IM approval safety", () => {
  const baseApproval = {
    status: "pending",
    requiredApproverUserId: "user-1",
    expiresAt: new Date(Date.now() + 60_000),
  };

  it("rejects a different group member (anti-hijack) and allows the designated approver", () => {
    const wrong = evaluateApprovalAction({
      approval: baseApproval,
      linkedUserId: "user-2",
      decision: "approved",
    });
    expect(wrong.allowed).toBe(false);
    expect(wrong.outcome).toBe("forbidden");
    expect(approvalDecisionConfirmation(wrong.outcome)).toBeNull();
    expect(isAuthorizedApprover("user-2", "user-1")).toBe(false);

    const right = evaluateApprovalAction({
      approval: baseApproval,
      linkedUserId: "user-1",
      decision: "approved",
    });
    expect(right.allowed).toBe(true);
    expect(right.outcome).toBe("approved");
    expect(approvalDecisionConfirmation(right.outcome)).toBe("✅ Approved.");
    expect(isAuthorizedApprover("user-1", "user-1")).toBe(true);

    const rejected = evaluateApprovalAction({
      approval: baseApproval,
      linkedUserId: "user-1",
      decision: "rejected",
    });
    expect(rejected.allowed).toBe(true);
    expect(rejected.outcome).toBe("rejected");
  });

  it("handles unlinked users, expired approvals and already-resolved approvals", () => {
    expect(
      evaluateApprovalAction({
        approval: baseApproval,
        linkedUserId: null,
        decision: "approved",
      }).outcome,
    ).toBe("forbidden");
    expect(
      evaluateApprovalAction({
        approval: { ...baseApproval, expiresAt: new Date(Date.now() - 1_000) },
        linkedUserId: "user-1",
        decision: "approved",
      }).outcome,
    ).toBe("expired");
    expect(
      evaluateApprovalAction({
        approval: { ...baseApproval, status: "approved" },
        linkedUserId: "user-1",
        decision: "rejected",
      }).outcome,
    ).toBe("already_resolved");
  });

  it("parses approval callback data and text decisions", () => {
    expect(parseApprovalCallbackData("ovo:approval:abc:approved")).toEqual({
      approvalId: "abc",
      decision: "approved",
    });
    expect(parseApprovalCallbackData("ovo:approval:abc:reject")).toEqual({
      approvalId: "abc",
      decision: "rejected",
    });
    expect(parseApprovalCallbackData("ovo:menu:1")).toBeNull();
    expect(parseApprovalDecisionText("approve")).toBe("approved");
    expect(parseApprovalDecisionText("拒绝")).toBe("rejected");
    expect(parseApprovalDecisionText("hello")).toBeNull();
  });

  it("builds channel-specific approval cards (buttons for TG/Discord/Slack, text for WeChat/WeCom)", () => {
    const approval = {
      id: "ap-1",
      runId: "run-1",
      conversationId: "conv-1",
      toolCallId: "tc-1",
      toolName: "exec",
      targetDevice: "laptop",
      argumentsJson: { command: "rm -rf /tmp/foo" },
      requiredApproverUserId: "user-1",
      expiresAt: new Date("2026-12-25T12:00:00Z"),
    };
    const tg = buildApprovalMarkupForChannel("telegram", "ap-1");
    expect(JSON.stringify(tg)).toContain("ovo:approval:ap-1:approved");
    const dc = buildApprovalMarkupForChannel("discord", "ap-1");
    expect(JSON.stringify(dc)).toContain("ovo:approval:ap-1:rejected");
    const slack = buildApprovalMarkupForChannel("slack", "ap-1");
    expect(JSON.stringify(slack)).toContain("ovo_approval_approved");
    expect(JSON.stringify(buildApprovalMarkupForChannel("wechat_ilink", "ap-1"))).toBe(
      "{}",
    );
    const text = buildApprovalCardText({
      approval,
      channelType: "wechat_ilink",
    });
    expect(text).toContain("Approval required");
    expect(text).toContain("exec");
    expect(text).toContain("Reply 'approve' or 'reject'");
  });

  it("strips <think> blocks and reasoning_content before IM delivery", () => {
    expect(stripThinkBlocks("<think>secret chain</think>Hello there")).toBe(
      "Hello there",
    );
    expect(
      stripThinkBlocks("<THINK multiline>\nreasoning\n</THINK>\nFinal answer"),
    ).toBe("Final answer");
    expect(stripThinkBlocks("Visible <think>unterminated reasoning")).toBe(
      "Visible",
    );
    expect(
      sanitizeImOutbound("<think>hidden</think>  reply text  "),
    ).toBe("reply text");
    expect(sanitizeImOutbound("<think>only reasoning</think>")).toBeNull();
    expect(sanitizeImOutbound("[NO_REPLY]")).toBeNull();
    expect(
      stripReasoningFields({
        text: "hello",
        reasoning: "hidden",
        reasoning_content: "hidden2",
        reasoningContent: "hidden3",
        thinking: "hidden4",
      }),
    ).toEqual({ text: "hello" });
  });

  it("keeps channel_mirror strictly read-only in Web while main conversations remain writable", async () => {
    expect(() =>
      assertConversationWritable({ kind: "channel_mirror" }),
    ).toThrowError(/read-only/i);
    expect(() => assertConversationWritable({ kind: "main" })).not.toThrow();

    const response = await app.request("/api/conversations/mirror-1/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ content: "trying to write to mirror" }),
    });
    expect(response.status).toBe(403);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("channel_mirror_readonly");
  });
});
