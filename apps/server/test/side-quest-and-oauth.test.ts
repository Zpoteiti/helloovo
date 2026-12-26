import { describe, expect, it } from "vitest";
import { listConfiguredOAuthProviders } from "../src/auth/index.js";
import { buildSideQuestClonedMessages } from "../src/routes/conversations.js";

describe("Discord OAuth removal & /btw prefix cloning", () => {
  it("never advertises Discord as an OAuth social login provider", () => {
    expect(listConfiguredOAuthProviders()).not.toContain("discord");
  });

  it("clones full parent message prefix verbatim including tool calls/results without mutating source", () => {
    const now = new Date();
    const parent = [
      {
        id: "m1",
        conversationId: "parent",
        seq: 1,
        role: "user" as const,
        partsJson: [{ type: "text", text: "Check repo" }],
        supersededBySeq: null,
        isCompactedSummary: false,
        userId: "u1",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "m2",
        conversationId: "parent",
        seq: 2,
        role: "assistant" as const,
        partsJson: [{ type: "tool-call", toolCallId: "tc1", toolName: "read_file", args: { path: "README.md" } }],
        supersededBySeq: null,
        isCompactedSummary: false,
        userId: null,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "m3",
        conversationId: "parent",
        seq: 3,
        role: "tool" as const,
        partsJson: [{ type: "tool-result", toolCallId: "tc1", toolName: "read_file", result: { text: "hello" } }],
        supersededBySeq: null,
        isCompactedSummary: false,
        userId: null,
        createdAt: now,
        updatedAt: now,
      },
    ];
    const cloned = buildSideQuestClonedMessages(parent, "side-1");
    expect(cloned).toHaveLength(3);
    expect(cloned.every((m) => m.conversationId === "side-1")).toBe(true);
    expect(cloned.map((m) => m.seq)).toEqual([1, 2, 3]);
    expect(cloned[1]!.partsJson).toEqual(parent[1]!.partsJson);
    expect(cloned[2]!.partsJson).toEqual(parent[2]!.partsJson);
    expect(cloned[1]!.partsJson).not.toBe(parent[1]!.partsJson);
  });
});
