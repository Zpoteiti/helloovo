import type { ToolResultImage } from "@helloovo/shared";
import { extractReadImage, extractReadPdf } from "./read-format.js";
import { extractCobrowserScreenshot } from "./tools.js";

const AI_SDK_TOOL_OUTPUT_TYPES = new Set([
  "text",
  "json",
  "error-text",
  "error-json",
  "content",
  "execution-denied",
]);

/**
 * Normalize tool results before persisting into `messages.parts_json`,
 * stripping bulky base64 payloads for screenshots, images, and PDFs while
 * preserving typed AI SDK outputs and optional screenshot image refs.
 */
export function serializeToolOutputForPersistence(
  output: unknown,
  images?: ToolResultImage[],
): Record<string, unknown> {
  const shot = extractCobrowserScreenshot(output);
  if (shot) {
    return {
      type: "json",
      value: {
        ok: true,
        result: { ...shot.metadata, dataOmitted: true },
        ...(images && images.length > 0 ? { images } : {}),
      },
    };
  }
  const readImg = extractReadImage(output);
  if (readImg) {
    return {
      type: "json",
      value: {
        ok: true,
        type: "image",
        path: readImg.path,
        mime: readImg.mime,
        sizeBytes: readImg.sizeBytes,
        dataOmitted: true,
      },
    };
  }
  const readPdf = extractReadPdf(output);
  if (readPdf) {
    return {
      type: "json",
      value: {
        ok: true,
        type: "pdf",
        path: readPdf.path,
        mime: readPdf.mime,
        sizeBytes: readPdf.sizeBytes,
        dataOmitted: true,
      },
    };
  }
  if (
    output &&
    typeof output === "object" &&
    "type" in (output as object) &&
    typeof (output as { type?: unknown }).type === "string" &&
    AI_SDK_TOOL_OUTPUT_TYPES.has((output as { type: string }).type)
  ) {
    return output as Record<string, unknown>;
  }
  return { type: "json", value: output ?? null };
}
