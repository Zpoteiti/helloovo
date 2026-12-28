import { sanitizeImOutbound } from "./formatting.js";

export interface ProactiveChannelMessageInput {
  targetConversationId: string;
  userId: string;
  channel: string;
  text: string;
  appendMessage: (input: {
    conversationId: string;
    role: "assistant";
    partsJson: unknown[];
    userId: string;
  }) => Promise<unknown>;
  sendToConversation?: (
    conversationId: string,
    text: string,
    channel: string,
  ) => Promise<{ ok: boolean; error?: string }>;
}

export interface ProactiveChannelMessageResult {
  ok: boolean;
  skipped?: boolean;
  persisted?: boolean;
  message: string;
}

/**
 * Persist a proactive `message` tool delivery directly into the target
 * conversation (including channel_mirror) BEFORE/alongside external delivery.
 * This prevents the legacy "blind to its own sent message" bug: the next LLM
 * turn hydrates the assistant message from the conversation table.
 */
export async function persistProactiveChannelMessage(
  input: ProactiveChannelMessageInput,
): Promise<ProactiveChannelMessageResult> {
  const cleaned = sanitizeImOutbound(input.text);
  if (!cleaned) {
    return {
      ok: true,
      skipped: true,
      persisted: false,
      message: "Skipped empty or NO_REPLY message",
    };
  }
  await input.appendMessage({
    conversationId: input.targetConversationId,
    role: "assistant",
    partsJson: [{ type: "text", text: cleaned }],
    userId: input.userId,
  });
  if (!input.sendToConversation) {
    return {
      ok: true,
      persisted: true,
      message: `Delivered via ${input.channel}`,
    };
  }
  try {
    const result = await input.sendToConversation(
      input.targetConversationId,
      cleaned,
      input.channel,
    );
    if (!result.ok) {
      return {
        ok: false,
        persisted: true,
        message: `Saved to conversation history; external delivery failed: ${result.error ?? "unknown"}`,
      };
    }
    return {
      ok: true,
      persisted: true,
      message: `Delivered via ${input.channel}`,
    };
  } catch (error) {
    return {
      ok: false,
      persisted: true,
      message: `Saved to conversation history; external delivery failed: ${error instanceof Error ? error.message : "unknown"}`,
    };
  }
}
