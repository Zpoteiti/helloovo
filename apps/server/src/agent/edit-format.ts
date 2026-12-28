/**
 * Smart text editing helpers and per-file mutation lock.
 *
 * The 3-tier matching (exact -> Unicode typographic normalization -> trailing
 * whitespace), LCS mixed line-ending preservation, and line-voting `missHint`
 * are adapted from anomalyco/opencode (packages/core/src/tool/plugin/edit.ts),
 * Copyright (c) OpenCode contributors, MIT License.
 */

const CRLF = "\r\n";
const HINT_LINES = 12;
const HINT_LINE_LENGTH = 200;

interface Match {
  readonly start: number;
  readonly end: number;
}

export type SmartEditResult =
  | { readonly ok: true; readonly updated: string; readonly replacements: number }
  | {
      readonly ok: false;
      readonly code: "validation_error" | "text_not_found" | "multiple_matches" | "no_change";
      readonly message: string;
    };

// Strict 1-to-1 UTF-16 code unit replacements so match offsets stay aligned with the LF view.
const normalizeForMatch = (value: string): string =>
  value
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, "-")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ");

const findOccurrences = (content: string, search: string): Match[] => {
  const result: Match[] = [];
  let offset = 0;
  while ((offset = content.indexOf(search, offset)) !== -1) {
    result.push({ start: offset, end: offset + search.length });
    offset += search.length;
  }
  return result;
};

const findLineOccurrences = (content: string, search: string): Match[] => {
  const trailingNewline = search.endsWith("\n");
  const expected = search.split("\n");
  if (trailingNewline) expected.pop();
  const lines = [...content.matchAll(/[^\n]*(?:\n|$)/g)].flatMap((match) => {
    if (match[0] === "") return [];
    const newline = match[0].endsWith("\n");
    const text = newline ? match[0].slice(0, -1) : match[0];
    return [
      {
        start: match.index!,
        end: match.index! + match[0].length,
        text,
        contentEnd: match.index! + text.length - (text.endsWith("\r") ? 1 : 0),
        newline,
      },
    ];
  });
  const candidates = lines.flatMap((line, index) => {
    const actual = lines.slice(index, index + expected.length);
    if (actual.length !== expected.length) return [];
    if (
      !actual.every(
        (item, lineIndex) =>
          normalizeForMatch(item.text.trimEnd()) === normalizeForMatch(expected[lineIndex]!.trimEnd()),
      )
    ) {
      return [];
    }
    const last = actual.at(-1)!;
    if (trailingNewline && !last.newline) return [];
    return [{ start: line.start, end: trailingNewline ? last.end : last.contentEnd }];
  });
  return candidates.reduce<Match[]>((result, candidate) => {
    if (result.some((match) => match.end > candidate.start && match.start < candidate.end)) {
      return result;
    }
    result.push(candidate);
    return result;
  }, []);
};

const hasBareLf = (text: string): boolean => {
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
    if (index === 0 || text.charCodeAt(index - 1) !== 13) return true;
  }
  return false;
};

const lineEnding = (text: string, fallback: string): string => {
  if (!text.includes(CRLF)) return text.includes("\n") ? "\n" : fallback;
  const crlfCount = text.split(CRLF).length - 1;
  const lfCount = text.split("\n").length - 1 - crlfCount;
  if (crlfCount === lfCount) return fallback;
  return crlfCount > lfCount ? CRLF : "\n";
};

const alignLines = (before: string[], after: string[]): (number | undefined)[] => {
  const width = after.length + 1;
  const table = new Uint32Array((before.length + 1) * width);
  for (let i = before.length - 1; i >= 0; i -= 1) {
    for (let j = after.length - 1; j >= 0; j -= 1) {
      table[i * width + j] =
        before[i] === after[j]
          ? table[(i + 1) * width + j + 1]! + 1
          : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    }
  }
  const result: (number | undefined)[] = [];
  const gap = { before: [] as number[], after: [] as number[] };
  const flush = () => {
    gap.after.forEach((j, k) => {
      result[j] = gap.before[k];
    });
    gap.before = [];
    gap.after = [];
  };
  let i = 0;
  let j = 0;
  while (i < before.length && j < after.length) {
    if (before[i] === after[j]) {
      flush();
      result[j++] = i++;
      continue;
    }
    if (table[(i + 1) * width + j]! >= table[i * width + j + 1]!) gap.before.push(i++);
    else gap.after.push(j++);
  }
  while (i < before.length) gap.before.push(i++);
  while (j < after.length) gap.after.push(j++);
  flush();
  return result;
};

const withRegionEndings = (region: string, replacement: string, fallback: string): string => {
  if (!replacement.includes("\n")) return replacement;
  if (!region.includes("\n")) {
    return fallback === "\n" ? replacement : replacement.replaceAll("\n", fallback);
  }
  if (fallback === "\n" && !region.includes(CRLF)) return replacement;
  if (fallback === CRLF && !hasBareLf(region)) return replacement.replaceAll("\n", CRLF);
  const before = region.split(/\r?\n/);
  const endings = [...region.matchAll(/\r?\n/g)].map((match) => match[0]);
  const after = replacement.split("\n");
  const key = (line: string) => normalizeForMatch(line.trimEnd());
  const source = alignLines(before.map(key), after.map(key));
  return after
    .map((line, index) => {
      if (index === after.length - 1) return line;
      const sourceIndex = source[index];
      return line + (sourceIndex === undefined ? fallback : (endings[sourceIndex] ?? fallback));
    })
    .join("");
};

const countBefore = (positions: number[], offset: number): number => {
  let low = 0;
  let high = positions.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (positions[middle]! < offset) low = middle + 1;
    else high = middle;
  }
  return low;
};

const matchView = (source: string, oldText: string, newText: string) => {
  const hasCr = source.includes("\r");
  const view = hasCr ? source.replaceAll(CRLF, "\n") : source;
  const search = oldText.replaceAll(CRLF, "\n");
  const replacement = newText.replaceAll(CRLF, "\n");
  const exact = findOccurrences(view, search);
  const unicode = exact.length > 0 ? [] : findOccurrences(normalizeForMatch(view), normalizeForMatch(search));
  const trailing = exact.length > 0 || unicode.length > 0 ? [] : findLineOccurrences(view, search);
  const found = exact.length > 0 ? exact : unicode.length > 0 ? unicode : trailing;
  if (!hasCr) {
    return {
      matches: found,
      replace: () => replacement,
    };
  }
  const removed = [...source.matchAll(/\r\n/g)].map((match, index) => match.index! - index);
  const fileEnding = lineEnding(source, "\n");
  return {
    matches: found.map((match) => ({
      start: match.start + countBefore(removed, match.start),
      end: match.end + countBefore(removed, match.end),
    })),
    replace: (match: Match) => {
      const region = source.slice(match.start, match.end);
      return withRegionEndings(region, replacement, lineEnding(region, fileEnding));
    },
  };
};

const buildMissHint = (source: string, oldText: string, newText: string): string | undefined => {
  const view = source.replaceAll(CRLF, "\n");
  const replacement = newText.replaceAll(CRLF, "\n");
  if (
    replacement.trim().length >= 20 &&
    normalizeForMatch(view).includes(normalizeForMatch(replacement))
  ) {
    return "new_text is already in the file, so this edit may already be applied.";
  }
  const key = (line: string) => normalizeForMatch(line).replace(/\s+/g, " ").trim();
  const distinct = (line: string) => /[\p{L}\p{N}]/u.test(line);
  const lines = view.split("\n");
  const search = oldText.replaceAll(CRLF, "\n").split("\n");
  const positions = new Map<string, number[]>();
  lines.forEach((line, index) => {
    const value = key(line);
    if (!distinct(value)) return;
    const found = positions.get(value);
    if (found) found.push(index);
    else positions.set(value, [index]);
  });
  const votes = new Map<number, number>();
  const wanted = search.filter((line, offset) => {
    const value = key(line);
    if (!distinct(value)) return false;
    for (const index of positions.get(value) ?? []) {
      votes.set(index - offset, (votes.get(index - offset) ?? 0) + 1);
    }
    return true;
  }).length;
  const [start, count] = [...votes].reduce(
    (best, vote) => (vote[1] > best[1] ? vote : best),
    [0, 0],
  );
  if (count === 0 || count * 2 < wanted) return undefined;
  const matched = search.flatMap((line, offset) => {
    const value = key(line);
    const index = start + offset;
    return value !== "" && index >= 0 && index < lines.length && key(lines[index]!) === value
      ? [index]
      : [];
  });
  if (matched.length === 0) return undefined;
  const from = matched[0]!;
  const to = Math.min(matched.at(-1)! + 1, from + HINT_LINES);
  return [
    "The closest lines in the file:",
    ...lines
      .slice(from, to)
      .map(
        (line, index) =>
          `${from + index + 1}: ${line.length > HINT_LINE_LENGTH ? `${line.slice(0, HINT_LINE_LENGTH)}…` : line}`,
      ),
  ].join("\n");
};

export function applySmartEdit(
  source: string,
  oldText: string,
  newText: string,
  filePath: string,
  opts: { replaceAll?: boolean } = {},
): SmartEditResult {
  if (oldText === "") {
    return {
      ok: false,
      code: "validation_error",
      message: "old_text must not be empty. Use write_file to create or overwrite a file.",
    };
  }
  if (oldText === newText) {
    return {
      ok: false,
      code: "validation_error",
      message: "No changes to apply: old_text and new_text are identical.",
    };
  }
  // Strings differing only in \r explicitly request changing line endings, so match exact bytes.
  const endingsOnly = oldText.replaceAll("\r", "") === newText.replaceAll("\r", "");
  const { matches, replace } = endingsOnly
    ? { matches: findOccurrences(source, oldText), replace: () => newText }
    : matchView(source, oldText, newText);
  if (matches.length === 0) {
    const hint = buildMissHint(source, oldText, newText);
    return {
      ok: false,
      code: "text_not_found",
      message: `Could not find old_text in ${filePath}. It must match exactly, including whitespace and indentation.${hint ? `\n\n${hint}` : ""}`,
    };
  }
  if (matches.length > 1 && opts.replaceAll !== true) {
    return {
      ok: false,
      code: "multiple_matches",
      message: `Found ${matches.length} matches for old_text, but expected exactly one. Add more surrounding context to make old_text unique, or set replace_all to true to replace every occurrence.`,
    };
  }
  const selected = opts.replaceAll === true ? matches : matches.slice(0, 1);
  const updated = [
    ...selected.flatMap((match, index) => [
      source.slice(selected[index - 1]?.end ?? 0, match.start),
      replace(match),
    ]),
    source.slice(selected.at(-1)!.end),
  ].join("");
  if (updated === source) {
    return {
      ok: false,
      code: "no_change",
      message: endingsOnly
        ? `No changes to apply: ${filePath} already has those line endings.`
        : `No changes to apply: the edit leaves ${filePath} unchanged. Line endings follow the file; to change them, write \\r explicitly in old_text or new_text.`,
    };
  }
  return { ok: true, updated, replacements: selected.length };
}

const fileLocks = new Map<string, Promise<void>>();

/**
 * Serialize concurrent read-modify-write mutations targeting the same file key
 * within this server process so parallel tool calls never silently overwrite each other.
 */
export async function withFileMutationLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const next = prev.then(() => gate);
  fileLocks.set(key, next);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (fileLocks.get(key) === next) {
      fileLocks.delete(key);
    }
  }
}
