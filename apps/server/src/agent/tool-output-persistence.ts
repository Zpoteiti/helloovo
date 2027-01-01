import type { ToolResultImage } from "@helloovo/shared";
import { extractReadImage, extractReadPdf } from "./read-format.js";
import { asRecord } from "../lib/value.js";

export interface ExtractedScreenshot {
  data: string;
  mime: string;
  format: "jpeg" | "png";
  metadata: Record<string, unknown>;
}

/**
 * Extract a Co-Browser screenshot payload from either a direct action result
 * or an MCP `callTool` wrapper (`{ ok: true, result: { content: [{ text }] } }`).
 */
export function extractCobrowserScreenshot(output: unknown): ExtractedScreenshot | null {
  const outer = asRecord(output);
  if (outer.ok === false) return null;

  const isShot = (item: Record<string, unknown>) =>
    item.action === "screenshot" && typeof item.data === "string";
  const inner = outer.result;
  let candidate = outer;
  if (inner && typeof inner === "object") {
    candidate = asRecord(inner);
    if (!isShot(candidate) && candidate.result && typeof candidate.result === "object") {
      candidate = asRecord(candidate.result);
    } else if (!isShot(candidate) && Array.isArray(candidate.content)) {
      for (const item of candidate.content) {
        const part = asRecord(item);
        if (part.type !== "text" || typeof part.text !== "string") continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = asRecord(JSON.parse(part.text));
        } catch {
          // Ordinary MCP text is not a screenshot payload.
          continue;
        }
        const result = parsed.result && typeof parsed.result === "object" ? asRecord(parsed.result) : parsed;
        if (parsed.ok !== false && isShot(result)) {
          candidate = result;
          break;
        }
      }
    }
  }
  if (!isShot(candidate)) return null;
  const { data, base64: _omitted, ...metadata } = candidate;
  const { mime } = metadata;
  if (typeof data !== "string" || !data || typeof mime !== "string" || !mime.startsWith("image/")) return null;
  const format = metadata.format === "png" || mime === "image/png" ? "png" : "jpeg";
  return { data, mime, format, metadata };
}

/** One byte-free representation for both live event summaries and persisted history. */
export function describeToolMedia(output: unknown) {
  const shot = extractCobrowserScreenshot(output);
  if (shot) {
    return { shot, value: { ok: true, result: { ...shot.metadata, dataOmitted: true } } };
  }
  const image = extractReadImage(output);
  const file = image ?? extractReadPdf(output);
  if (!file) return null;
  const { path, mime, sizeBytes } = file;
  return {
    shot: null,
    value: { ok: true, type: image ? "image" : "pdf", path, mime, sizeBytes, dataOmitted: true },
  };
}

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
  const media = describeToolMedia(output);
  if (media) {
    const value = media.shot && images?.length ? { ...media.value, images } : media.value;
    return { type: "json", value };
  }
  const record = asRecord(output);
  if (typeof record.type === "string" && AI_SDK_TOOL_OUTPUT_TYPES.has(record.type)) return record;
  return { type: "json", value: output ?? null };
}

/**
 * UTF-8-safe head+tail preview for offloaded tool outputs (adapted from
 * anomalyco/opencode `packages/core/src/tool-output.ts`, MIT License).
 * Tail is weighted larger because shell errors, tracebacks, and test summaries
 * normally appear at the end of long output.
 */
function isUtf8Continuation(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

function formatByteSize(bytes: number): string {
  const kb = bytes / 1024;
  if (kb < 1) return bytes === 1 ? "1 byte" : `${bytes} bytes`;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`;
}

function countNewlines(buf: Buffer): number {
  let count = 0;
  for (let i = buf.indexOf(10); i !== -1; i = buf.indexOf(10, i + 1)) count += 1;
  return count;
}

export function formatKeepEndsPreview(
  serialized: string,
  savedPath: string,
  options: { headBytes?: number; tailBytes?: number } = {},
): string {
  const headLimit = Math.max(256, options.headBytes ?? 1024);
  const tailLimit = Math.max(256, options.tailBytes ?? 3072);
  const buf = Buffer.from(serialized, "utf8");
  if (buf.byteLength <= headLimit + tailLimit) return serialized;

  let headEnd = Math.min(headLimit, buf.byteLength);
  const headLineEnd = buf.lastIndexOf(10, headEnd - 1) + 1;
  if (headLineEnd > headLimit / 2) {
    headEnd = headLineEnd;
  } else {
    while (headEnd > 0 && isUtf8Continuation(buf[headEnd]!)) headEnd -= 1;
  }

  let tailStart = Math.max(headEnd, buf.byteLength - tailLimit);
  const nextLine = buf.indexOf(10, tailStart);
  if (
    nextLine !== -1 &&
    nextLine + 1 < buf.byteLength &&
    nextLine + 1 - tailStart < (buf.byteLength - tailStart) / 2
  ) {
    tailStart = nextLine + 1;
  } else {
    while (tailStart < buf.byteLength && isUtf8Continuation(buf[tailStart]!)) tailStart += 1;
  }

  const head = buf.subarray(0, headEnd);
  const tail = buf.subarray(tailStart);
  const cutBytes = Math.max(0, buf.byteLength - head.byteLength - tail.byteLength);
  const totalNewlines = countNewlines(buf);
  let note: string;
  if (totalNewlines > 0) {
    const totalLines = totalNewlines + (buf[buf.byteLength - 1] === 10 ? 0 : 1);
    const startCutLine = countNewlines(head) + 1;
    const tailLines = countNewlines(tail) + (tail.byteLength > 0 && tail[tail.byteLength - 1] !== 10 ? 1 : 0);
    const tailCutsLine = tail.byteLength > 0 && tailStart > 0 && buf[tailStart - 1] !== 10;
    const endCutLine = totalLines - tailLines + (tailCutsLine ? 1 : 0);
    const partial = (head.byteLength > 0 && head[head.byteLength - 1] !== 10) || tailCutsLine;
    const range = startCutLine === endCutLine ? `line ${startCutLine}` : `lines ${startCutLine}-${endCutLine}`;
    note = `[${partial ? "part of " : ""}${range} of ${totalLines} cut (${formatByteSize(cutBytes)}); full output saved to ${savedPath}]`;
  } else {
    note = `[${formatByteSize(cutBytes)} cut; full output saved to ${savedPath}]`;
  }
  const headStr = head.toString("utf8");
  const tailStr = tail.toString("utf8");
  const sepBefore = headStr.length > 0 && !headStr.endsWith("\n") ? "\n" : "";
  const sepAfter = tailStr.length > 0 && !tailStr.startsWith("\n") ? "\n" : "";
  return `${headStr}${sepBefore}${note}${sepAfter}${tailStr}`;
}
