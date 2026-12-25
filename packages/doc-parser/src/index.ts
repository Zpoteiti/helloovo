import ExcelJS from "exceljs";
import mammoth from "mammoth";
import { Readable } from "node:stream";
import { extractText, getDocumentProxy } from "unpdf";

const STREAMING_XLSX_THRESHOLD_BYTES = 5 * 1024 * 1024;
const DEFAULT_MAX_ROWS_PER_SHEET = 200;
const DEFAULT_MAX_CHARS = 120_000;

export interface ParseDocumentOptions {
  maxRowsPerSheet?: number;
  maxChars?: number;
}

export interface ParsedDocument {
  format: "xlsx" | "pdf" | "docx" | "text";
  text: string;
  truncated: boolean;
  metadata: Record<string, unknown>;
}

function cellToString(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") {
    if ("text" in value && typeof (value as { text: unknown }).text === "string") {
      return (value as { text: string }).text;
    }
    if ("result" in value) return cellToString((value as { result: unknown }).result);
    if ("richText" in value && Array.isArray((value as { richText: unknown[] }).richText)) {
      return (value as { richText: Array<{ text?: string }> }).richText
        .map((r) => r.text ?? "")
        .join("");
    }
  }
  return JSON.stringify(value);
}

function truncateText(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n\n...[truncated at ${maxChars} chars of ${text.length}]`,
    truncated: true,
  };
}

async function parseXlsx(bytes: Buffer, opts: ParseDocumentOptions): Promise<ParsedDocument> {
  const maxRows = opts.maxRowsPerSheet ?? DEFAULT_MAX_ROWS_PER_SHEET;
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const useStreaming = bytes.byteLength >= STREAMING_XLSX_THRESHOLD_BYTES;
  const sections: string[] = [];
  let sheetCount = 0;
  let anyTruncated = false;

  if (useStreaming) {
    const reader = new ExcelJS.stream.xlsx.WorkbookReader(Readable.from(bytes), {
      entries: "emit",
      sharedStrings: "cache",
      worksheets: "emit",
    });
    for await (const worksheet of reader) {
      sheetCount += 1;
      const sheetName = (worksheet as unknown as { name?: string }).name;
      const lines: string[] = [`## Sheet: ${sheetName || `Sheet ${sheetCount}`}`];
      let rowCount = 0;
      for await (const row of worksheet) {
        rowCount += 1;
        if (rowCount > maxRows) {
          anyTruncated = true;
          lines.push(`... (truncated after ${maxRows} rows)`);
          break;
        }
        const vals = Array.isArray(row.values) ? row.values.slice(1).map(cellToString) : [];
        if (vals.some((v) => v.length > 0)) {
          lines.push(`| ${vals.join(" | ")} |`);
        }
      }
      sections.push(lines.join("\n"));
    }
  } else {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(bytes as unknown as ExcelJS.Buffer);
    wb.eachSheet((ws) => {
      sheetCount += 1;
      const lines: string[] = [`## Sheet: ${ws.name}`];
      let rowCount = 0;
      ws.eachRow({ includeEmpty: false }, (row) => {
        rowCount += 1;
        if (rowCount > maxRows) {
          if (rowCount === maxRows + 1) {
            anyTruncated = true;
            lines.push(`... (truncated after ${maxRows} rows)`);
          }
          return;
        }
        const vals = Array.isArray(row.values) ? row.values.slice(1).map(cellToString) : [];
        lines.push(`| ${vals.join(" | ")} |`);
      });
      sections.push(lines.join("\n"));
    });
  }

  const out = truncateText(sections.join("\n\n"), maxChars);
  return {
    format: "xlsx",
    text: out.text,
    truncated: anyTruncated || out.truncated,
    metadata: { sheetCount, streaming: useStreaming, sizeBytes: bytes.byteLength },
  };
}

async function parsePdf(bytes: Buffer, opts: ParseDocumentOptions): Promise<ParsedDocument> {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const pdf = await getDocumentProxy(new Uint8Array(bytes));
  const { totalPages, text } = await extractText(pdf, { mergePages: true });
  const out = truncateText(Array.isArray(text) ? text.join("\n\n") : text, maxChars);
  return {
    format: "pdf",
    text: out.text,
    truncated: out.truncated,
    metadata: { totalPages, sizeBytes: bytes.byteLength },
  };
}

async function parseDocx(bytes: Buffer, opts: ParseDocumentOptions): Promise<ParsedDocument> {
  const maxChars = opts.maxChars ?? DEFAULT_MAX_CHARS;
  const result = await mammoth.extractRawText({ buffer: bytes });
  const out = truncateText(result.value, maxChars);
  return {
    format: "docx",
    text: out.text,
    truncated: out.truncated,
    metadata: { warnings: result.messages.length, sizeBytes: bytes.byteLength },
  };
}

export async function parseDocument(
  bytes: Uint8Array | Buffer,
  filename: string,
  opts: ParseDocumentOptions = {},
): Promise<ParsedDocument> {
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  const lower = filename.toLowerCase();
  if (lower.endsWith(".xlsx") || lower.endsWith(".xlsm")) {
    return parseXlsx(buf, opts);
  }
  if (lower.endsWith(".pdf")) {
    return parsePdf(buf, opts);
  }
  if (lower.endsWith(".docx")) {
    return parseDocx(buf, opts);
  }
  const out = truncateText(buf.toString("utf8"), opts.maxChars ?? DEFAULT_MAX_CHARS);
  return {
    format: "text",
    text: out.text,
    truncated: out.truncated,
    metadata: { sizeBytes: buf.byteLength },
  };
}
