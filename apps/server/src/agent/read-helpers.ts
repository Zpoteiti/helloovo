import path from "node:path";
import { findSimilarNames } from "./read-format.js";

/**
 * Pure read_file path recovery helpers (inspired by OpenCode v2
 * `packages/core/src/tool/plugin/read.ts`, MIT License):
 * - Unique Unicode look-alike recovery (NFC, NBSP/Unicode spaces, curly apostrophes)
 * - Missing-folder ancestor walk with nearest existing parent + sibling suggestions
 * - Reroot hints when dropping an extra leading folder or missing a single root folder
 */

export function normalizeReadLookalike(value: string): string {
  return value
    .normalize("NFC")
    .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
    .replace(/[\u2018\u2019\u201A\u201B\u02BC\uFF07]/g, "'");
}

function stripTrailingSlash(entry: string): string {
  return entry.endsWith("/") ? entry.slice(0, -1) : entry;
}

/**
 * Resolve a path segment-by-segment using unique NFC / NBSP / curly-apostrophe
 * look-alike matching. Returns `null` if no match exists or any segment is ambiguous.
 */
export async function findUniqueLookalikePath(
  cleanedPath: string,
  listDirEntries: (dirRel: string) => Promise<string[]>,
): Promise<string | null> {
  const segments = cleanedPath.split("/").filter(Boolean);
  if (segments.length === 0) return null;

  const resolved: string[] = [];
  let changed = false;

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const isLast = i === segments.length - 1;
    const parentRel = resolved.join("/");
    const entries = await listDirEntries(parentRel).catch(() => []);
    if (entries.length === 0) return null;

    const exact = entries.find((entry) => {
      const name = stripTrailingSlash(entry);
      if (!isLast && !entry.endsWith("/")) return false;
      return name === seg;
    });
    if (exact) {
      resolved.push(stripTrailingSlash(exact));
      continue;
    }

    const wanted = normalizeReadLookalike(seg);
    const matches = entries.filter((entry) => {
      if (!isLast && !entry.endsWith("/")) return false;
      return normalizeReadLookalike(stripTrailingSlash(entry)) === wanted;
    });
    if (matches.length !== 1) return null;
    resolved.push(stripTrailingSlash(matches[0]!));
    changed = true;
  }

  if (!changed) return null;
  const candidate = resolved.join("/");
  return candidate !== cleanedPath ? candidate : null;
}

export interface MissingFolderInfo {
  firstMissing: string;
  nearestExisting: string;
  suggestions: string[];
  availablePreview: string[];
}

/**
 * Walk upward from the parent of `cleanedPath` to locate the first missing folder
 * and its nearest existing ancestor, along with sibling fuzzy suggestions.
 */
export async function findMissingFolderInfo(
  cleanedPath: string,
  listDirEntries: (dirRel: string) => Promise<string[]>,
): Promise<MissingFolderInfo | null> {
  const segments = cleanedPath.split("/").filter(Boolean);
  if (segments.length <= 1) return null;

  const parentSegments = segments.slice(0, -1);
  // If immediate parent exists, let normal leaf sibling hints handle it.
  const immediateParentEntries = await listDirEntries(parentSegments.join("/")).catch(() => []);
  if (immediateParentEntries.length > 0) return null;

  let existingDepth = parentSegments.length - 1;
  let existingEntries: string[] = [];
  while (existingDepth >= 0) {
    const candidateDir = parentSegments.slice(0, existingDepth).join("/");
    const entries = await listDirEntries(candidateDir).catch(() => []);
    if (entries.length > 0 || existingDepth === 0) {
      existingEntries = entries;
      break;
    }
    existingDepth -= 1;
  }

  const nearestExisting = parentSegments.slice(0, existingDepth).join("/");
  const missingSeg = parentSegments[existingDepth]!;
  const firstMissing = nearestExisting ? `${nearestExisting}/${missingSeg}` : missingSeg;
  const dirNames = existingEntries
    .filter((entry) => entry.endsWith("/"))
    .map(stripTrailingSlash);
  const allNames = existingEntries.map(stripTrailingSlash);
  const similarPool = dirNames.length > 0 ? dirNames : allNames;
  const suggestions = findSimilarNames(similarPool, missingSeg).map((name) =>
    nearestExisting ? `${nearestExisting}/${name}/` : `${name}/`,
  );
  const availablePreview =
    suggestions.length === 0 ? existingEntries.slice(0, 8) : [];

  return {
    firstMissing,
    nearestExisting: nearestExisting || ".",
    suggestions,
    availablePreview,
  };
}

/**
 * Detect common root-folder mismatches:
 * 1. Extra leading folder (`project/src/a.ts` when `src/a.ts` exists)
 * 2. Missing root folder (`src/a.ts` when `project/src/a.ts` exists)
 */
export async function findRerootSuggestions(
  cleanedPath: string,
  deps: {
    exists: (relPath: string) => Promise<boolean>;
    listDirEntries: (dirRel: string) => Promise<string[]>;
    maxRootDirs?: number;
  },
): Promise<string[]> {
  const segments = cleanedPath.split("/").filter(Boolean);
  if (segments.length === 0) return [];

  const hints: string[] = [];
  const seen = new Set<string>();
  const addHint = (candidate: string) => {
    if (!candidate || candidate === cleanedPath || seen.has(candidate)) return;
    seen.add(candidate);
    hints.push(candidate);
  };

  // Case 1: drop an extra leading folder segment.
  if (segments.length >= 2) {
    const dropped = segments.slice(1).join("/");
    const fileExists = await deps.exists(dropped).catch(() => false);
    if (fileExists) {
      addHint(dropped);
    } else {
      const dirEntries = await deps.listDirEntries(dropped).catch(() => []);
      if (dirEntries.length > 0) addHint(`${dropped}/`);
    }
  }

  // Case 2: prepend one of the top-level workspace directories.
  const rootEntries = await deps.listDirEntries("").catch(() => []);
  const rootDirs = rootEntries
    .filter((entry) => entry.endsWith("/"))
    .map(stripTrailingSlash)
    .filter((name) => name !== segments[0])
    .slice(0, deps.maxRootDirs ?? 20);

  for (const dir of rootDirs) {
    const candidate = `${dir}/${cleanedPath}`;
    const fileExists = await deps.exists(candidate).catch(() => false);
    if (fileExists) {
      addHint(candidate);
    } else {
      const dirEntries = await deps.listDirEntries(candidate).catch(() => []);
      if (dirEntries.length > 0) addHint(`${candidate}/`);
    }
    if (hints.length >= 3) break;
  }

  return hints.slice(0, 3);
}

/**
 * Build a helpful `not_found` error message combining missing-folder ancestor walk,
 * sibling fuzzy hints, and reroot hints without duplicate lines.
 */
export async function buildReadNotFoundMessage(
  rawPath: string,
  cleanedPath: string,
  deps: {
    exists: (relPath: string) => Promise<boolean>;
    listDirEntries: (dirRel: string) => Promise<string[]>;
  },
): Promise<string> {
  const cache = new Map<string, Promise<string[]>>();
  const cachedList = (dirRel: string) => {
    const existing = cache.get(dirRel);
    if (existing) return existing;
    const p = deps.listDirEntries(dirRel);
    cache.set(dirRel, p);
    return p;
  };

  const missingFolder = await findMissingFolderInfo(cleanedPath, cachedList);
  const reroot = await findRerootSuggestions(cleanedPath, {
    exists: deps.exists,
    listDirEntries: cachedList,
  });

  if (missingFolder) {
    const lines = [
      `File not found: ${rawPath}`,
      `First missing folder: ${missingFolder.firstMissing} (nearest existing parent: ${missingFolder.nearestExisting})`,
    ];
    const combinedSuggestions = [
      ...new Set([...reroot, ...missingFolder.suggestions]),
    ].slice(0, 5);
    if (combinedSuggestions.length > 0) {
      lines.push("", "Did you mean one of these?", ...combinedSuggestions);
    } else if (missingFolder.availablePreview.length > 0) {
      lines.push(
        "",
        `Existing entries in ${missingFolder.nearestExisting}:`,
        missingFolder.availablePreview.join(", "),
      );
    }
    return lines.join("\n");
  }

  const parentDir = path.posix.dirname(cleanedPath);
  const siblings = await cachedList(parentDir === "." ? "" : parentDir).catch(() => []);
  const base = path.posix.basename(cleanedPath);
  const siblingSuggestions = findSimilarNames(
    siblings.map(stripTrailingSlash),
    base,
  ).map((name) => (parentDir === "." ? name : `${parentDir}/${name}`));

  const combined = [...new Set([...reroot, ...siblingSuggestions])].slice(0, 5);
  if (combined.length > 0) {
    return `File not found: ${rawPath}\n\nDid you mean one of these?\n${combined.join("\n")}`;
  }
  return `File not found: ${rawPath}`;
}
