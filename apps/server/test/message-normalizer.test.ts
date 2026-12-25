import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import {
  normalizeMessagesForProvider,
  resolveReasoningOption,
  sanitizeToolCallId,
} from "../src/agent/message-normalizer.js";

describe("message normalizer", () => {
  it("strips foreign reasoning blocks when switching providers", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "thinking", providerOptions: { anthropic: { signature: "x" } } },
          { type: "text", text: "answer" },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "openai",
      sourceProvider: "anthropic",
    });
    const content = normalized[0]!.content as Array<{ type: string }>;
    expect(content.some((part) => part.type === "reasoning")).toBe(false);
    expect(content.some((part) => part.type === "text")).toBe(true);
  });

  it("keeps signed reasoning for the same provider and strips unsigned blocks", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "kept", providerOptions: { anthropic: { signature: "sig" } } },
          { type: "reasoning", text: "unsigned" },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "anthropic",
      sourceProvider: "anthropic",
    });
    const content = normalized[0]!.content as Array<{ type: string; text?: string }>;
    expect(content).toHaveLength(1);
    expect(content[0]?.text).toBe("kept");
  });

  it("preserves Google thoughtSignature on reasoning and tool-call parts for same-provider turns", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "plan",
            providerOptions: { google: { thoughtSignature: "reasoning-sig" } },
          },
          { type: "reasoning", text: "unsigned thought" },
          {
            type: "tool-call",
            toolCallId: "call:gemini/1",
            toolName: "exec",
            input: { command: "ls" },
            providerOptions: { google: { thoughtSignature: "tool-sig" } },
          },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "google",
      sourceProvider: "google",
    });
    const content = normalized[0]!.content as Array<{
      type: string;
      text?: string;
      providerOptions?: { google?: { thoughtSignature?: string } };
      toolCallId?: string;
    }>;
    expect(content).toHaveLength(2);
    expect(content[0]).toMatchObject({
      type: "reasoning",
      text: "plan",
      providerOptions: { google: { thoughtSignature: "reasoning-sig" } },
    });
    expect(content[1]).toMatchObject({
      type: "tool-call",
      toolCallId: "call_gemini_1",
      providerOptions: { google: { thoughtSignature: "tool-sig" } },
    });
  });

  it("strips foreign reasoning and foreign tool-call provider options on provider switch", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "gemini thought",
            providerOptions: { google: { thoughtSignature: "reasoning-sig" } },
          },
          {
            type: "tool-call",
            toolCallId: "call_1",
            toolName: "exec",
            input: {},
            providerOptions: { google: { thoughtSignature: "tool-sig" } },
          },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "openai",
      sourceProvider: "google",
    });
    const content = normalized[0]!.content as Array<{
      type: string;
      providerOptions?: Record<string, unknown>;
    }>;
    expect(content.some((part) => part.type === "reasoning")).toBe(false);
    const toolCall = content.find((part) => part.type === "tool-call");
    expect(toolCall).toBeTruthy();
    expect(toolCall?.providerOptions).toBeUndefined();
  });

  it("strips empty/unsigned provider options on reasoning for the same provider", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          {
            type: "reasoning",
            text: "empty signature",
            providerOptions: { google: {} },
          },
          {
            type: "reasoning",
            text: "signed",
            providerOptions: { google: { thoughtSignature: "sig" } },
          },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "google",
      sourceProvider: "google",
    });
    const content = normalized[0]!.content as Array<{ type: string; text?: string }>;
    expect(content).toHaveLength(1);
    expect(content[0]?.text).toBe("signed");
  });

  it("normalizes toolCallId across assistant tool-call and tool-result", () => {
    expect(sanitizeToolCallId("call:bad/id.1")).toBe("call_bad_id_1");
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call:bad/id", toolName: "exec", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call:bad/id",
            toolName: "exec",
            output: { type: "text", value: "ok" },
          },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "openai_compatible",
    });
    const call = (normalized[0]!.content as Array<{ toolCallId?: string }>)[0]!;
    const result = (normalized[1]!.content as Array<{ toolCallId?: string }>)[0]!;
    expect(call.toolCallId).toBe("call_bad_id");
    expect(result.toolCallId).toBe("call_bad_id");
  });

  it("splits tool image parts into tool placeholder + trailing user image block on openai_compatible", () => {
    const messages: ModelMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool-call", toolCallId: "call_1", toolName: "screenshot", input: {} },
        ],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_1",
            toolName: "screenshot",
            output: {
              type: "content",
              value: [
                { type: "text", text: "Captured screenshot" },
                {
                  type: "file",
                  mediaType: "image/png",
                  filename: "shot.png",
                  data: { type: "data", data: "iVBORw0KGgo=" },
                },
              ],
            },
          },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "openai_compatible",
    });
    expect(normalized).toHaveLength(3);
    const toolPart = (normalized[1]!.content as Array<{ output: { type: string; value: string } }>)[0]!;
    expect(toolPart.output.type).toBe("text");
    expect(toolPart.output.value).toContain("Captured screenshot");
    expect(toolPart.output.value).toContain("Image omitted from tool result");
    const trailing = normalized[2]!;
    expect(trailing.role).toBe("user");
    const userContent = trailing.content as Array<{ type: string; mediaType?: string }>;
    expect(userContent.some((part) => part.type === "file" && part.mediaType === "image/png")).toBe(true);
  });

  it("degrades images to /workspace/attachments note on non-VLM models", () => {
    const messages: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "see image" },
          {
            type: "file",
            mediaType: "image/jpeg",
            filename: "pic.jpg",
            data: { type: "url", url: "https://example.com/pic.jpg" },
          },
        ],
      },
    ];
    const normalized = normalizeMessagesForProvider(messages, {
      targetProvider: "openai",
      supportsVision: false,
    });
    const content = normalized[0]!.content as Array<{ type: string; text?: string }>;
    expect(content.some((part) => part.type === "file")).toBe(false);
    expect(content.some((part) => part.text?.includes("/workspace/attachments/pic.jpg"))).toBe(true);
  });

  it("omits reasoning option when unspecified or provider-default", () => {
    expect(resolveReasoningOption(undefined)).toBeUndefined();
    expect(resolveReasoningOption("provider-default")).toBeUndefined();
    expect(resolveReasoningOption("high")).toBe("high");
  });
});
