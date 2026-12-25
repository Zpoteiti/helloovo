import { mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { glob as fsGlob } from "node:fs/promises";
import path from "node:path";
import { parseDocument } from "@helloovo/doc-parser";
import { codedError, resolveSafePath } from "./security.js";

export type Roots = string | string[];

const DOC_EXTENSIONS = new Set([".xlsx", ".xlsm", ".pdf", ".docx"]);
const TEXT_READ_BYTE_CAP = 2 * 1024 * 1024;
const MAX_LINE_LIMIT = 2000;
const SKIP_DIRS = new Set([".git", "node_modules"]);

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
  const abs = await resolveSafePath(roots, args.path);
  const info = await stat(abs);
  if (!info.isFile()) throw codedError("not_a_file", `Not a file: ${args.path}`);
  const ext = path.extname(abs).toLowerCase();
  if (DOC_EXTENSIONS.has(ext)) {
    const bytes = await readFile(abs);
    const parsed = await parseDocument(bytes, path.basename(abs), { maxChars: args.maxChars });
    return {
      path: args.path,
      format: parsed.format,
      content: parsed.text,
      truncated: parsed.truncated,
      metadata: parsed.metadata,
    };
  }
  const offset = Math.max(1, Math.floor(args.offset ?? 1));
  const limit = Math.min(Math.max(1, Math.floor(args.limit ?? 200)), MAX_LINE_LIMIT);
  const readBytes = Math.min(info.size, TEXT_READ_BYTE_CAP);
  const buf = Buffer.alloc(readBytes);
  const handle = await open(abs, "r");
  try {
    if (readBytes > 0) await handle.read(buf, 0, readBytes, 0);
  } finally {
    await handle.close();
  }
  const lines = buf.toString("utf8").split(/\r?\n/);
  if (readBytes < info.size) lines.pop(); // drop partial trailing line
  const start = offset - 1;
  const selected = lines.slice(start, start + limit);
  const endLine = start + selected.length;
  return {
    path: args.path,
    format: "text" as const,
    content: selected.join("\n"),
    startLine: offset,
    endLine,
    totalLines: readBytes < info.size ? undefined : lines.length,
    truncated: readBytes < info.size || endLine < lines.length,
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
