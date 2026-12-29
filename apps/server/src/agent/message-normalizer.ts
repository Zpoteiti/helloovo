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
  /** Whether the target model + endpoint accepts native application/pdf input. */
  supportsPdf?: boolean;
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
  return `[Image attachment at /workspaces/default/attachments/${filename ?? "image"} (${mediaType}); this model does not support inline vision.]`;
}

function pdfNote(filename: string | undefined): string {
  return `[PDF attachment "${filename ?? "document.pdf"}" omitted; this model/endpoint does not support native PDF input. Use exec in the cloud sandbox with Python (pypdf / pymupdf) or render pages to PNG for a vision model.]`;
}

function splitImagePlaceholder(mediaType: string): string {
  return `[Image omitted from tool result (${mediaType}); attached in the following user message.]`;
}

function splitPdfPlaceholder(filename: string | undefined): string {
  return `[PDF omitted from tool result (${filename ?? "document.pdf"}); attached in the following user message.]`;
}

function isImagePart(part: { type: string; mediaType?: string }): boolean {
  return (
    part.type === "image" ||
    (part.type === "file" && (part.mediaType ?? "").startsWith("image/"))
  );
}

function isPdfPart(part: { type: string; mediaType?: string }): boolean {
  if (part.type !== "file") return false;
  return (part.mediaType ?? "").split(";")[0]?.trim().toLowerCase() === "application/pdf";
}

function cloneFileData(data: FilePart["data"]): FilePart["data"] {
  if (data && typeof data === "object" && "type" in data) {
    if (data.type === "data") return { type: "data", data: data.data };
    if (data.type === "url") return { type: "url", url: data.url };
    if (data.type === "reference") return { type: "reference", reference: data.reference };
    if (data.type === "text") return { type: "text", text: data.text };
  }
  return data;
}

function normalizeToolResultOutput(
  part: ToolResultPart,
  options: NormalizeOptions,
  collectedAttachments: FilePart[],
): ToolResultPart {
  const output = part.output;
  if (output.type !== "content") return part;
  const supportsVision = options.supportsVision !== false;
  const supportsPdf = options.supportsPdf ?? options.targetProvider !== "openai_compatible";
  const splitImages =
    options.targetProvider === "openai_compatible" || options.chatCompletions === true;
  const textParts: string[] = [];
  const keptFiles: Array<Extract<(typeof output.value)[number], { type: "file" }>> = [];
  for (const item of output.value) {
    if (item.type === "text") {
      textParts.push(item.text);
    } else if (item.type === "file") {
      if (isPdfPart(item)) {
        if (!supportsPdf) {
          textParts.push(pdfNote(item.filename));
        } else {
          // Lift tool-result PDFs into an immediately following synthetic user message
          // so native endpoints and proxies that disallow non-image files in tool_result succeed.
          collectedAttachments.push({
            type: "file",
            data: cloneFileData(item.data),
            mediaType: item.mediaType,
            filename: item.filename,
          });
          textParts.push(splitPdfPlaceholder(item.filename));
        }
        continue;
      }
      if (!(item.mediaType ?? "").startsWith("image/")) {
        if (splitImages) {
          textParts.push(`[File attachment: ${item.filename ?? "file"} (${item.mediaType})]`);
        } else {
          keptFiles.push(item);
        }
        continue;
      }
      if (!supportsVision) {
        textParts.push(attachmentNote(item.filename, item.mediaType));
      } else if (splitImages) {
        collectedAttachments.push({
          type: "file",
          data: cloneFileData(item.data),
          mediaType: item.mediaType,
          filename: item.filename,
        });
        textParts.push(splitImagePlaceholder(item.mediaType));
      } else {
        keptFiles.push(item);
      }
    }
  }
  if (!splitImages && keptFiles.length > 0) {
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
 * - degrades images to `/workspaces/default/attachments/` notes on non-VLM models
 */
export function normalizeMessagesForProvider(
  messages: ModelMessage[],
  options: NormalizeOptions,
): ModelMessage[] {
  const targetKeys = PROVIDER_OPTION_KEYS[options.targetProvider];
  const switchedProvider =
    options.sourceProvider !== undefined && options.sourceProvider !== options.targetProvider;
  const supportsVision = options.supportsVision !== false;
  const supportsPdf = options.supportsPdf ?? options.targetProvider !== "openai_compatible";
  const result: ModelMessage[] = [];

  for (const message of messages) {
    if (message.role === "user") {
      if (typeof message.content === "string") {
        result.push(message);
        continue;
      }
      const content = message.content.map((part) => {
        if (!supportsVision && isImagePart(part)) {
          const filePart = part as FilePart;
          return {
            type: "text" as const,
            text: attachmentNote(filePart.filename, filePart.mediaType ?? "image"),
          };
        }
        if (!supportsPdf && isPdfPart(part)) {
          const filePart = part as FilePart;
          return {
            type: "text" as const,
            text: pdfNote(filePart.filename),
          };
        }
        return part;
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
          const partSource = (part as { sourceProvider?: ProviderKind }).sourceProvider;
          const effectiveSource = partSource ?? options.sourceProvider;
          const partSwitched =
            effectiveSource !== undefined && effectiveSource !== options.targetProvider;
          if (partSwitched || switchedProvider) continue;
          const kept = filterProviderOptions(
            part.providerOptions as Record<string, unknown> | undefined,
            targetKeys,
            true,
          );
          if (kept) {
            const cleanPart = { ...part, providerOptions: kept } as Record<string, unknown>;
            delete cleanPart.sourceProvider;
            content.push(cleanPart as AssistantPart);
            continue;
          }
          // Preserve unsigned plain-text reasoning_content for OpenAI-compatible
          // providers (e.g. DeepSeek tool loops require reasoning_content replay).
          if (
            part.type === "reasoning" &&
            options.targetProvider === "openai_compatible" &&
            (effectiveSource === "openai_compatible" || effectiveSource === undefined)
          ) {
            content.push({
              type: "reasoning",
              text: part.text,
            } as AssistantPart);
          }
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
      if (content.length === 0) continue;
      const normalized: AssistantModelMessage = { ...message, content };
      result.push(normalized);
      continue;
    }

    if (message.role === "tool") {
      const pendingAttachments: FilePart[] = [];
      const content = message.content.map((part) => {
        if (part.type !== "tool-result") return part;
        return {
          ...normalizeToolResultOutput(part, options, pendingAttachments),
          toolCallId: sanitizeToolCallId(part.toolCallId),
        };
      });
      const normalized: ToolModelMessage = { ...message, content };
      result.push(normalized);
      if (pendingAttachments.length > 0) {
        const hasPdf = pendingAttachments.some((item) => isPdfPart(item));
        const hasImage = pendingAttachments.some((item) => isImagePart(item));
        const label =
          hasPdf && hasImage
            ? "Files returned by the tool calls above:"
            : hasPdf
              ? "PDF documents returned by the tool calls above:"
              : "Images returned by the tool calls above:";
        result.push({
          role: "user",
          content: [{ type: "text", text: label }, ...pendingAttachments],
        });
      }
      continue;
    }

    result.push(message);
  }

  return result;
}
