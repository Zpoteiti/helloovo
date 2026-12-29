import { beforeEach, describe, expect, it, vi } from "vitest";

const generateTextMock = vi.fn();
vi.mock("ai", async () => {
  const actual = await vi.importActual<typeof import("ai")>("ai");
  return {
    ...actual,
    generateText: (...args: unknown[]) => generateTextMock(...args),
  };
});

const findConversationByIdMock = vi.fn();
const listMessagesMock = vi.fn();
const appendMessageMock = vi.fn();
vi.mock("../src/db/conversation-repo.js", () => ({
  findConversationById: (...args: unknown[]) => findConversationByIdMock(...args),
  listMessages: (...args: unknown[]) => listMessagesMock(...args),
  appendMessage: (...args: unknown[]) => appendMessageMock(...args),
}));

const executedSql: string[] = [];
const insertedValues: unknown[] = [];
const updatedSets: unknown[] = [];
const dbMock = {
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
    const tx = {
      execute: async (q: unknown) => {
        executedSql.push(String(q));
      },
      insert: () => ({
        values: (vals: unknown) => {
          insertedValues.push(vals);
          return {
            returning: async () => [{ ...(vals as Record<string, unknown>), id: "sum-id" }],
          };
        },
      }),
      update: () => ({
        set: (vals: unknown) => {
          updatedSets.push(vals);
          return { where: async () => undefined };
        },
      }),
    };
    return fn(tx);
  },
  update: () => ({
    set: (vals: unknown) => {
      updatedSets.push(vals);
      return { where: async () => undefined };
    },
  }),
};
vi.mock("../src/db/index.js", () => ({
  db: dbMock,
}));

const { buildCompactedSummary, compactConversation } = await import(
  "../src/agent/compaction.js"
);

function msgRow(seq: number, role: "user" | "assistant" | "tool", partsJson: unknown[]) {
  return {
    id: `m-${seq}`,
    conversationId: "c1",
    seq,
    role,
    partsJson,
    supersededBySeq: null,
    isCompactedSummary: false,
    userId: "u1",
    createdAt: new Date(1_700_000_000_000 + seq * 1000),
    updatedAt: new Date(1_700_000_000_000 + seq * 1000),
  };
}

describe("compaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    executedSql.length = 0;
    insertedValues.length = 0;
    updatedSets.length = 0;
    findConversationByIdMock.mockResolvedValue({
      id: "c1",
      ownerUserId: "u1",
      lastUsedModelJson: null,
    });
  });

  it("builds deterministic fallback summary preserving remaining todos", () => {
    const summary = buildCompactedSummary([
      {
        role: "user",
        partsJson: [{ type: "text", text: "请帮我配置沙箱镜像" }],
      },
      {
        role: "assistant",
        partsJson: [{ type: "text", text: "已更新 Dockerfile" }],
      },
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
                todos: [
                  { id: "1", content: "Update Dockerfile", status: "completed", priority: "high" },
                  { id: "2", content: "Deploy prod", status: "pending", priority: "high" },
                ],
              },
            },
          },
        ],
      },
    ]);

    expect(summary).toContain("[Compacted summary of 3 messages]");
    expect(summary).toContain("user: 请帮我配置沙箱镜像");
    expect(summary).toContain("assistant: 已更新 Dockerfile");
    expect(summary).toContain("Deploy prod");
    expect(summary).not.toContain("Update Dockerfile");
  });

  it("auto-compacts older exchanges via LLM summary while keeping recent turn intact", async () => {
    listMessagesMock.mockResolvedValue([
      msgRow(1, "user", [{ type: "text", text: "Old question 1" }]),
      msgRow(2, "assistant", [{ type: "text", text: "Old answer 1" }]),
      msgRow(3, "user", [{ type: "text", text: "Old question 2" }]),
      msgRow(4, "assistant", [{ type: "text", text: "Old answer 2" }]),
      msgRow(5, "user", [{ type: "text", text: "Recent question" }]),
      msgRow(6, "assistant", [{ type: "text", text: "Recent answer" }]),
      msgRow(7, "user", [{ type: "text", text: "Current active turn" }]),
    ]);
    generateTextMock.mockResolvedValueOnce({ text: "- Completed old work\n- Next: finish turn" });

    const res = await compactConversation("c1", "u1", {
      languageModel: {} as never,
      keepRecentExchanges: 3,
      source: "auto",
    });

    expect(res).toEqual({
      compacted: true,
      summarySeq: 5,
      summarizedCount: 4,
      keptCount: 3,
      usedLlm: true,
    });
    expect(generateTextMock).toHaveBeenCalledTimes(1);
    expect(insertedValues[0]).toMatchObject({
      conversationId: "c1",
      seq: 5,
      isCompactedSummary: true,
    });
    expect((insertedValues[0] as { partsJson: Array<{ text: string }> }).partsJson[0]!.text).toContain(
      "- Completed old work",
    );
    expect(executedSql.length).toBeGreaterThanOrEqual(4);
    expect(updatedSets).toContainEqual(expect.objectContaining({ supersededBySeq: 5 }));
    expect(updatedSets).toContainEqual(expect.objectContaining({ topicStartSeq: 5 }));
  });

  it("falls back to deterministic summary when LLM summarization fails", async () => {
    listMessagesMock.mockResolvedValue([
      msgRow(1, "user", [{ type: "text", text: "First topic" }]),
      msgRow(2, "assistant", [{ type: "text", text: "First answer" }]),
    ]);
    generateTextMock.mockRejectedValueOnce(new Error("timeout"));
    appendMessageMock.mockResolvedValueOnce({
      ...msgRow(3, "assistant", []),
      isCompactedSummary: true,
    });

    const res = await compactConversation("c1", "u1", {
      languageModel: {} as never,
      source: "manual",
    });

    expect(res).toEqual({
      compacted: true,
      summarySeq: 3,
      summarizedCount: 2,
      keptCount: 0,
      usedLlm: false,
    });
    expect(appendMessageMock).toHaveBeenCalledTimes(1);
  });

  it("passes conversation.topicStartSeq as minSeq and skips plain topic dividers", async () => {
    findConversationByIdMock.mockResolvedValueOnce({
      id: "c1",
      ownerUserId: "u1",
      lastUsedModelJson: null,
      topicStartSeq: 695,
    });
    listMessagesMock.mockResolvedValueOnce([
      {
        ...msgRow(695, "user", [{ type: "text", text: "New topic" }]),
        role: "system_divider",
      },
    ]);

    const res = await compactConversation("c1", "u1", {
      languageModel: {} as never,
      source: "manual",
    });

    expect(listMessagesMock).toHaveBeenCalledWith("c1", { minSeq: 695 });
    expect(res).toEqual({ compacted: false });
    expect(generateTextMock).not.toHaveBeenCalled();
    expect(appendMessageMock).not.toHaveBeenCalled();
  });

  it("injects user guidance instruction into the LLM compaction system prompt", async () => {
    listMessagesMock.mockResolvedValueOnce([
      msgRow(1, "user", [{ type: "text", text: "Keep the IBKR account rules" }]),
      msgRow(2, "assistant", [{ type: "text", text: "Noted" }]),
    ]);
    generateTextMock.mockResolvedValueOnce({ text: "- IBKR rules preserved" });
    appendMessageMock.mockResolvedValueOnce({
      ...msgRow(3, "assistant", []),
      isCompactedSummary: true,
    });

    await compactConversation("c1", "u1", {
      languageModel: {} as never,
      source: "manual",
      instruction: "保留所有风控参数",
    });

    expect(generateTextMock).toHaveBeenCalledTimes(1);
    const callArg = generateTextMock.mock.calls[0]![0] as { system: string };
    expect(callArg.system).toContain("保留所有风控参数");
  });
});
