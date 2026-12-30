import { describe, expect, it, vi } from "vitest";
import {
  attachmentWorkspacePath,
  hydrateModelMessages,
  partsToModelMessages,
} from "../src/agent/message-mapping.js";
import type { MessageRow } from "../src/db/schema.js";
import { resolveVisionSupport } from "../src/agent/runtime.js";

describe("multimodal image attachments & custom vision flag", () => {
  it("replays the same assistant, tool and notice parts with and without vision", async () => {
    const row = (role: MessageRow["role"], ...partsJson: unknown[]): MessageRow => ({
      id: "m", conversationId: "c", seq: 1, role, partsJson, supersededBySeq: null,
      isCompactedSummary: false, userId: null, createdAt: new Date(), updatedAt: new Date(),
    });
    const text = { type: "text", text: "answer" };
    const call = { type: "tool-call", toolCallId: "1", toolName: "glob", input: {} };
    const result = { type: "tool-result", toolCallId: "1", toolName: "glob", output: { type: "text", value: "ok" } };
    const rows = [
      { ...row("assistant", text), supersededBySeq: 2 },
      row("assistant", text, null, call, result),
      row("tool", call, result, text),
      row("tool", null, "skipped", text),
      row("system_divider", { type: "restart-resume-notice", text: "resumed" },
        { type: "background-task-notice", text: "done" }, text),
    ];
    const expected = [
      { role: "assistant", content: [text, call] },
      { role: "tool", content: [result] },
      { role: "user", content: "resumed\n\ndone" },
    ];
    expect(partsToModelMessages(rows)).toEqual(expected);
    const read = vi.fn();
    expect(await hydrateModelMessages(rows, { storage: { read }, supportsVision: true })).toEqual(expected);
    expect(read).not.toHaveBeenCalled();
  });

  const sampleRow = (key = "workspaces/w1/attachments/shot.png", sizeBytes = 12) =>
    ({
      id: "m1",
      conversationId: "c1",
      seq: 1,
      role: "user",
      supersededBySeq: null,
      isCompactedSummary: false,
      userId: "u1",
      createdAt: new Date(),
      updatedAt: new Date(),
      partsJson: [
        { type: "text", text: "What is in this screenshot?" },
        {
          type: "text",
          text: `[Image attachment: /workspace/attachments/shot.png (image/png, ${sizeBytes} bytes)]`,
        },
        {
          type: "image-ref",
          storageKey: key,
          filename: "shot.png",
          mimeType: "image/png",
          sizeBytes,
        },
      ],
    }) as never;

  it("inlines image bytes for VLM while preserving text path notes", async () => {
    const read = vi.fn().mockResolvedValue(Buffer.from("png-bytes"));
    const messages = await hydrateModelMessages([sampleRow()], {
      storage: { read },
      supportsVision: true,
      canReadKey: (key) => key.startsWith("workspaces/w1/"),
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(messages).toHaveLength(1);
    const content = messages[0]!.content as Array<{ type: string; mediaType?: string }>;
    expect(content.map((part) => part.type)).toEqual(["text", "text", "file"]);
    expect(content[2]?.mediaType).toBe("image/png");
  });

  it("skips storage reads and degrades cleanly for text-only models", async () => {
    const read = vi.fn();
    const messages = await hydrateModelMessages([sampleRow()], {
      storage: { read },
      supportsVision: false,
      canReadKey: () => true,
    });
    expect(read).not.toHaveBeenCalled();
    const content = messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(content.every((part) => part.type === "text")).toBe(true);
    expect(content.some((part) => part.text?.includes("does not support inline vision"))).toBe(true);
  });

  it("blocks unauthorized storage keys and skips oversized images", async () => {
    const read = vi.fn();
    const denied = await hydrateModelMessages([sampleRow("workspaces/other/secret.png")], {
      storage: { read },
      supportsVision: true,
      canReadKey: (key) => key.startsWith("workspaces/w1/"),
    });
    expect(read).not.toHaveBeenCalled();
    expect((denied[0]!.content as Array<{ type: string }>).some((p) => p.type === "file")).toBe(false);

    const oversized = await hydrateModelMessages([sampleRow("workspaces/w1/big.png", 11 * 1024 * 1024)], {
      storage: { read },
      supportsVision: true,
      canReadKey: () => true,
    });
    expect(read).not.toHaveBeenCalled();
    expect(
      (oversized[0]!.content as Array<{ type: string; text?: string }>).some((p) =>
        p.text?.includes("exceeds 10 MiB"),
      ),
    ).toBe(true);
  });

  it("defaults unknown custom models to non-vision and respects explicit toggles", () => {
    expect(resolveVisionSupport({ isCustom: true })).toBe(false);
    expect(resolveVisionSupport({ isCustom: true, endpointSupportsVision: true })).toBe(true);
    expect(resolveVisionSupport({ isCustom: true, endpointSupportsVision: false })).toBe(false);
    expect(resolveVisionSupport({ isCustom: false, catalogSupportsVision: true })).toBe(true);
    expect(resolveVisionSupport({ isCustom: false, catalogSupportsVision: false })).toBe(false);
  });

  it("formats real timestamped attachment paths from storageKey in fallback notes", async () => {
    expect(
      attachmentWorkspacePath(
        "users/u1/workspace/attachments/1798447036760-image.png",
        "image.png",
      ),
    ).toBe("/workspaces/default/attachments/1798447036760-image.png");

    const read = vi.fn();
    const messages = await hydrateModelMessages(
      [sampleRow("users/u1/workspace/attachments/1798447036760-shot.png")],
      {
        storage: { read },
        supportsVision: false,
        canReadKey: () => true,
      },
    );
    const content = messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(
      content.some((p) =>
        p.text?.includes("/workspaces/default/attachments/1798447036760-shot.png"),
      ),
    ).toBe(true);
  });
});
