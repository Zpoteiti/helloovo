import type { ModelMessage } from "ai";

/** Conservative per-image token estimate covering OpenAI, Anthropic, Gemini, and Qwen-VL high-res images. */
export const ESTIMATED_IMAGE_TOKENS = 1_600;
const ESTIMATED_PDF_DEFAULT_TOKENS = 4_000;
const ESTIMATED_PDF_MIN_TOKENS = 1_500;
const ESTIMATED_PDF_MAX_TOKENS = 20_000;

function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let nonAscii = 0;
  let ascii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) > 127) {
      nonAscii += 1;
    } else {
      ascii += 1;
    }
  }
  return Math.ceil(ascii / 4 + nonAscii);
}

function byteLengthOfData(data: unknown): number | null {
  if (!data) return null;
  if (data instanceof Uint8Array) return data.byteLength;
  if (typeof ArrayBuffer !== "undefined" && data instanceof ArrayBuffer) return data.byteLength;
  if (typeof data === "string") {
    // Skip URLs; estimate base64 strings (~3/4 bytes per char).
    if (/^https?:\/\//i.test(data)) return null;
    const comma = data.indexOf(",");
    const payload = comma >= 0 && data.startsWith("data:") ? data.slice(comma + 1) : data;
    return Math.floor((payload.length * 3) / 4);
  }
  if (typeof data === "object" && "data" in (data as Record<string, unknown>)) {
    return byteLengthOfData((data as Record<string, unknown>).data);
  }
  return null;
}

function isImagePart(part: Record<string, unknown>): boolean {
  if (part.type === "image") return true;
  return (
    part.type === "file" &&
    typeof part.mediaType === "string" &&
    part.mediaType.toLowerCase().startsWith("image/")
  );
}

export function estimateMessageTokens(message: ModelMessage): number {
  if (typeof message.content === "string") {
    return estimateTextTokens(message.content) + 4;
  }
  if (!Array.isArray(message.content)) return 4;
  let total = 4;
  for (const raw of message.content) {
    if (!raw || typeof raw !== "object") continue;
    const part = raw as Record<string, unknown>;
    if (part.type === "text" && typeof part.text === "string") {
      total += estimateTextTokens(part.text);
    } else if (part.type === "reasoning" && typeof part.text === "string") {
      total += estimateTextTokens(part.text);
    } else if (isImagePart(part)) {
      total += ESTIMATED_IMAGE_TOKENS;
    } else if (part.type === "file") {
      const mediaType =
        typeof part.mediaType === "string" ? part.mediaType.toLowerCase() : "";
      const bytes = byteLengthOfData(part.data);
      if (mediaType === "application/pdf") {
        total +=
          bytes === null
            ? ESTIMATED_PDF_DEFAULT_TOKENS
            : Math.min(
                ESTIMATED_PDF_MAX_TOKENS,
                Math.max(ESTIMATED_PDF_MIN_TOKENS, Math.ceil(bytes / 1_000)),
              );
      } else {
        total +=
          bytes === null
            ? 500
            : Math.min(10_000, Math.max(200, Math.ceil(bytes / 4)));
      }
    } else if (part.type === "tool-call") {
      total += estimateTextTokens(String(part.toolName ?? ""));
      try {
        total += estimateTextTokens(JSON.stringify(part.input ?? null));
      } catch {
        total += 64;
      }
    } else if (part.type === "tool-result") {
      total += estimateTextTokens(String(part.toolName ?? ""));
      try {
        total += estimateTextTokens(JSON.stringify(part.output ?? null));
      } catch {
        total += 128;
      }
    }
  }
  return total;
}

export function estimateMessagesTokens(messages: readonly ModelMessage[]): number {
  let total = 0;
  for (const msg of messages) {
    total += estimateMessageTokens(msg);
  }
  return total;
}

/**
 * Estimate token cost of the trailing user turn(s) added after the last recorded
 * provider `inputTokens` sample (e.g. a user pasting 10 images with 1 word).
 */
export function estimateLatestUserTurnTokens(messages: readonly ModelMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]!.role === "user") {
      return estimateMessageTokens(messages[i]!);
    }
  }
  return 0;
}

function degradedImagePlaceholder(part: Record<string, unknown>): string {
  const filename =
    typeof part.filename === "string" && part.filename.trim()
      ? part.filename.trim()
      : "image";
  const mediaType =
    typeof part.mediaType === "string" && part.mediaType.trim()
      ? part.mediaType.trim()
      : "image/*";
  return `[Image attachment at /workspaces/default/attachments/${filename} (${mediaType}) — omitted from context to fit window; call read_file on the path if needed.]`;
}

/**
 * Replace inline image parts in older user messages with lightweight text
 * placeholders while keeping the latest `keepLastUserImages` user message(s)
 * with images intact. Returns `{ messages, degradedCount }`.
 */
export function degradeOlderInlineImages(
  messages: readonly ModelMessage[],
  options: { keepLastUserImages?: number } = {},
): { messages: ModelMessage[]; degradedCount: number } {
  const keepCount = Math.max(0, options.keepLastUserImages ?? 1);
  let remainingToKeep = keepCount;
  let degradedCount = 0;

  const out: ModelMessage[] = new Array(messages.length);
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role !== "user" || !Array.isArray(msg.content)) {
      out[i] = msg;
      continue;
    }
    const hasInlineImage = msg.content.some(
      (part) =>
        !!part &&
        typeof part === "object" &&
        isImagePart(part as unknown as Record<string, unknown>),
    );
    if (!hasInlineImage) {
      out[i] = msg;
      continue;
    }
    if (remainingToKeep > 0) {
      remainingToKeep -= 1;
      out[i] = msg;
      continue;
    }
    const replaced = msg.content.map((raw) => {
      if (
        raw &&
        typeof raw === "object" &&
        isImagePart(raw as unknown as Record<string, unknown>)
      ) {
        degradedCount += 1;
        return {
          type: "text" as const,
          text: degradedImagePlaceholder(raw as unknown as Record<string, unknown>),
        };
      }
      return raw;
    });
    out[i] = { ...msg, content: replaced } as ModelMessage;
  }

  return { messages: out, degradedCount };
}

const CONTEXT_OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[_\s-]*length[_\s-]*exceeded/i,
  /maximum context length/i,
  /context window/i,
  /prompt is too long/i,
  /prompt too long/i,
  /input is too long/i,
  /too many tokens/i,
  /exceeds the maximum number of tokens/i,
  /token limit.*exceed/i,
  /exceed.*token limit/i,
  /request too large.*token/i,
  /reduce the length of the messages/i,
];

export function isContextOverflowError(error: unknown): boolean {
  const parts: string[] = [];
  if (typeof error === "string") {
    parts.push(error);
  } else if (error && typeof error === "object") {
    const obj = error as Record<string, unknown>;
    if (typeof obj.message === "string") parts.push(obj.message);
    if (typeof obj.code === "string") parts.push(obj.code);
    if (typeof obj.responseBody === "string") parts.push(obj.responseBody);
    if (obj.cause && typeof obj.cause === "object") {
      const cause = obj.cause as Record<string, unknown>;
      if (typeof cause.message === "string") parts.push(cause.message);
    }
  }
  const combined = parts.join(" ");
  if (!combined) return false;
  return CONTEXT_OVERFLOW_PATTERNS.some((re) => re.test(combined));
}
