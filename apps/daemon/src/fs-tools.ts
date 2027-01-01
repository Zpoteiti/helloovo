import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import { glob as fsGlob } from "node:fs/promises";
import path from "node:path";
import {
  DOC_EXTENSIONS,
  MAX_READ_IMAGE_BYTES,
  MAX_READ_BYTES,
  MAX_READ_LINES,
  textPageRange,
  MAX_READ_PDF_BYTES,
  detectImageMime,
  findSimilarNames,
  formatDirectoryPage,
  formatTextPage,
  isBinaryBuffer,
  isPdfEncrypted,
} from "@helloovo/shared";
import { codedError, resolveSafePath } from "./security.js";

export type Roots = string | string[];
export type PathOpts = { restrict?: boolean };

const TEXT_READ_BYTE_CAP = 2 * 1024 * 1024;
const SKIP_DIRS = new Set([".git", "node_modules"]);

async function suggestSimilarPaths(roots: Roots, requested: string, opts?: PathOpts): Promise<string[]> {
  try {
    const dir = path.dirname(requested);
    const dirAbs = await resolveSafePath(roots, dir === "." ? "." : dir, opts);
    const entries = await readdir(dirAbs);
    return findSimilarNames(entries, path.basename(requested)).map((entry) =>
      dir === "." ? entry : path.posix.join(dir.replace(/\\/g, "/"), entry),
    );
  } catch {
    return [];
  }
}

async function writeAtomic(abs: string, data: string | Uint8Array, prior?: Stats): Promise<void> {
  await mkdir(path.dirname(abs), { recursive: true });
  const old = prior ?? await stat(abs).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  const tmp = path.join(path.dirname(abs), ".ovo-" + randomUUID() + ".tmp");
  const file = await open(tmp, "wx", 0o600);
  try {
    try {
      await file.writeFile(data);
      if (old) {
        if (process.platform !== "win32") {
          const current = await file.stat();
          if (current.uid !== old.uid || current.gid !== old.gid) await file.chown(old.uid, old.gid);
        }
        await file.chmod(old.mode & 0o777);
      }
      await file.sync();
    } finally {
      await file.close();
    }
    if (old) {
      const latest = await stat(abs);
      if (old.ino !== latest.ino || old.ctimeMs !== latest.ctimeMs || old.size !== latest.size) {
        throw codedError("conflict", "The file changed during the edit. Read it again.");
      }
    }
    await rename(tmp, abs);
  } finally {
    await unlink(tmp).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== "ENOENT") console.warn("Temporary file cleanup failed", err.code);
    });
  }
}

export interface ReadFileArgs {
  path: string;
  offset?: number;
  limit?: number;
  maxChars?: number;
}

// Scan newline bytes without decoding or retaining the rest of a large log.
// A bounded second window also handles a single exceptionally long line.
async function largeTextPage(abs: string, args: ReadFileArgs) {
  const file = await open(abs, "r");
  try {
    const { size } = await file.stat();
    const buffer = Buffer.allocUnsafe(256 * 1024);
    const scan = async (wanted?: number) => {
      let pos = 0, lines = 0, start = 0;
      while (pos < size) {
        const { bytesRead } = await file.read(buffer, 0, Math.min(size - pos, buffer.length), pos);
        if (!bytesRead) throw codedError("conflict", "The file changed during the read.");
        const chunk = buffer.subarray(0, bytesRead);
        for (let lf = chunk.indexOf(10); lf !== -1; lf = chunk.indexOf(10, lf + 1)) {
          if (lines === wanted) return { start, end: pos + lf, lines };
          start = pos + lf + 1;
          lines++;
        }
        pos += bytesRead;
      }
      return { start, end: size, lines: lines + Number(start < size) };
    };
    const { lines } = await scan();
    const { startIndex } = textPageRange(lines, args);
    const { start, end } = await scan(startIndex);
    const length = Math.min(size - start, MAX_READ_BYTES * 2 + MAX_READ_LINES * 2 + 8);
    const { bytesRead } = await file.read(buffer, 0, length, start);
    if (bytesRead !== length) throw codedError("conflict", "The file changed during the read.");
    const partial = start + length < size && end - start < length;
    return formatTextPage(args.path, buffer.subarray(0, length).toString("utf8"), {
      offset: args.offset, limit: args.limit, totalLinesHint: lines, lineBase: startIndex,
      dropLastLine: partial, firstLineBytes: end - start > length ? end - start : undefined,
    });
  } finally {
    await file.close();
  }
}

export async function readFileTool(roots: Roots, args: ReadFileArgs, opts?: PathOpts) {
  let abs: string;
  try {
    abs = await resolveSafePath(roots, args.path, opts);
  } catch (err) {
    if ((err as { code?: string })?.code === "not_found") {
      const suggestions = await suggestSimilarPaths(roots, args.path, opts);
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
    const suggestions = await suggestSimilarPaths(roots, args.path, opts);
    const hint = suggestions.length > 0 ? `\n\nDid you mean one of these?\n${suggestions.join("\n")}` : "";
    throw codedError("not_found", `File not found: ${args.path}${hint}`);
  }
  if (info.isDirectory()) {
    const dirents = await readdir(abs, { withFileTypes: true });
    const sorted = dirents
      .map((e) => ({ name: e.name + (e.isDirectory() ? "/" : ""), isDir: e.isDirectory() }))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name))
      .map((e) => e.name);
    return {
      ...formatDirectoryPage(args.path, sorted, { offset: args.offset, limit: args.limit }),
      format: "directory" as const,
    };
  }
  if (!info.isFile()) throw codedError("not_a_file", `Not a file: ${args.path}`);
  const ext = path.extname(abs).toLowerCase();
  if (ext === ".pdf") {
    if (info.size > MAX_READ_PDF_BYTES) {
      throw codedError(
        "media_too_large",
        `PDF exceeds ${Math.round(MAX_READ_PDF_BYTES / (1024 * 1024))} MB limit: ${args.path}. Use exec with Python (pypdf / pymupdf) to inspect or split specific pages.`,
      );
    }
    const full = await readFile(abs);
    if (isPdfEncrypted(full)) {
      throw codedError(
        "pdf_encrypted",
        `PDF is password-protected or encrypted: ${args.path}. Please provide an unencrypted copy.`,
      );
    }
    return {
      ok: true as const,
      type: "pdf" as const,
      path: args.path,
      format: "pdf" as const,
      mime: "application/pdf" as const,
      sizeBytes: full.byteLength,
      data: full.toString("base64"),
    };
  }
  if (DOC_EXTENSIONS.has(ext)) {
    throw codedError(
      "binary_file",
      `Cannot read binary document directly: ${args.path}. Use exec with Python (openpyxl / pandas / python-docx) or transfer it to the cloud sandbox first.`,
    );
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
  if (isBinaryBuffer(buf)) {
    throw codedError("binary_file", `Cannot read binary file: ${args.path}`);
  }
  const page = formatTextPage(args.path, buf.toString("utf8"), {
    offset: args.offset, limit: args.limit, totalLinesHint: readBytes < info.size ? null : undefined,
    dropLastLine: readBytes < info.size,
  });
  if (readBytes < info.size && ((args.offset ?? 1) < 0 || page.startLine < (args.offset ?? 1) || !page.truncated)) {
    return { ...await largeTextPage(abs, args), format: "text" as const };
  }
  return { ...page, format: "text" as const };
}

export async function writeFileTool(roots: Roots, args: { path: string; content: string }, opts?: PathOpts) {
  if (typeof args.content !== "string") throw codedError("invalid_argument", "content must be a string");
  const abs = await resolveSafePath(roots, args.path, opts);
  await writeAtomic(abs, args.content);
  return { path: args.path, bytes: Buffer.byteLength(args.content, "utf8") };
}

export async function editFileTool(
  roots: Roots,
  args: { path: string; oldString: string; newString: string; replaceAll?: boolean },
  opts?: PathOpts,
) {
  if (!args.oldString) throw codedError("invalid_argument", "oldString must not be empty");
  const abs = await resolveSafePath(roots, args.path, opts);
  const info = await stat(abs);
  if (!info.isFile()) throw codedError("not_a_file", `Not a file: ${args.path}`);
  if (info.size > MAX_EDIT_FILE_BYTES) {
    throw codedError(
      "file_too_large",
      `File exceeds ${Math.round(MAX_EDIT_FILE_BYTES / (1024 * 1024))} MB edit limit: ${args.path}`,
    );
  }
  const bytes = await readFile(abs);
  if (!isUtf8(bytes)) throw codedError("invalid_utf8", "File is not valid UTF-8. It was not changed.");
  if (isBinaryBuffer(bytes)) throw codedError("binary_file", "Cannot edit a binary file as text.");
  const original = bytes.toString("utf8");
  const parts = original.split(args.oldString);
  const count = parts.length - 1;
  if (count === 0) throw codedError("edit_not_found", `oldString not found in ${args.path}`);
  if (!args.replaceAll && count > 1) {
    throw codedError("edit_not_unique", `oldString matched ${count} times; provide more context or replaceAll`);
  }
  const updated = args.replaceAll ? parts.join(args.newString) : original.replace(args.oldString, () => args.newString);
  await writeAtomic(abs, updated, info);
  return { path: args.path, replacements: args.replaceAll ? count : 1 };
}

export async function listDirTool(roots: Roots, args: { path?: string }, opts?: PathOpts) {
  const abs = await resolveSafePath(roots, args.path ?? ".", opts);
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

export async function globTool(roots: Roots, args: { pattern: string; path?: string; limit?: number }, opts?: PathOpts) {
  if (!args.pattern || path.isAbsolute(args.pattern) || args.pattern.split(/[\\/]/).includes("..")) {
    throw codedError("invalid_pattern", "Pattern must be relative and stay inside the workspace");
  }
  const base = await resolveSafePath(roots, args.path ?? ".", opts);
  const limit = Math.min(Math.max(1, args.limit ?? 500), 5000);
  const matches: string[] = [];
  for await (const match of fsGlob(args.pattern, { cwd: base })) {
    if (matches.length >= limit) break;
    try {
      await resolveSafePath(roots, path.resolve(base, match), opts);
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

const MAX_EDIT_FILE_BYTES = 5 * 1024 * 1024;
const MAX_GREP_PATTERN_LENGTH = 256;

function compileSafeGrepRegex(pattern: string, caseSensitive?: boolean): RegExp {
  if (!pattern || pattern.length > MAX_GREP_PATTERN_LENGTH) {
    throw codedError(
      "invalid_pattern",
      `Pattern length must be between 1 and ${MAX_GREP_PATTERN_LENGTH} characters`,
    );
  }
  // Reject classic nested-quantifier ReDoS patterns before compiling.
  if (/\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern) || /(?<!\\)[+*]\s*[+*]/.test(pattern)) {
    throw codedError(
      "invalid_pattern",
      "Pattern rejected due to nested quantifiers (potential ReDoS)",
    );
  }
  try {
    return new RegExp(pattern, caseSensitive ? "" : "i");
  } catch (err) {
    throw codedError("invalid_pattern", `Invalid regular expression: ${(err as Error).message}`);
  }
}

export async function grepTool(
  roots: Roots,
  args: { pattern: string; path?: string; glob?: string; maxResults?: number; caseSensitive?: boolean },
  opts?: PathOpts,
) {
  const regex = compileSafeGrepRegex(args.pattern, args.caseSensitive);
  const base = await resolveSafePath(roots, args.path ?? ".", opts);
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
      const relToBase = path.relative(base, full).split(path.sep).join("/");
      if (args.glob && !path.matchesGlob(relToBase, args.glob)) continue;
      let real: string;
      try {
        real = await resolveSafePath(roots, full, opts);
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
    if (info.size > TEXT_READ_BYTE_CAP) {
      throw codedError("file_too_large", `File exceeds grep byte cap: ${args.path ?? base}`);
    }
    const buf = await readFile(base);
    if (buf.includes(0)) return matches;
    const lines = buf.toString("utf8").split(/\r?\n/);
    lines.forEach((text, i) => {
      if (matches.length < maxResults && regex.test(text)) matches.push({ path: path.basename(base), line: i + 1, text });
    });
  } else {
    await visit(base);
  }
  return matches;
}
