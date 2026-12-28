import { describe, expect, it, vi } from "vitest";
import {
  buildApprovalDeepLink,
  buildConversationDeepLink,
  sendPushToUser,
} from "../src/notifications/web-push.js";
import { buildApprovalCardText } from "../src/channels/approval-adapter.js";

describe("PWA Web Push & HITL deep-links", () => {
  it("builds deep-links for conversations and HITL approvals", () => {
    expect(buildConversationDeepLink("conv-1")).toContain("/c/conv-1");
    expect(buildApprovalDeepLink("conv-1", "app-42")).toContain("/c/conv-1?approval=app-42");
  });

  it("includes clickable confirmation links in third-party IM approval cards (normal & secret)", () => {
    const base = {
      id: "app-99",
      runId: "r1",
      conversationId: "conv-im",
      toolCallId: "tc1",
      toolName: "ovo_mcp_add",
      targetDevice: null,
      argumentsJson: { name: "github", requiresSecret: true },
      requiredApproverUserId: "u1",
      hmacSignature: "sig",
      status: "pending" as const,
      decidedByUserId: null,
      decisionReason: null,
      secretValuesEncrypted: null,
      expiresAt: new Date("2026-12-27T00:00:00.000Z"),
      resolvedAt: null,
      createdAt: new Date(),
    };
    const secretText = buildApprovalCardText({ approval: base, channelType: "telegram" });
    expect(secretText).toContain("/c/conv-im?approval=app-99");
    expect(secretText).toContain("do NOT paste secrets in chat");

    const normalText = buildApprovalCardText({
      approval: { ...base, toolName: "exec", argumentsJson: { command: "rm -rf /tmp/x" } },
      channelType: "wechat_ilink",
    });
    expect(normalText).toContain("/c/conv-im?approval=app-99");
  });

  it("sends Web Push payloads and prunes expired 410 subscriptions", async () => {
    const deleted: string[] = [];
    const sendNotification = vi.fn(async (sub: { endpoint: string }) => {
      if (sub.endpoint.includes("gone")) {
        throw Object.assign(new Error("Gone"), { statusCode: 410 });
      }
      return {};
    });

    const result = await sendPushToUser(
      "u1",
      {
        title: "OvO · Approval required",
        body: "exec",
        url: "/c/conv-1?approval=a1",
        kind: "approval",
      },
      {
        getKeys: async () => ({
          publicKey: "pub",
          privateKey: "priv",
          subject: "mailto:test@example.com",
        }),
        loadSubscriptions: async () => [
          {
            id: "s-ok",
            userId: "u1",
            endpoint: "https://push.example.com/ok",
            p256dh: "k1",
            auth: "a1",
            userAgent: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
          {
            id: "s-gone",
            userId: "u1",
            endpoint: "https://push.example.com/gone",
            p256dh: "k2",
            auth: "a2",
            userAgent: null,
            createdAt: new Date(),
            updatedAt: new Date(),
          },
        ],
        deleteSubscription: async (id) => {
          deleted.push(id);
        },
        sendNotification,
      },
    );

    expect(result).toEqual({ sent: 1, pruned: 1 });
    expect(deleted).toEqual(["s-gone"]);
  });
});
