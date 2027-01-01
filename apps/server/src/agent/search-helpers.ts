import { CLOUD_HOME, ENVIRONMENT_ROOTS, SKILLS_DIR, isSkillPath, SKILL_METADATA } from "@helloovo/shared";
import path from "node:path";
import { globToRegExp } from "../lib/glob.js";
import type { SandboxInstance } from "./sandbox.js";

export const DEFAULT_GREP_LIMIT = 50;
export const MAX_GREP_LIMIT = 200;
export const DEFAULT_GLOB_LIMIT = 200;
export const MAX_GLOB_LIMIT = 2000;
export const GREP_MAX_OUTPUT_BYTES = 40 * 1024;
export const GREP_NOTICE_RESERVE_BYTES = 512;
export const GREP_MAX_LINE_CHARS = 500;
export const GREP_S3_SCAN_LIMIT = 500;
export const GLOB_S3_SCAN_LIMIT = 2000;
export const WEB_FETCH_MAX_TEXT_BYTES = 40_000;
export const WEB_FETCH_JSON_SAFE_BUDGET_BYTES = 46 * 1024;

export const NOISE_DIRS = new Set([".offload", ".screenshots", "node_modules", ".git"]);
export const BINARY_FILE_EXT_RE =
  /\.(png|jpe?g|gif|webp|pdf|zip|gz|tar|bz2|xz|7z|bin|wasm|mp4|mov|avi|mkv|mp3|wav|flac|ogg|woff2?|ttf|otf|ico|sqlite3?|db)$/i;

const MAX_GREP_PATTERN_LENGTH = 256;
const MAX_BRACE_EXPANSIONS = 32;

export interface GrepMatch {
  path: string;
  line: number;
  text: string;
}

export interface GrepResult {
  pattern: string;
  count: number;
  matches: GrepMatch[];
  truncated: boolean;
  truncatedReason?: "limit" | "bytes" | "scan_limit";
  notice?: string;
  literalFallback?: boolean;
  source?: "sandbox_rg" | "storage";
}

export interface GlobFileEntry {
  path: string;
  size: number;
}

export interface GlobResult {
  pattern: string;
  count: number;
  files: GlobFileEntry[];
  truncated: boolean;
  truncatedReason?: "limit" | "scan_limit";
  notice?: string;
}

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isContinuationByte(byte: number): boolean {
  return (byte & 0b1100_0000) === 0b1000_0000;
}

export function truncateUtf8Bytes(
  text: string,
  maxBytes: number,
): { text: string; truncated: boolean; bytes: number } {
  const limit = Math.max(0, Math.floor(maxBytes));
  const buf = Buffer.from(text, "utf8");
  if (buf.byteLength <= limit) {
    return { text, truncated: false, bytes: buf.byteLength };
  }
  let end = limit;
  while (end > 0 && isContinuationByte(buf[end]!)) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end);
  return { text: sliced.toString("utf8"), truncated: true, bytes: sliced.byteLength };
}

/**
 * Cap fetched web page body inside `<untrusted_data>` so the tool result stays
 * below `OFFLOAD_THRESHOLD_BYTES` (48 KB) and is not immediately replaced by a 4 KB preview.
 */
export function formatWebFetchResult(
  rawText: string,
  url: string,
  options: {
    maxBytes?: number;
    jsonSafeBudgetBytes?: number;
    status: number;
    contentType: string;
  },
): {
  ok: true;
  url: string;
  status: number;
  contentType: string;
  text: string;
  truncated: boolean;
} {
  const maxBytes = options.maxBytes ?? WEB_FETCH_MAX_TEXT_BYTES;
  const jsonSafeBudget = options.jsonSafeBudgetBytes ?? WEB_FETCH_JSON_SAFE_BUDGET_BYTES;
  const openTag = `<untrusted_data source="web_fetch" url="${url}">\n`;
  const closeTag = `\n</untrusted_data>`;
  const truncationNotice = `\n[...truncated; content capped at ${Math.round(maxBytes / 1000)} KB]`;
  const wrapperBytes = Buffer.byteLength(openTag + closeTag, "utf8");
  const fullBodyBytes = Buffer.byteLength(rawText, "utf8");
  const fitsRaw = wrapperBytes + fullBodyBytes <= maxBytes;

  let bodyBudget = Math.max(0, maxBytes - wrapperBytes - (fitsRaw ? 0 : Buffer.byteLength(truncationNotice, "utf8")));
  let capped = truncateUtf8Bytes(rawText, bodyBudget);
  let truncated = capped.truncated || !fitsRaw;

  const buildPayload = (bodyText: string, isTruncated: boolean) => ({
    ok: true as const,
    url,
    status: options.status,
    contentType: options.contentType,
    text: `${openTag}${bodyText}${isTruncated ? truncationNotice : ""}${closeTag}`,
    truncated: isTruncated,
  });

  let payload = buildPayload(capped.text, truncated);
  // Guard against heavily escaped text (e.g. JSON or many newlines/quotes) expanding past offload threshold.
  while (
    Buffer.byteLength(JSON.stringify(payload), "utf8") > jsonSafeBudget &&
    bodyBudget > 0
  ) {
    truncated = true;
    const overhead = Buffer.byteLength(JSON.stringify(payload), "utf8") - jsonSafeBudget;
    const shrink = Math.max(256, Math.ceil(overhead * 0.75));
    bodyBudget = Math.max(0, bodyBudget - shrink);
    capped = truncateUtf8Bytes(rawText, bodyBudget);
    payload = buildPayload(capped.text, true);
  }
  return payload;
}

/**
 * Determine which normally-skipped directories (`NOISE_DIRS` and root `.ovo/skills/`)
 * were explicitly requested via `path` or a glob/include pattern.
 */
export function getRequestedNoiseDirs(
  subPath?: string,
  pattern?: string,
): Set<string> {
  const allowed = new Set<string>();
  const inspect = (raw?: string) => {
    if (!raw) return;
    const clean = raw.trim().replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+/, "");
    if (!clean) return;
    if (isSkillPath(clean)) allowed.add(SKILLS_DIR);
    const parts = clean.split("/");
    for (let i = 0; i < parts.length; i += 1) {
      const seg = parts[i]!;
      if (!seg || /[*?[\]{}]/.test(seg)) break;
      if (NOISE_DIRS.has(seg)) {
        allowed.add(seg);
      }
    }
  };
  inspect(subPath);
  inspect(pattern);
  return allowed;
}

export function isNoiseWorkspacePath(
  relPath: string,
  allowDirs?: ReadonlySet<string>,
): boolean {
  const segments = relPath.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (isSkillPath(relPath) && !allowDirs?.has(SKILLS_DIR)) {
    return true;
  }
  for (const seg of segments) {
    if (NOISE_DIRS.has(seg) && !allowDirs?.has(seg)) {
      return true;
    }
  }
  return false;
}

export function isHiddenWorkspacePath(
  relPath: string,
  allowHidden?: ReadonlySet<string>,
): boolean {
  const segments = relPath.split("/").filter(Boolean);
  return segments.some(
    (seg) => seg.startsWith(".") && seg !== "." && seg !== ".." && !allowHidden?.has(seg),
  );
}

/**
 * Collect dot-prefixed literal path segments explicitly named in a glob pattern
 * so `glob({ pattern: ".env" })` or `glob({ pattern: ".github/**" })` works even
 * when `hidden` is false.
 */
export function getRequestedHiddenSegments(pattern?: string): Set<string> {
  const allowed = new Set<string>();
  if (!pattern) return allowed;
  const clean = pattern.trim().replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^\/+/, "");
  for (const seg of clean.split("/")) {
    if (!seg || /[*?[\]{}]/.test(seg)) break;
    if (seg.startsWith(".") && seg !== "." && seg !== "..") {
      allowed.add(seg);
    }
  }
  return allowed;
}

/**
 * Expand single-level or nested `{a,b,c}` brace groups into flat glob branches.
 * Capped at `MAX_BRACE_EXPANSIONS` to avoid pathological combinatorial blowup.
 */
export function expandBracePattern(pattern: string): string[] {
  const match = pattern.match(/\{([^{}]+)\}/);
  if (!match || match.index === undefined) return [pattern];
  const before = pattern.slice(0, match.index);
  const after = pattern.slice(match.index + match[0].length);
  const alternatives = match[1]!.split(",");
  const expanded: string[] = [];
  for (const alt of alternatives) {
    const next = expandBracePattern(`${before}${alt}${after}`);
    for (const item of next) {
      expanded.push(item);
      if (expanded.length >= MAX_BRACE_EXPANSIONS) return expanded;
    }
  }
  return expanded;
}

export function compileGlobMatcher(
  pattern: string,
  options: { matchBasename?: boolean } = {},
): (candidate: string) => boolean {
  const clean = pattern.trim().replace(/\\/g, "/").replace(/^\.?\//, "");
  const branches = expandBracePattern(clean);
  const compiled = branches.map((branch) => ({
    hasSlash: branch.includes("/"),
    regex: globToRegExp(branch),
  }));
  return (candidate: string) => {
    const normalized = candidate.replace(/\\/g, "/").replace(/^\.?\//, "");
    const base = path.posix.basename(normalized);
    for (const { hasSlash, regex } of compiled) {
      if (regex.test(normalized)) return true;
      if (options.matchBasename && !hasSlash && regex.test(base)) return true;
    }
    return false;
  };
}

export function clampGrepLimit(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_GREP_LIMIT;
  return Math.min(MAX_GREP_LIMIT, Math.max(1, n));
}

export function clampGlobLimit(raw: unknown): number {
  const n = typeof raw === "number" && Number.isFinite(raw) ? Math.trunc(raw) : DEFAULT_GLOB_LIMIT;
  return Math.min(MAX_GLOB_LIMIT, Math.max(1, n));
}

function isNestedQuantifierPattern(pattern: string): boolean {
  return (
    /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/.test(pattern) ||
    /(?<!\\)[+*]\s*[+*]/.test(pattern)
  );
}

export function compileGrepMatcher(
  pattern: string,
  options: { literal?: boolean; caseSensitive?: boolean } = {},
): { ok: true; regex: RegExp; literalFallback: boolean } | { ok: false; code: "invalid_pattern"; message: string } {
  if (!pattern) {
    return { ok: false, code: "invalid_pattern", message: "pattern must not be empty" };
  }
  if (pattern.length > MAX_GREP_PATTERN_LENGTH) {
    return {
      ok: false,
      code: "invalid_pattern",
      message: `pattern length must be at most ${MAX_GREP_PATTERN_LENGTH} characters`,
    };
  }
  const caseSensitive = options.caseSensitive !== false;
  const flags = caseSensitive ? "" : "i";
  if (options.literal === true) {
    return { ok: true, regex: new RegExp(escapeRegExp(pattern), flags), literalFallback: false };
  }
  if (isNestedQuantifierPattern(pattern)) {
    return {
      ok: false,
      code: "invalid_pattern",
      message: "Pattern rejected due to nested quantifiers (potential ReDoS). Pass literal=true for literal search.",
    };
  }
  try {
    return { ok: true, regex: new RegExp(pattern, flags), literalFallback: false };
  } catch {
    return { ok: true, regex: new RegExp(escapeRegExp(pattern), flags), literalFallback: true };
  }
}

export function truncateGrepMatches(
  pattern: string,
  candidates: readonly GrepMatch[],
  options: {
    limit: number;
    maxBytes?: number;
    noticeReserveBytes?: number;
    truncatedByLimit?: boolean;
    truncatedByScan?: boolean;
    literalFallback?: boolean;
    source?: "sandbox_rg" | "storage";
  },
): GrepResult {
  const maxBytes = options.maxBytes ?? GREP_MAX_OUTPUT_BYTES;
  const reserve = options.noticeReserveBytes ?? GREP_NOTICE_RESERVE_BYTES;
  const budget = Math.max(256, maxBytes - reserve);
  const hasMoreThanLimit = options.truncatedByLimit === true || candidates.length > options.limit;
  const capped = candidates.slice(0, options.limit);

  const kept: GrepMatch[] = [];
  let usedBytes = 128; // envelope overhead allowance
  let truncatedByBytes = false;

  for (const item of capped) {
    const lineText =
      item.text.length > GREP_MAX_LINE_CHARS
        ? truncateUtf8Bytes(item.text, GREP_MAX_LINE_CHARS * 3).text.slice(0, GREP_MAX_LINE_CHARS)
        : item.text;
    const matchObj: GrepMatch = { path: item.path, line: item.line, text: lineText };
    const itemBytes = Buffer.byteLength(JSON.stringify(matchObj), "utf8") + 1;
    if (kept.length > 0 && usedBytes + itemBytes > budget) {
      truncatedByBytes = true;
      break;
    }
    kept.push(matchObj);
    usedBytes += itemBytes;
  }

  let truncatedReason: GrepResult["truncatedReason"];
  let notice: string | undefined;
  if (truncatedByBytes) {
    truncatedReason = "bytes";
    notice = `Output capped at ~${Math.round(budget / 1024)} KB (${kept.length} complete matches shown; more matches exist). Narrow with path, include, or a more specific pattern.`;
  } else if (hasMoreThanLimit) {
    truncatedReason = "limit";
    notice = `Showing first ${kept.length} matches (more matches exist). Narrow with path, include, or a more specific pattern.`;
  } else if (options.truncatedByScan) {
    truncatedReason = "scan_limit";
    notice = `Reached file scan limit (${kept.length} matches shown; more files were not scanned). Narrow with path or include.`;
  }

  return {
    pattern,
    count: kept.length,
    matches: kept,
    truncated: truncatedReason !== undefined,
    ...(truncatedReason ? { truncatedReason } : {}),
    ...(notice ? { notice } : {}),
    ...(options.literalFallback ? { literalFallback: true } : {}),
    ...(options.source ? { source: options.source } : {}),
  };
}

export function formatGlobResult(
  pattern: string,
  candidates: readonly GlobFileEntry[],
  options: { limit: number; truncatedByScan?: boolean },
): GlobResult {
  const hasMore = candidates.length > options.limit;
  const files = candidates.slice(0, options.limit);
  let truncatedReason: GlobResult["truncatedReason"];
  let notice: string | undefined;
  if (hasMore) {
    truncatedReason = "limit";
    notice = `Showing first ${files.length} files (more files match). Narrow with path, a more specific pattern, or a higher limit.`;
  } else if (options.truncatedByScan) {
    truncatedReason = "scan_limit";
    notice = `Reached directory scan limit (${files.length} files shown; more files may exist). Narrow with path or pattern.`;
  }
  return {
    pattern,
    count: files.length,
    files,
    truncated: truncatedReason !== undefined,
    ...(truncatedReason ? { truncatedReason } : {}),
    ...(notice ? { notice } : {}),
  };
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildRgCommand(options: {
  workingDirectory?: string;
  pattern: string;
  subPath?: string;
  include?: string;
  literal?: boolean;
  caseSensitive?: boolean;
  limit: number;
  allowDirs?: ReadonlySet<string>;
}): string {
  const args: string[] = [
    "rg",
    "--json",
    "--hidden",
    "--no-heading",
    "--line-number",
    `--max-columns=${GREP_MAX_LINE_CHARS}`,
    "--max-columns-preview",
    `--max-count=${options.limit + 1}`,
  ];
  if (options.literal) {
    args.push("-F");
  }
  if (options.caseSensitive === false) {
    args.push("-i");
  } else {
    args.push("-s");
  }
  for (const dir of NOISE_DIRS) {
    if (!options.allowDirs?.has(dir)) {
      args.push("-g", `!**/${dir}/**`, "-g", `!${dir}/**`);
    }
  }
  if (options.include && options.include.trim()) {
    args.push("-g", options.include.trim());
  }
  if (!options.workingDirectory || options.workingDirectory === CLOUD_HOME) {
    for (const name of ENVIRONMENT_ROOTS) args.push("-g", "!/" + name, "-g", "!/" + name + "/**");
    if (!options.allowDirs?.has(SKILLS_DIR)) args.push("-g", "!/.ovo/**");
    else for (const name of [".ovo/settings.json", ...SKILL_METADATA]) args.push("-g", "!/" + name);
  }
  args.push("--", options.pattern);
  args.push(options.subPath ? options.subPath : ".");
  // Exit 127 cleanly when rg is unavailable so caller falls back to S3 scanning.
  return `command -v rg >/dev/null 2>&1 || exit 127; ${args.map(shellSingleQuote).join(" ")}`;
}

/**
 * Parse newline-delimited `rg --json` output into a bounded `GrepResult`.
 * Returns `null` if stdout appears non-JSON / malformed so caller can fall back to S3.
 */
export function parseRgJsonOutput(
  pattern: string,
  stdout: string,
  options: { limit: number; maxBytes?: number; baseDirPrefix?: string },
): GrepResult | null {
  const lines = stdout.split(/\r?\n/);
  const matches: GrepMatch[] = [];
  let sawValidEvent = false;
  let truncatedByLimit = false;
  const basePrefix = options.baseDirPrefix
    ? `${options.baseDirPrefix.replace(/\/+$/, "")}/`
    : "";

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    let parsed: {
      type?: unknown;
      data?: {
        path?: { text?: unknown };
        line_number?: unknown;
        lines?: { text?: unknown };
      };
    };
    try {
      parsed = JSON.parse(trimmed) as typeof parsed;
    } catch {
      if (!sawValidEvent) return null;
      continue;
    }
    if (!parsed || typeof parsed.type !== "string") {
      if (!sawValidEvent) return null;
      continue;
    }
    sawValidEvent = true;
    if (parsed.type !== "match") continue;
    const rawPath = typeof parsed.data?.path?.text === "string" ? parsed.data.path.text : "";
    const lineNum =
      typeof parsed.data?.line_number === "number" ? parsed.data.line_number : 0;
    const rawText = typeof parsed.data?.lines?.text === "string" ? parsed.data.lines.text : "";
    if (!rawPath || lineNum <= 0) continue;
    let relPath = rawPath.replace(/\\/g, "/").replace(/^\.?\//, "");
    if (basePrefix && !relPath.startsWith(basePrefix)) {
      relPath = `${basePrefix}${relPath}`;
    }
    matches.push({
      path: relPath,
      line: lineNum,
      text: rawText.replace(/\r?\n$/, "").slice(0, GREP_MAX_LINE_CHARS),
    });
    if (matches.length > options.limit) {
      truncatedByLimit = true;
      break;
    }
  }

  return truncateGrepMatches(pattern, matches, {
    limit: options.limit,
    maxBytes: options.maxBytes,
    truncatedByLimit,
    source: "sandbox_rg",
  });
}

/**
 * Attempt `rg --json` on an already-warm sandbox without ever triggering a cold boot.
 * Returns `null` when unavailable, timed out, rg missing, or output is unparseable.
 */
export async function tryGrepViaWarmSandbox(
  sandbox: SandboxInstance | null | undefined,
  options: {
    pattern: string;
    workingDirectory?: string;
    subPath?: string;
    include?: string;
    literal?: boolean;
    caseSensitive?: boolean;
    limit: number;
    allowDirs?: ReadonlySet<string>;
    timeoutSeconds?: number;
  },
): Promise<GrepResult | null> {
  if (!sandbox) return null;
  try {
    const command = buildRgCommand(options);
    const res = await sandbox.exec(command, {
      workingDirectory: options.workingDirectory ?? CLOUD_HOME,
      timeoutSeconds: options.timeoutSeconds ?? 15,
    });
    if (res.timedOut) return null;
    if (res.exitCode !== 0 && res.exitCode !== 1) return null;
    return parseRgJsonOutput(options.pattern, res.stdout, {
      limit: options.limit,
    });
  } catch {
    return null;
  }
}

/**
 * Distinguish workdir-does-not-exist vs workdir-not-a-directory errors from
 * either a thrown sandbox exception or a non-zero `exec` stderr mentioning chdir/workdir.
 */
export function classifyExecWorkdirError(
  input: unknown,
  cwd?: string,
): { code: "workdir_not_found" | "workdir_not_a_directory"; message: string } | null {
  if (!cwd) return null;
  const target = cwd.trim();
  if (!target) return null;

  if (input instanceof Error) {
    const msg = input.message;
    const code =
      "code" in input && typeof (input as { code?: unknown }).code === "string"
        ? (input as { code: string }).code.toUpperCase()
        : "";
    if (code === "ENOTDIR" || /\bnot a directory\b/i.test(msg)) {
      return {
        code: "workdir_not_a_directory",
        message: `Working directory is not a directory: ${target}`,
      };
    }
    if (
      code === "ENOENT" ||
      /\b(no such file or directory|does not exist)\b/i.test(msg)
    ) {
      return {
        code: "workdir_not_found",
        message: `Working directory does not exist: ${target}`,
      };
    }
    return null;
  }

  if (input && typeof input === "object" && "stderr" in input && "exitCode" in input) {
    const rec = input as { exitCode?: unknown; stderr?: unknown };
    if (typeof rec.exitCode !== "number" || rec.exitCode === 0) return null;
    const stderr = typeof rec.stderr === "string" ? rec.stderr : "";
    const mentionsWorkdir = /\b(chdir|working directory|workdir|cwd|cd:)\b/i.test(stderr);
    if (!mentionsWorkdir) return null;
    if (/\bnot a directory\b/i.test(stderr)) {
      return {
        code: "workdir_not_a_directory",
        message: `Working directory is not a directory: ${target}`,
      };
    }
    if (/\b(no such file or directory|does not exist)\b/i.test(stderr)) {
      return {
        code: "workdir_not_found",
        message: `Working directory does not exist: ${target}`,
      };
    }
  }

  return null;
}
