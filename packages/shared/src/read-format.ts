export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 50 * 1024;
export const MAX_READ_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_READ_PDF_BYTES = 20 * 1024 * 1024;
export const EXCERPT_CHARS = 2000;
export const DOC_EXTENSIONS = new Set([".xlsx", ".xlsm", ".xls", ".pdf", ".docx", ".doc", ".pptx", ".ppt"]);

const PDF_HEADER_BYTES = new TextEncoder().encode("%PDF-");
const PDF_ENCRYPT_RE = /\/Encrypt(?:\s+\d+\s+\d+\s+R|\s*<<)/;

/**
 * Lightweight, dependency-free check for password-protected / encrypted PDFs.
 * Looks for a PDF `/Encrypt` trailer/xref dictionary reference without pulling
 * in a full PDF parser.
 */
export function isPdfEncrypted(bytes: Uint8Array): boolean {
  if (bytes.byteLength < PDF_HEADER_BYTES.length) return false;
  let hasHeader = false;
  const headerScanLimit = Math.min(bytes.byteLength - PDF_HEADER_BYTES.length, 1024);
  for (let i = 0; i <= headerScanLimit; i += 1) {
    let match = true;
    for (let j = 0; j < PDF_HEADER_BYTES.length; j += 1) {
      if (bytes[i + j] !== PDF_HEADER_BYTES[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      hasHeader = true;
      break;
    }
  }
  if (!hasHeader) return false;
  const chunk = 64 * 1024;
  const overlap = 64;
  for (let i = 0; i < bytes.byteLength; i += chunk) {
    const start = i === 0 ? 0 : i - overlap;
    const end = Math.min(i + chunk, bytes.byteLength);
    if (PDF_ENCRYPT_RE.test(String.fromCharCode(...bytes.subarray(start, end)))) {
      return true;
    }
  }
  return false;
}

const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

const UTF8_ENCODER = new TextEncoder();

function byteLengthUtf8(text: string): number {
  return UTF8_ENCODER.encode(text).byteLength;
}

function extnameLower(filePath: string): string {
  const base = filePath.split(/[\\/]/).pop() ?? filePath;
  const dot = base.lastIndexOf(".");
  return dot > 0 ? base.slice(dot).toLowerCase() : "";
}

function stemOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name) || name;
}

function matchesAscii(bytes: Uint8Array, offset: number, ascii: string): boolean {
  if (bytes.byteLength < offset + ascii.length) return false;
  for (let i = 0; i < ascii.length; i += 1) {
    if (bytes[offset + i] !== ascii.charCodeAt(i)) return false;
  }
  return true;
}

export function detectImageMime(filename: string, bytes: Uint8Array): string | null {
  if (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (matchesAscii(bytes, 0, "GIF87a") || matchesAscii(bytes, 0, "GIF89a")) {
    return "image/gif";
  }
  if (matchesAscii(bytes, 0, "RIFF") && matchesAscii(bytes, 8, "WEBP")) {
    return "image/webp";
  }
  return IMAGE_EXT_MIMES[extnameLower(filename)] ?? null;
}

export function isBinaryBuffer(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 256 * 1024);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  return false;
}

export interface FormattedTextPage {
  ok: true;
  type: "text";
  path: string;
  content: string;
  startLine: number;
  endLine: number;
  totalLines?: number;
  next?: number;
  truncated: boolean;
}

function formatByteSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

export function textPageRange(size: number, options: { offset?: number; limit?: number }) {
  const requestedOffset =
    typeof options.offset === "number" && Number.isFinite(options.offset)
      ? Math.trunc(options.offset)
      : 1;
  const limit = Math.min(
    MAX_READ_LINES,
    Math.max(
      1,
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.trunc(options.limit)
        : MAX_READ_LINES,
    ),
  );

  let startIndex: number;
  let pastEnd = false;
  if (requestedOffset < 0) {
    startIndex = Math.max(0, size + requestedOffset);
  } else if (requestedOffset <= 1) {
    startIndex = 0;
  } else if (requestedOffset > size) {
    pastEnd = true;
    startIndex = Math.max(0, size - Math.min(limit, 100));
  } else {
    startIndex = requestedOffset - 1;
  }

  return { requestedOffset, startIndex, pastEnd, limit };
}

/**
 * Format text content in OpenCode's style: 1-based `<line>: <content>`,
 * 50 KB page cap, oversized single-line excerpt, negative tail offsets,
 * and explicit continuation hints.
 */
export function formatTextPage(
  filePath: string,
  text: string,
  options: {
    offset?: number;
    limit?: number;
    /** Explicit total line count, or `null` when unknown (e.g. byte-capped read). */
    totalLinesHint?: number | null;
    dropLastLine?: boolean;
    /** Lines preceding a bounded window from a large file. */
    lineBase?: number;
    firstLineBytes?: number;
  } = {},
): FormattedTextPage {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  if (options.dropLastLine) rawLines.pop();
  const lines =
    !options.dropLastLine && rawLines.length > 0 && rawLines[rawLines.length - 1] === ""
      ? rawLines.slice(0, -1)
      : rawLines;
  const totalLines =
    options.totalLinesHint === null
      ? undefined
      : (options.totalLinesHint ?? lines.length);
  const base = options.lineBase ?? 0;
  const { requestedOffset, startIndex, pastEnd, limit } = textPageRange(totalLines ?? base + lines.length, options);
  if (lines.length === 0) {
    return {
      ok: true,
      type: "text",
      path: filePath,
      content: `Read file ${filePath}, 0 lines`,
      startLine: 1,
      endLine: 0,
      ...(totalLines !== undefined ? { totalLines } : {}),
      truncated: false,
    };
  }

  const outLines: string[] = [];
  let bytesUsed = 0;
  let endIndex = startIndex - 1;
  let next: number | undefined;

  for (let i = startIndex; i < base + lines.length; i += 1) {
    if (outLines.length >= limit) {
      next = i + 1;
      break;
    }
    const lineText = lines[i - base]!;
    const lineBytes = i === base && options.firstLineBytes !== undefined ? options.firstLineBytes : byteLengthUtf8(lineText);
    if (lineBytes > MAX_READ_BYTES) {
      if (outLines.length > 0) {
        next = i + 1;
        break;
      }
      const excerpt = lineText.slice(0, EXCERPT_CHARS);
      outLines.push(
        `${i + 1}: [line ${i + 1} is ${formatByteSize(lineBytes)}; only its first ${EXCERPT_CHARS} characters are shown below]\n${excerpt}`,
      );
      endIndex = i;
      if (i + 1 < base + lines.length) next = i + 2;
      break;
    }
    const cost = lineBytes + (outLines.length > 0 ? 1 : 0);
    if (outLines.length > 0 && bytesUsed + cost > MAX_READ_BYTES) {
      next = i + 1;
      break;
    }
    outLines.push(`${i + 1}: ${lineText}`);
    bytesUsed += cost;
    endIndex = i;
  }

  const startLine = startIndex + 1;
  const endLine = Math.max(startLine, endIndex + 1);
  if (totalLines !== undefined && endLine < totalLines) next ??= endLine + 1;
  const rangeLabel =
    totalLines !== undefined
      ? `Read file ${filePath}, lines ${startLine}-${endLine} of ${totalLines}`
      : `Read file ${filePath}, lines ${startLine}-${endLine}`;
  const header =
    rangeLabel +
    (pastEnd && totalLines !== undefined
      ? ` (offset ${requestedOffset} is past the end; the file has ${totalLines} ${totalLines === 1 ? "line" : "lines"})`
      : "");
  const body = [header, ...outLines];
  if (next !== undefined) {
    body.push(`[Output truncated. Continue reading with offset: ${next}]`);
  }
  return {
    ok: true,
    type: "text",
    path: filePath,
    content: body.join("\n"),
    startLine,
    endLine,
    ...(totalLines !== undefined ? { totalLines } : {}),
    ...(next !== undefined ? { next } : {}),
    truncated: next !== undefined,
  };
}

export function formatDirectoryPage(
  dirPath: string,
  entries: string[],
  options: { offset?: number; limit?: number } = {},
) {
  const start =
    typeof options.offset === "number" && Number.isFinite(options.offset) && options.offset > 0
      ? Math.trunc(options.offset)
      : 1;
  const limit = Math.min(
    MAX_READ_LINES,
    Math.max(
      1,
      typeof options.limit === "number" && Number.isFinite(options.limit)
        ? Math.trunc(options.limit)
        : MAX_READ_LINES,
    ),
  );
  const slice = entries.slice(start - 1, start - 1 + limit);
  const next = start - 1 + slice.length < entries.length ? start + slice.length : undefined;
  const lines = [
    slice.length === 0
      ? `Read directory ${dirPath || "."}, 0 entries`
      : `Read directory ${dirPath || "."}, entries ${start}-${start + slice.length - 1} of ${entries.length}`,
    ...slice,
  ];
  if (next !== undefined) {
    lines.push(`[Output truncated. Continue reading with offset: ${next}]`);
  }
  return {
    ok: true as const,
    type: "directory" as const,
    path: dirPath || ".",
    entries: slice,
    content: lines.join("\n"),
    ...(next !== undefined ? { next } : {}),
    truncated: next !== undefined,
  };
}

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      current[j] = Math.min(
        previous[j]! + 1,
        current[j - 1]! + 1,
        previous[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length]!;
}

/** Rank sibling entries against a missing filename (OpenCode-style hints). */
export function findSimilarNames(names: readonly string[], requested: string): string[] {
  const name = requested.toLowerCase();
  const wanted = stemOf(name);
  const typos = wanted.length < 3 ? 0 : wanted.length < 5 ? 1 : 2;
  const ranked: Array<{ entry: string; rank: number; distance: number }> = [];

  for (const entry of names) {
    if (entry === requested) continue;
    const candidate = entry.toLowerCase();
    const found = stemOf(candidate);
    let rank: number | undefined;
    if (candidate === name) rank = 1;
    else if (found === wanted) rank = 2;
    else if (
      Math.min(found.length, wanted.length) >= 3 &&
      (candidate.includes(name) ||
        name.includes(candidate) ||
        found.includes(wanted) ||
        wanted.includes(found))
    ) {
      rank = 3;
    } else if (
      typos > 0 &&
      Math.abs(found.length - wanted.length) <= typos &&
      editDistance(found, wanted) <= typos
    ) {
      rank = 4;
    }
    if (rank !== undefined) {
      ranked.push({ entry, rank, distance: editDistance(candidate, name) });
    }
  }
  return ranked
    .sort((a, b) => a.rank - b.rank || a.distance - b.distance || a.entry.localeCompare(b.entry))
    .slice(0, 3)
    .map((item) => item.entry);
}
