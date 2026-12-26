import path from "node:path";

export const MAX_READ_LINES = 2000;
export const MAX_READ_BYTES = 50 * 1024;
export const MAX_READ_IMAGE_BYTES = 10 * 1024 * 1024;
export const EXCERPT_CHARS = 2000;
export const DOC_EXTENSIONS = new Set([".xlsx", ".xlsm", ".pdf", ".docx"]);

const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export function detectImageMime(filename: string, bytes: Buffer): string | null {
  if (bytes.byteLength >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return "image/png";
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (bytes.byteLength >= 6) {
    const head = bytes.subarray(0, 6).toString("ascii");
    if (head === "GIF87a" || head === "GIF89a") return "image/gif";
  }
  if (
    bytes.byteLength >= 12 &&
    bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
    bytes.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return "image/webp";
  }
  const ext = path.posix.extname(filename.toLowerCase());
  return IMAGE_EXT_MIMES[ext] ?? null;
}

export function isBinaryBuffer(bytes: Buffer): boolean {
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
  totalLines: number;
  next?: number;
  truncated: boolean;
}

function formatByteSize(bytes: number): string {
  return bytes >= 1024 * 1024
    ? `${(bytes / (1024 * 1024)).toFixed(1)} MB`
    : `${Math.max(1, Math.ceil(bytes / 1024))} KB`;
}

/**
 * Format text content in OpenCode's style: 1-based `<line>: <content>`,
 * 50 KB page cap, oversized single-line excerpt, negative tail offsets,
 * and explicit continuation hints.
 */
export function formatTextPage(
  filePath: string,
  text: string,
  options: { offset?: number; limit?: number; totalLinesHint?: number } = {},
): FormattedTextPage {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const rawLines = normalized.split("\n");
  // Drop trailing empty slot produced by a final newline.
  const lines =
    rawLines.length > 0 && rawLines[rawLines.length - 1] === ""
      ? rawLines.slice(0, -1)
      : rawLines;
  const totalLines = options.totalLinesHint ?? lines.length;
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

  if (lines.length === 0) {
    return {
      ok: true,
      type: "text",
      path: filePath,
      content: `Read file ${filePath}, 0 lines`,
      startLine: 1,
      endLine: 0,
      totalLines,
      truncated: false,
    };
  }

  let startIndex: number;
  let pastEnd = false;
  if (requestedOffset < 0) {
    startIndex = Math.max(0, lines.length + requestedOffset);
  } else if (requestedOffset <= 1) {
    startIndex = 0;
  } else if (requestedOffset > lines.length) {
    pastEnd = true;
    startIndex = Math.max(0, lines.length - Math.min(limit, 100));
  } else {
    startIndex = requestedOffset - 1;
  }

  const outLines: string[] = [];
  let bytesUsed = 0;
  let endIndex = startIndex - 1;
  let next: number | undefined;

  for (let i = startIndex; i < lines.length; i += 1) {
    if (outLines.length >= limit) {
      next = i + 1;
      break;
    }
    const lineText = lines[i]!;
    const lineBytes = Buffer.byteLength(lineText, "utf8");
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
      if (i + 1 < lines.length) next = i + 2;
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
  const header =
    `Read file ${filePath}, lines ${startLine}-${endLine} of ${totalLines}` +
    (pastEnd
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
    totalLines,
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

function stemOf(name: string): string {
  const ext = path.posix.extname(name);
  return (ext ? name.slice(0, -ext.length) : name) || name;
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

export interface ExtractedReadImage {
  path: string;
  mime: string;
  format: "png" | "jpeg" | "gif" | "webp";
  data: string;
  sizeBytes: number;
}

export function extractReadImage(output: unknown): ExtractedReadImage | null {
  if (!output || typeof output !== "object") return null;
  const outer = output as Record<string, unknown>;
  if (outer.ok === false) return null;

  let rec: Record<string, unknown> | null = outer;
  if (outer.type !== "image" && Array.isArray(outer.content)) {
    rec = null;
    for (const item of outer.content) {
      if (!item || typeof item !== "object") continue;
      const part = item as Record<string, unknown>;
      if (part.type !== "text" || typeof part.text !== "string") continue;
      try {
        const parsed = JSON.parse(part.text) as Record<string, unknown>;
        if (parsed && parsed.ok !== false && parsed.type === "image") {
          rec = parsed;
          break;
        }
      } catch {
        // non-JSON text part
      }
    }
  }
  if (!rec || rec.ok === false || rec.type !== "image") return null;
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
