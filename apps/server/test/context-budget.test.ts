import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import {
  ESTIMATED_IMAGE_TOKENS,
  degradeOlderInlineImages,
  estimateLatestUserTurnTokens,
  estimateMessageTokens,
  isContextOverflowError,
} from "../src/agent/context-budget.js";

describe("context-budget", () => {
  it("conservatively counts 10 pasted images even with 1 character of text", () => {
    const images = Array.from({ length: 10 }, (_, idx) => ({
      type: "file" as const,
      data: { type: "data" as const, data: new Uint8Array(1024) },
      mediaType: "image/png",
      filename: `img-${idx}.png`,
    }));
    const msg = {
      role: "user" as const,
      content: [{ type: "text" as const, text: "看" }, ...images],
    } as ModelMessage;
    const est = estimateMessageTokens(msg);
    expect(est).toBeGreaterThanOrEqual(10 * ESTIMATED_IMAGE_TOKENS);
    expect(estimateLatestUserTurnTokens([{ role: "assistant", content: "ok" }, msg])).toBe(est);
  });

  it("estimates PDF tokens proportionally within bounds", () => {
    const pdfMsg = {
      role: "user" as const,
      content: [
        {
          type: "file" as const,
          data: { type: "data" as const, data: new Uint8Array(12_000_000) },
          mediaType: "application/pdf",
          filename: "deck.pdf",
        },
      ],
    } as ModelMessage;
    expect(estimateMessageTokens(pdfMsg)).toBeGreaterThanOrEqual(10_000);
    expect(estimateMessageTokens(pdfMsg)).toBeLessThanOrEqual(20_004);
  });

  it("degrades older inline images while keeping latest user image turn intact", () => {
    const makeImgMsg = (name: string): ModelMessage =>
      ({
        role: "user",
        content: [
          { type: "text", text: `check ${name}` },
          {
            type: "file",
            data: { type: "data", data: new Uint8Array(10) },
            mediaType: "image/png",
            filename: name,
          },
        ],
      }) as ModelMessage;

    const history: ModelMessage[] = [
      makeImgMsg("old.png"),
      { role: "assistant", content: "saw old" },
      makeImgMsg("new.png"),
    ];

    const res = degradeOlderInlineImages(history, { keepLastUserImages: 1 });
    expect(res.degradedCount).toBe(1);
    expect(Array.isArray(res.messages[0]!.content)).toBe(true);
    const oldParts = res.messages[0]!.content as Array<{ type: string; text?: string }>;
    expect(oldParts.every((p) => p.type === "text")).toBe(true);
    expect(oldParts[1]!.text).toContain("/workspaces/default/attachments/old.png");

    const newParts = res.messages[2]!.content as Array<{ type: string }>;
    expect(newParts.some((p) => p.type === "file")).toBe(true);

    const dropAll = degradeOlderInlineImages(history, { keepLastUserImages: 0 });
    expect(dropAll.degradedCount).toBe(2);
  });

  it("detects provider context overflow errors across formats", () => {
    expect(isContextOverflowError(new Error("This model's maximum context length is 128000 tokens"))).toBe(true);
    expect(isContextOverflowError({ code: "context_length_exceeded", message: "too long" })).toBe(true);
    expect(isContextOverflowError(new Error("prompt is too long: 210000 tokens > 200000 maximum"))).toBe(true);
    expect(isContextOverflowError(new Error("Rate limit exceeded"))).toBe(false);
    expect(isContextOverflowError(new Error("Insufficient credits (402)"))).toBe(false);
  });
});
