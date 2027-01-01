import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildApprovalCardText } from "../src/channels/approval-adapter.js";
import {
  sanitizeImOutbound,
  stripReasoningFields,
  stripThinkBlocks,
} from "../src/channels/formatting.js";
import { ConversationPatchSchema as patchConversationSchema } from "@helloovo/shared";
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
          permissionMode: "plan",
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
  it("builds concise web-link-only approval cards without raw arguments or channel buttons", () => {
    const approval = {
      id: "ap-1",
      runId: "run-1",
      conversationId: "conv-1",
      toolCallId: "tc-1",
      toolName: "exec",
      targetDevice: "laptop",
      argumentsJson: { command: "rm -rf /tmp/secret-arg" },
      requiredApproverUserId: "user-1",
      expiresAt: new Date("2026-12-25T12:00:00Z"),
    };
    for (const channelType of ["telegram", "discord", "slack", "wecom", "wechat_ilink"] as const) {
      const text = buildApprovalCardText({ approval, channelType });
      expect(text).toContain("Approval required");
      expect(text).toContain("Tool: exec");
      expect(text).toContain("Device: laptop");
      expect(text).toContain("/c/conv-1?approval=ap-1");
      expect(text).not.toContain("rm -rf /tmp/secret-arg");
      expect(text).not.toContain("Reply 'approve' or 'reject'");
    }

    const secretText = buildApprovalCardText({
      approval: {
        ...approval,
        argumentsJson: { requiresSecret: true, secretFields: ["apiKey"] },
      },
      channelType: "wechat_ilink",
    });
    expect(secretText).toContain("do NOT paste secrets in chat");
    expect(secretText).toContain("/c/conv-1?approval=ap-1");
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

    const patchRes = await app.request("/api/conversations/mirror-1", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ allowOthersPersonalResources: true }),
    });
    expect(patchRes.status).toBe(403);
    const patchBody = (await patchRes.json()) as { error: { code: string } };
    expect(patchBody.error.code).toBe("channel_mirror_readonly");

    expect(
      patchConversationSchema.parse({
        permissionMode: "plan",
        allowOthersPersonalResources: true,
      }),
    ).toEqual({ permissionMode: "plan" });
  });
});
