import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { glob as fsGlob } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "@helloovo/doc-parser";
import { codedError, resolveSafePath } from "./security.js";

export type Roots = string | string[];

const DOC_EXTENSIONS = new Set([".xlsx", ".xlsm", ".pdf", ".docx"]);
const IMAGE_EXT_MIMES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const TEXT_READ_BYTE_CAP = 2 * 1024 * 1024;
const MAX_PAGE_BYTES = 50 * 1024;
const MAX_READ_IMAGE_BYTES = 10 * 1024 * 1024;
const EXCERPT_CHARS = 2000;
const MAX_LINE_LIMIT = 2000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

function detectImageMime(filePath: string, bytes: Buffer): string | null {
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
  if (bytes.byteLength >= 12 && bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP") {
    return "image/webp";
  }
  return IMAGE_EXT_MIMES[path.extname(filePath).toLowerCase()] ?? null;
}

function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, idx) => idx);
  for (let i = 1; i <= a.length; i += 1) {
    const curr = [i];
    for (let j = 1; j <= b.length; j += 1) {
      curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = curr;
  }
  return prev[b.length]!;
}

async function suggestSimilarPaths(roots: Roots, requested: string): Promise<string[]> {
  try {
    const dir = path.dirname(requested);
    const dirAbs = await resolveSafePath(roots, dir === "." ? "." : dir);
    const entries = await readdir(dirAbs);
    const target = path.basename(requested).toLowerCase();
    const targetStem = path.basename(target, path.extname(target));
    const maxTypos = targetStem.length < 3 ? 0 : targetStem.length < 5 ? 1 : 2;
    return entries
      .map((entry) => {
        const lower = entry.toLowerCase();
        const stem = path.basename(lower, path.extname(lower));
        let rank: number | undefined;
        if (lower === target) rank = 1;
        else if (stem === targetStem) rank = 2;
        else if (Math.min(stem.length, targetStem.length) >= 3 && (lower.includes(target) || target.includes(lower))) rank = 3;
        else if (maxTypos > 0 && Math.abs(stem.length - targetStem.length) <= maxTypos && editDistance(stem, targetStem) <= maxTypos) rank = 4;
        return rank === undefined ? null : { entry, rank, dist: editDistance(lower, target) };
      })
      .filter((x): x is { entry: string; rank: number; dist: number } => x !== null)
      .sort((a, b) => a.rank - b.rank || a.dist - b.dist || a.entry.localeCompare(b.entry))
      .slice(0, 3)
      .map((item) => (dir === "." ? item.entry : path.posix.join(dir.replace(/\\/g, "/"), item.entry)));
  } catch {
    return [];
  }
}

async function writeAtomic(abs: string, data: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tmp, data);
    await rename(tmp, abs);
  } catch (err) {
    await unlink(tmp).catch(() => {});
    throw err;
  }
}

export interface ReadFileArgs {
  path: string;
  offset?: number;
  limit?: number;
  maxChars?: number;
}

export async function readFileTool(roots: Roots, args: ReadFileArgs) {
  let abs: string;
  try {
    abs = await resolveSafePath(roots, args.path);
  } catch (err) {
    if ((err as { code?: string })?.code === "not_found") {
      const suggestions = await suggestSimilarPaths(roots, args.path);
      if (suggestions.length > 0) {
        throw codedError("not_found", `File not found: ${args.path}\n\nDid you mean one of these?\n${suggestions.join("\n")}`);
      }
    }
    throw err;
  }
  let info;
  try {
    info = await stat(abs);
  } catch {
    const suggestions = await suggestSimilarPaths(roots, args.path);
    const hint = suggestions.length > 0 ? `\n\nDid you mean one of these?\n${suggestions.join("\n")}` : "";
    throw codedError("not_found", `File not found: ${args.path}${hint}`);
  }
  if (info.isDirectory()) {
    const dirents = await readdir(abs, { withFileTypes: true });
    const sorted = dirents
      .map((e) => ({ name: e.name + (e.isDirectory() ? "/" : ""), isDir: e.isDirectory() }))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      .map((e) => e.name);
    const start = Math.max(1, Math.trunc(args.offset ?? 1));
    const limit = Math.min(Math.max(1, Math.trunc(args.limit ?? MAX_LINE_LIMIT)), MAX_LINE_LIMIT);
    const slice = sorted.slice(start - 1, start - 1 + limit);
    const next = start - 1 + slice.length < sorted.length ? start + slice.length : undefined;
    const lines = [
      `Read directory ${args.path}, entries ${slice.length === 0 ? "0" : `${start}-${start + slice.length - 1}`} of ${sorted.length}`,
      ...slice,
    ];
    if (next !== undefined) lines.push(`[Output truncated. Continue reading with offset: ${next}]`);
    return {
      ok: true as const,
      type: "directory" as const,
      path: args.path,
      format: "directory" as const,
      entries: slice,
      content: lines.join("\n"),
      ...(next !== undefined ? { next } : {}),
      truncated: next !== undefined,
    };
  }
  if (!info.isFile()) throw codedError("not_a_file", `Not a file: ${args.path}`);
  const ext = path.extname(abs).toLowerCase();
  if (DOC_EXTENSIONS.has(ext)) {
    const bytes = await readFile(abs);
    const parsed = await parseDocument(bytes, path.basename(abs), { maxChars: args.maxChars });
    return {
      ok: true as const,
      type: "text" as const,
      path: args.path,
      format: parsed.format,
      content: parsed.text,
      truncated: parsed.truncated,
      metadata: parsed.metadata,
    };
  }
  const readBytes = Math.min(info.size, TEXT_READ_BYTE_CAP);
  const buf = Buffer.alloc(readBytes);
  const handle = await open(abs, "r");
  try {
    if (readBytes > 0) await handle.read(buf, 0, readBytes, 0);
  } finally {
    await handle.close();
  }
  const imageMime = detectImageMime(abs, buf);
  if (imageMime) {
    if (info.size > MAX_READ_IMAGE_BYTES) {
      throw codedError("media_too_large", `Image exceeds ${Math.round(MAX_READ_IMAGE_BYTES / (1024 * 1024))} MB limit: ${args.path}`);
    }
    const full = info.size === readBytes ? buf : await readFile(abs);
    return {
      ok: true as const,
      type: "image" as const,
      path: args.path,
      format: "image" as const,
      mime: imageMime,
      sizeBytes: full.byteLength,
      data: full.toString("base64"),
    };
  }
  if (buf.subarray(0, Math.min(buf.byteLength, 256 * 1024)).includes(0)) {
    throw codedError("binary_file", `Cannot read binary file: ${args.path}`);
  }
  const rawLines = buf.toString("utf8").replace(/^\uFEFF/, "").split(/\r?\n/);
  if (readBytes < info.size) rawLines.pop(); // drop partial trailing line
  const lines = rawLines.length > 0 && rawLines[rawLines.length - 1] === "" ? rawLines.slice(0, -1) : rawLines;
  const reqOffset = typeof args.offset === "number" && Number.isFinite(args.offset) ? Math.trunc(args.offset) : 1;
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? MAX_LINE_LIMIT)), MAX_LINE_LIMIT);
  const startIndex = reqOffset < 0 ? Math.max(0, lines.length + reqOffset) : Math.max(0, reqOffset <= 1 ? 0 : Math.min(reqOffset - 1, Math.max(0, lines.length - 100)));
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
    if (lineBytes > MAX_PAGE_BYTES) {
      if (outLines.length > 0) {
        next = i + 1;
        break;
      }
      outLines.push(`${i + 1}: [line ${i + 1} is ${Math.ceil(lineBytes / 1024)} KB; only first ${EXCERPT_CHARS} chars shown]\n${lineText.slice(0, EXCERPT_CHARS)}`);
      endIndex = i;
      if (i + 1 < lines.length) next = i + 2;
      break;
    }
    const cost = lineBytes + (outLines.length > 0 ? 1 : 0);
    if (outLines.length > 0 && bytesUsed + cost > MAX_PAGE_BYTES) {
      next = i + 1;
      break;
    }
    outLines.push(`${i + 1}: ${lineText}`);
    bytesUsed += cost;
    endIndex = i;
  }
  const startLine = lines.length === 0 ? 1 : startIndex + 1;
  const endLine = lines.length === 0 ? 0 : Math.max(startLine, endIndex + 1);
  const totalLines = readBytes < info.size ? undefined : lines.length;
  const header = totalLines !== undefined
    ? `Read file ${args.path}, lines ${startLine}-${endLine} of ${totalLines}`
    : `Read file ${args.path}, lines ${startLine}-${endLine}`;
  const formatted = [header, ...outLines];
  if (next !== undefined) formatted.push(`[Output truncated. Continue reading with offset: ${next}]`);
  return {
    ok: true as const,
    type: "text" as const,
    path: args.path,
    format: "text" as const,
    content: formatted.join("\n"),
    startLine,
    endLine,
    totalLines,
    ...(next !== undefined ? { next } : {}),
    truncated: readBytes < info.size || next !== undefined,
  };
}

export async function writeFileTool(roots: Roots, args: { path: string; content: string }) {
  if (typeof args.content !== "string") throw codedError("invalid_argument", "content must be a string");
  const abs = await resolveSafePath(roots, args.path);
  await writeAtomic(abs, args.content);
  return { path: args.path, bytes: Buffer.byteLength(args.content, "utf8") };
}

export async function editFileTool(
  roots: Roots,
  args: { path: string; oldString: string; newString: string; replaceAll?: boolean },
) {
  if (!args.oldString) throw codedError("invalid_argument", "oldString must not be empty");
  const abs = await resolveSafePath(roots, args.path);
  const original = await readFile(abs, "utf8");
  const parts = original.split(args.oldString);
  const count = parts.length - 1;
  if (count === 0) throw codedError("edit_not_found", `oldString not found in ${args.path}`);
  if (!args.replaceAll && count > 1) {
    throw codedError("edit_not_unique", `oldString matched ${count} times; provide more context or replaceAll`);
  }
  const updated = args.replaceAll ? parts.join(args.newString) : original.replace(args.oldString, () => args.newString);
  await writeAtomic(abs, updated);
  return { path: args.path, replacements: args.replaceAll ? count : 1 };
}

export async function listDirTool(roots: Roots, args: { path?: string }) {
  const abs = await resolveSafePath(roots, args.path ?? ".");
  const info = await stat(abs);
  if (!info.isDirectory()) throw codedError("not_a_directory", `Not a directory: ${args.path ?? "."}`);
  const entries = await readdir(abs, { withFileTypes: true });
  return entries
    .map((e) => ({
      name: e.name,
      type: e.isDirectory() ? "dir" : e.isFile() ? "file" : e.isSymbolicLink() ? "symlink" : "other",
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export async function globTool(roots: Roots, args: { pattern: string; path?: string; limit?: number }) {
  if (!args.pattern || path.isAbsolute(args.pattern) || args.pattern.split(/[\\/]/).includes("..")) {
    throw codedError("invalid_pattern", "Pattern must be relative and stay inside the workspace");
  }
  const base = await resolveSafePath(roots, args.path ?? ".");
  const limit = Math.min(Math.max(1, args.limit ?? 500), 5000);
  const matches: string[] = [];
  for await (const match of fsGlob(args.pattern, { cwd: base })) {
    if (matches.length >= limit) break;
    try {
      await resolveSafePath(roots, path.resolve(base, match));
    } catch {
      continue; // skip symlink escapes
    }
    matches.push(match.split(path.sep).join("/"));
  }
  return matches.sort();
}

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export async function grepTool(
  roots: Roots,
  args: { pattern: string; path?: string; glob?: string; maxResults?: number; caseSensitive?: boolean },
) {
  let regex: RegExp;
  try {
    regex = new RegExp(args.pattern, args.caseSensitive ? "" : "i");
  } catch (err) {
    throw codedError("invalid_pattern", `Invalid regular expression: ${(err as Error).message}`);
  }
  const base = await resolveSafePath(roots, args.path ?? ".");
  const maxResults = Math.min(Math.max(1, args.maxResults ?? 100), 2000);
  const matches: GrepMatch[] = [];

  const visit = async (dir: string): Promise<void> => {
    if (matches.length >= maxResults) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (matches.length >= maxResults) return;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        await visit(full);
        continue;
      }
      if (!entry.isFile()) continue;
      if (args.glob && !path.matchesGlob(full.slice(base.length + 1).split(path.sep).join("/"), args.glob)) continue;
      let real: string;
      try {
        real = await resolveSafePath(roots, full);
      } catch {
        continue;
      }
      const info = await stat(real);
      if (info.size > TEXT_READ_BYTE_CAP) continue;
      const buf = await readFile(real);
      if (buf.includes(0)) continue; // binary
      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let i = 0; i < lines.length && matches.length < maxResults; i++) {
        const line = lines[i]!;
        if (regex.test(line)) {
          matches.push({ path: path.relative(base, full).split(path.sep).join("/"), line: i + 1, text: line });
        }
      }
    }
  };

  const info = await stat(base);
  if (info.isFile()) {
    const buf = await readFile(base);
    const lines = buf.toString("utf8").split(/\r?\n/);
    lines.forEach((text, i) => {
      if (matches.length < maxResults && regex.test(text)) matches.push({ path: path.basename(base), line: i + 1, text });
    });
  } else {
    await visit(base);
  }
  return matches;
}
