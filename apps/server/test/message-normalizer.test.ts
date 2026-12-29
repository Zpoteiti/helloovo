import { describe, expect, it } from "vitest";
import type { ModelMessage } from "ai";
import {
  normalizeMessagesForProvider,
  resolveReasoningOption,
  sanitizeToolCallId,
} from "../src/agent/message-normalizer.js";
import {
  MAX_PERSISTED_REASONING_CHARS,
  buildStepMessageBatch,
  extractStepReasoning,
} from "../src/agent/execution-helpers.js";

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

  it("degrades images to /workspaces/default/attachments note on non-VLM models", () => {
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
    expect(content.some((part) => part.text?.includes("/workspaces/default/attachments/pic.jpg"))).toBe(true);
  });

  it("strips PDF parts non-destructively when supportsPdf is false and lifts tool-result PDFs when true", () => {
    const history: ModelMessage[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "summarize this" },
          {
            type: "file",
            mediaType: "application/pdf",
            filename: "deck.pdf",
            data: { type: "data", data: "JVBERi0xLjQ=" },
          },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "tool-call", toolCallId: "call_pdf", toolName: "read_file", input: { path: "a.pdf" } }],
      },
      {
        role: "tool",
        content: [
          {
            type: "tool-result",
            toolCallId: "call_pdf",
            toolName: "read_file",
            output: {
              type: "content",
              value: [
                { type: "text", text: "PDF read" },
                {
                  type: "file",
                  mediaType: "application/pdf",
                  filename: "a.pdf",
                  data: { type: "data", data: "JVBERi0xLjQ=" },
                },
              ],
            },
          },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
    ];

    // Step 1: non-PDF model (e.g. openai_compatible) strips both user and tool-result PDFs.
    const stripped = normalizeMessagesForProvider(history, {
      targetProvider: "openai_compatible",
      supportsVision: true,
      supportsPdf: false,
    });
    const strippedUser = stripped[0]!.content as Array<{ type: string; text?: string }>;
    expect(strippedUser.some((p) => p.type === "file")).toBe(false);
    expect(strippedUser.some((p) => p.text?.includes('PDF attachment "deck.pdf" omitted'))).toBe(true);
    const strippedTool = (stripped[2]!.content as Array<{ output: { type: string; value: string } }>)[0]!;
    expect(strippedTool.output.type).toBe("text");
    expect(strippedTool.output.value).toContain('PDF attachment "a.pdf" omitted');
    expect(stripped).toHaveLength(4);

    // Step 2: switching back to a PDF-capable native model restores user PDF and lifts tool-result PDF right after tool msg.
    const restored = normalizeMessagesForProvider(history, {
      targetProvider: "anthropic",
      supportsVision: true,
      supportsPdf: true,
    });
    expect(restored).toHaveLength(5);
    const restoredUser = restored[0]!.content as Array<{ type: string; mediaType?: string }>;
    expect(restoredUser.some((p) => p.type === "file" && p.mediaType === "application/pdf")).toBe(true);
    const toolPart = (restored[2]!.content as Array<{ output: { type: string; value: string } }>)[0]!;
    expect(toolPart.output.type).toBe("text");
    expect(toolPart.output.value).toContain("PDF omitted from tool result (a.pdf)");
    expect(restored[3]!.role).toBe("user");
    const lifted = restored[3]!.content as Array<{ type: string; mediaType?: string; filename?: string }>;
    expect(lifted.some((p) => p.type === "file" && p.mediaType === "application/pdf" && p.filename === "a.pdf")).toBe(true);
    expect(restored[4]!.role).toBe("assistant");
  });

  it("omits reasoning option when unspecified or provider-default", () => {
    expect(resolveReasoningOption(undefined)).toBeUndefined();
    expect(resolveReasoningOption("provider-default")).toBeUndefined();
    expect(resolveReasoningOption("high")).toBe("high");
  });

  it("persists step reasoning with metadata and replays openai_compatible reasoning_content safely", () => {
    const extracted = extractStepReasoning({
      reasoning: [
        {
          type: "reasoning",
          text: "check tool output",
          providerMetadata: { anthropic: { signature: "sig-1" } },
        },
      ],
      reasoningText: "fallback ignored",
    });
    expect(extracted).toEqual([
      {
        text: "check tool output",
        providerMetadata: { anthropic: { signature: "sig-1" } },
      },
    ]);
    expect(extractStepReasoning({ reasoningText: "plain deepseek thought" })).toEqual([
      { text: "plain deepseek thought" },
    ]);

    const batch = buildStepMessageBatch({
      text: "done",
      reasoning: [
        { text: "plan first" },
        { text: "x".repeat(MAX_PERSISTED_REASONING_CHARS + 50) },
      ],
      sourceProvider: "openai_compatible",
      toolCalls: [],
      toolResults: [],
    });
    const parts = batch[0]!.partsJson as Array<Record<string, unknown>>;
    expect(parts[0]).toMatchObject({
      type: "reasoning",
      text: "plan first",
      sourceProvider: "openai_compatible",
    });
    expect(String(parts[1]?.text)).toContain("[truncated]");
    expect(parts[2]).toEqual({ type: "text", text: "done" });

    // Replaying persisted openai_compatible reasoning to openai_compatible keeps text and strips sourceProvider.
    const sameCompat = normalizeMessagesForProvider(
      [{ role: "assistant", content: [parts[0]!, parts[2]!] as never }],
      { targetProvider: "openai_compatible", reasoning: "high" },
    );
    const sameContent = sameCompat[0]!.content as Array<Record<string, unknown>>;
    expect(sameContent).toEqual([
      { type: "reasoning", text: "plan first" },
      { type: "text", text: "done" },
    ]);

    // Switching from openai_compatible to anthropic strips unsigned reasoning.
    const switchedToAnthropic = normalizeMessagesForProvider(
      [{ role: "assistant", content: [parts[0]!, parts[2]!] as never }],
      { targetProvider: "anthropic", reasoning: "high" },
    );
    expect(switchedToAnthropic[0]!.content).toEqual([{ type: "text", text: "done" }]);

    // Disabling reasoning strips reasoning_content even on openai_compatible.
    const disabledReasoning = normalizeMessagesForProvider(
      [{ role: "assistant", content: [parts[0]!, parts[2]!] as never }],
      { targetProvider: "openai_compatible", reasoning: "none" },
    );
    expect(disabledReasoning[0]!.content).toEqual([{ type: "text", text: "done" }]);

    // Switching from anthropic signed reasoning to openai_compatible strips it.
    const anthropicToCompat = normalizeMessagesForProvider(
      [
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "claude thought",
              sourceProvider: "anthropic",
              providerOptions: { anthropic: { signature: "sig-1" } },
            },
            { type: "text", text: "ok" },
          ] as never,
        },
      ],
      { targetProvider: "openai_compatible", reasoning: "high" },
    );
    expect(anthropicToCompat[0]!.content).toEqual([{ type: "text", text: "ok" }]);
  });

  it("drops assistant messages that become empty after stripping reasoning", () => {
    const normalized = normalizeMessagesForProvider(
      [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: [
            {
              type: "reasoning",
              text: "aborted before replying",
              sourceProvider: "openai_compatible",
            },
          ] as never,
        },
        { role: "user", content: "continue" },
      ],
      { targetProvider: "anthropic", reasoning: "high" },
    );
    expect(normalized).toEqual([
      { role: "user", content: "hi" },
      { role: "user", content: "continue" },
    ]);
  });
});
