export {
  DOC_EXTENSIONS,
  EXCERPT_CHARS,
  MAX_READ_BYTES,
  MAX_READ_IMAGE_BYTES,
  MAX_READ_LINES,
  MAX_READ_PDF_BYTES,
  detectImageMime,
  findSimilarNames,
  formatDirectoryPage,
  formatTextPage,
  isBinaryBuffer,
  isPdfEncrypted,
  type FormattedTextPage,
} from "@helloovo/shared";

interface ExtractedReadImage {
  path: string;
  mime: string;
  format: "png" | "jpeg" | "gif" | "webp";
  data: string;
  sizeBytes: number;
}

interface ExtractedReadPdf {
  path: string;
  mime: "application/pdf";
  data: string;
  sizeBytes: number;
}

function unwrapMcpTypedObject(output: unknown, targetType: string): Record<string, unknown> | null {
  if (!output || typeof output !== "object") return null;
  const outer = output as Record<string, unknown>;
  if (outer.ok === false) return null;
  if (outer.type === targetType) return outer;
  if (Array.isArray(outer.content)) {
    for (const item of outer.content) {
      if (!item || typeof item !== "object") continue;
      const part = item as Record<string, unknown>;
      if (part.type !== "text" || typeof part.text !== "string") continue;
      try {
        const parsed = JSON.parse(part.text) as Record<string, unknown>;
        if (parsed && parsed.ok !== false && parsed.type === targetType) {
          return parsed;
        }
      } catch {
        // non-JSON text part
      }
    }
  }
  return null;
}

export function extractReadPdf(output: unknown): ExtractedReadPdf | null {
  const rec = unwrapMcpTypedObject(output, "pdf");
  if (!rec) return null;
  if (typeof rec.data !== "string" || !rec.data) return null;
  return {
    path: String(rec.path ?? "document.pdf"),
    mime: "application/pdf",
    data: rec.data,
    sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : 0,
  };
}

export function extractReadImage(output: unknown): ExtractedReadImage | null {
  const rec = unwrapMcpTypedObject(output, "image");
  if (!rec) return null;
  if (typeof rec.data !== "string" || !rec.data) return null;
  if (typeof rec.mime !== "string" || !rec.mime.startsWith("image/")) return null;
  const format =
    rec.mime === "image/png"
      ? "png"
      : rec.mime === "image/gif"
        ? "gif"
        : rec.mime === "image/webp"
          ? "webp"
          : "jpeg";
  return {
    path: String(rec.path ?? "image"),
    mime: rec.mime,
    format,
    data: rec.data,
    sizeBytes: typeof rec.sizeBytes === "number" ? rec.sizeBytes : 0,
  };
}
