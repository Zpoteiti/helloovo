import type { Conversation } from "../db/schema.js";

export const GROUP_CONVERSATION_PREFIX = "Group: ";
export const DM_CONVERSATION_PREFIX = "DM: ";
export const NO_REPLY_TOKEN = "[NO_REPLY]";

const THINK_BLOCK_RE = /<think\b[^>]*>[\s\S]*?<\/think>/gi;
const UNCLOSED_THINK_RE = /<think\b[^>]*>[\s\S]*$/i;

/** Remove model reasoning blocks before any text leaves for an IM platform. */
export function stripThinkBlocks(text: string): string {
  if (!text) return "";
  let out = String(text).replace(THINK_BLOCK_RE, "");
  if (/<think\b[^>]*>/i.test(out)) {
    out = out.replace(UNCLOSED_THINK_RE, "");
  }
  return out.replace(/\r\n/g, "\n").trim();
}

/**
 * Clean an outbound IM reply. Returns null when the reply should stay silent
 * (empty after stripping reasoning, or the explicit NO_REPLY sentinel).
 */
export function sanitizeImOutbound(text: string | null | undefined): string | null {
  if (text == null) return null;
  const cleaned = stripThinkBlocks(String(text));
  if (!cleaned || cleaned === NO_REPLY_TOKEN || cleaned === "NO_ACTION") {
    return null;
  }
  return cleaned;
}

/**
 * Strip reasoning_content-ish fields from arbitrary provider payloads before
 * forwarding to IM. This is defense-in-depth; adapters only ever send text.
 */
export function stripReasoningFields<T extends Record<string, unknown>>(
  payload: T,
): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (
      key === "reasoning" ||
      key === "reasoning_content" ||
      key === "reasoningContent" ||
      key === "thinking"
    ) {
      continue;
    }
    out[key] = value;
  }
  return out as T;
}

/**
 * Escape untrusted external speaker text so it cannot break out of the
 * <untrusted_external_speaker> envelope or inject tags.
 */
export function escapeUntrustedText(text: string): string {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function wrapUntrustedExternalSpeaker(
  displayName: string,
  text: string,
): string {
  const name = escapeUntrustedText((displayName || "unknown").trim() || "unknown");
  const body = escapeUntrustedText(text);
  return `<untrusted_external_speaker>\n[${name} (unlinked)]: ${body}\n</untrusted_external_speaker>`;
}

export function buildChannelMirrorTitle(input: {
  connectionName: string;
  isGroup: boolean;
  externalChatId: string;
}): string {
  const prefix = input.isGroup ? GROUP_CONVERSATION_PREFIX : DM_CONVERSATION_PREFIX;
  const base = `${prefix}${input.connectionName} (${input.externalChatId})`;
  return base.slice(0, 200);
}

export function isGroupChannelConversation(
  conversation: Pick<Conversation, "kind" | "title"> | null | undefined,
): boolean {
  if (!conversation || conversation.kind !== "channel_mirror") return false;
  const title = conversation.title ?? "";
  if (title.startsWith(GROUP_CONVERSATION_PREFIX)) return true;
  if (title.startsWith(DM_CONVERSATION_PREFIX)) return false;
  // Legacy mirrors: be conservative and treat unknown channel mirrors as
  // group-like for memory isolation unless explicitly a DM.
  return true;
}

export function chunkText(text: string, maxLength: number): string[] {
  if (!text) return [];
  if (text.length <= maxLength) return [text];
  const chunks: string[] = [];
  let remaining = text;
  while (remaining.length > maxLength) {
    let cut = remaining.lastIndexOf("\n", maxLength);
    if (cut < Math.floor(maxLength * 0.5)) cut = maxLength;
    chunks.push(remaining.slice(0, cut).trimEnd());
    remaining = remaining.slice(cut).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}
