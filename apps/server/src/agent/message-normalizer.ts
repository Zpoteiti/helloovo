import type {
  AssistantModelMessage,
  FilePart,
  ModelMessage,
  ToolModelMessage,
  ToolResultPart,
  UserModelMessage,
} from "ai";

type AssistantPart = Exclude<AssistantModelMessage["content"], string>[number];
import type { ProviderKind, ReasoningTier } from "@helloovo/shared";

export interface NormalizeOptions {
  targetProvider: ProviderKind;
  sourceProvider?: ProviderKind;
  supportsVision?: boolean;
  /** Force Chat Completions image splitting even for non-openai_compatible targets. */
  chatCompletions?: boolean;
  reasoning?: ReasoningTier;
}

const TOOL_CALL_ID_RE = /[^A-Za-z0-9_-]/g;
const PROVIDER_OPTION_KEYS: Record<ProviderKind, string[]> = {
  openai: ["openai"],
  anthropic: ["anthropic"],
  google: ["google"],
  openai_compatible: ["openai-compatible", "openaiCompatible"],
};

export function sanitizeToolCallId(id: string): string {
  const cleaned = id.replace(TOOL_CALL_ID_RE, "_").replace(/^_+|_+$/g, "");
  const base = cleaned || "call";
  return base.length <= 64 ? base : base.slice(0, 64);
}

function attachmentNote(filename: string | undefined, mediaType: string): string {
  return `[Image attachment at /workspace/attachments/${filename ?? "image"} (${mediaType}); this model does not support inline vision.]`;
}

function splitImagePlaceholder(mediaType: string): string {
  return `[Image omitted from tool result (${mediaType}); attached in the following user message.]`;
}

function isImagePart(part: { type: string; mediaType?: string }): boolean {
  return (
    part.type === "image" ||
    (part.type === "file" && (part.mediaType ?? "").startsWith("image/"))
  );
}

function normalizeToolResultOutput(
  part: ToolResultPart,
  options: NormalizeOptions,
  collectedImages: FilePart[],
): ToolResultPart {
  const output = part.output;
  if (output.type !== "content") return part;
  const supportsVision = options.supportsVision !== false;
  const splitImages =
    options.targetProvider === "openai_compatible" || options.chatCompletions === true;
  const textParts: string[] = [];
  const keptFiles: Array<Extract<(typeof output.value)[number], { type: "file" }>> = [];
  for (const item of output.value) {
    if (item.type === "text") {
      textParts.push(item.text);
    } else if (item.type === "file") {
      if (!(item.mediaType ?? "").startsWith("image/")) {
        keptFiles.push(item);
        continue;
      }
      if (!supportsVision) {
        textParts.push(attachmentNote(item.filename, item.mediaType));
      } else if (splitImages) {
        const data = item.data;
        let fileData: FilePart["data"];
        if (data && typeof data === "object") {
          if ("type" in data && data.type === "data") {
            fileData = { type: "data", data: data.data };
          } else if ("type" in data && data.type === "url") {
            fileData = { type: "url", url: data.url };
          } else if ("type" in data && data.type === "reference") {
            fileData = { type: "reference", reference: data.reference };
          } else if ("type" in data && data.type === "text") {
            fileData = { type: "text", text: data.text };
          } else {
            fileData = data as FilePart["data"];
          }
        } else {
          fileData = data as FilePart["data"];
        }
        collectedImages.push({
          type: "file",
          data: fileData,
          mediaType: item.mediaType,
          filename: item.filename,
        });
        textParts.push(splitImagePlaceholder(item.mediaType));
      } else {
        keptFiles.push(item);
      }
    }
  }
  if (!splitImages && supportsVision && keptFiles.length > 0) {
    return {
      ...part,
      output: {
        type: "content",
        value: [
          ...textParts.map((text) => ({ type: "text" as const, text })),
          ...keptFiles,
        ],
      },
    };
  }
  if (keptFiles.length > 0 && splitImages) {
    // Non-image files stay inline as text placeholders for Chat Completions.
    for (const file of keptFiles) {
      textParts.push(`[File attachment: ${file.filename ?? "file"} (${file.mediaType})]`);
    }
  }
  return {
    ...part,
    output: { type: "text", value: textParts.join("\n") || "(empty tool result)" },
  };
}

export function resolveReasoningOption(
  tier: ReasoningTier | undefined,
): Exclude<ReasoningTier, "provider-default"> | undefined {
  if (!tier || tier === "provider-default") return undefined;
  return tier;
}

function isNonEmptyProviderPayload(value: unknown): boolean {
  if (typeof value === "string") return value.trim().length > 0;
  if (!value || typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).some((entry) => {
    if (entry == null) return false;
    if (typeof entry === "string") return entry.trim().length > 0;
    return true;
  });
}

/**
 * Keep only provider options owned by the target provider. For reasoning parts
 * this also verifies a real signature/thoughtSignature payload exists so
 * unsigned reasoning is never replayed back to a provider.
 */
function filterProviderOptions(
  providerOptions: Record<string, unknown> | undefined,
  targetKeys: string[],
  requireSignature: boolean,
): Record<string, unknown> | undefined {
  if (!providerOptions) return undefined;
  const filtered: Record<string, unknown> = {};
  for (const key of targetKeys) {
    const value = providerOptions[key];
    if (value == null) continue;
    if (requireSignature && !isNonEmptyProviderPayload(value)) continue;
    filtered[key] = value;
  }
  return Object.keys(filtered).length > 0 ? filtered : undefined;
}

/**
 * Pure cross-provider message normalizer run in `prepareStep`:
 * - strips foreign/unsigned reasoning blocks on provider switch
 * - normalizes toolCallId format
 * - splits tool image parts into a trailing user image block on Chat Completions
 * - degrades images to `/workspace/attachments/` notes on non-VLM models
 */
export function normalizeMessagesForProvider(
  messages: ModelMessage[],
  options: NormalizeOptions,
): ModelMessage[] {
  const targetKeys = PROVIDER_OPTION_KEYS[options.targetProvider];
  const switchedProvider =
    options.sourceProvider !== undefined && options.sourceProvider !== options.targetProvider;
  const supportsVision = options.supportsVision !== false;
  const splitToolImages =
    options.targetProvider === "openai_compatible" || options.chatCompletions === true;
  const collectedImages: FilePart[] = [];
  const result: ModelMessage[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      if (typeof message.content === "string") {
        result.push(message);
        continue;
      }
      const content = message.content.map((part) => {
        if (supportsVision || !isImagePart(part)) return part;
        const filePart = part as FilePart;
        return {
          type: "text" as const,
          text: attachmentNote(filePart.filename, filePart.mediaType ?? "image"),
        };
      });
      const normalized: UserModelMessage = { ...message, content };
      result.push(normalized);
      continue;
    }

    if (message.role === "assistant") {
      if (typeof message.content === "string") {
        result.push(message);
        continue;
      }
      const content: AssistantPart[] = [];
      for (const part of message.content) {
        if (part.type === "reasoning" || part.type === "reasoning-file") {
          if (options.reasoning === "none") continue;
          const kept = filterProviderOptions(
            part.providerOptions as Record<string, unknown> | undefined,
            targetKeys,
            true,
          );
          if (switchedProvider || !kept) continue;
          content.push({ ...part, providerOptions: kept } as AssistantPart);
          continue;
        }
        if (part.type === "tool-call") {
          const kept = filterProviderOptions(
            part.providerOptions as Record<string, unknown> | undefined,
            targetKeys,
            false,
          );
          const normalizedCall = {
            ...part,
            toolCallId: sanitizeToolCallId(part.toolCallId),
          } as AssistantPart;
          if (kept) {
            (normalizedCall as { providerOptions?: Record<string, unknown> }).providerOptions = kept;
          } else {
            delete (normalizedCall as { providerOptions?: Record<string, unknown> }).providerOptions;
          }
          content.push(normalizedCall);
          continue;
        }
        content.push(part);
      }
      const normalized: AssistantModelMessage = { ...message, content };
      result.push(normalized);
      continue;
    }

    if (message.role === "tool") {
      const content = message.content.map((part) => {
        if (part.type !== "tool-result") return part;
        return {
          ...normalizeToolResultOutput(part, options, collectedImages),
          toolCallId: sanitizeToolCallId(part.toolCallId),
        };
      });
      const normalized: ToolModelMessage = { ...message, content };
      result.push(normalized);
      continue;
    }

    result.push(message);
  }

  if (splitToolImages && collectedImages.length > 0) {
    result.push({
      role: "user",
      content: [
        {
          type: "text",
          text: "Images returned by the tool calls above:",
        },
        ...collectedImages,
      ],
    });
  }

  return result;
}
