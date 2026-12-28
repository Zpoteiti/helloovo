export interface GlobToRegExpOptions {
  /** Enable cross-directory globstar matching (`**`). Default `true`. */
  globstar?: boolean;
  /** Case-insensitive matching. Default `false`. */
  caseInsensitive?: boolean;
}

/**
 * Convert a glob or wildcard pattern into an anchored RegExp.
 * Pass `{ globstar: false, caseInsensitive: true }` for flat wildcard matching
 * (e.g. permission rule tool/command patterns).
 */
export function globToRegExp(
  pattern: string,
  options: GlobToRegExpOptions = {},
): RegExp {
  const { globstar = true, caseInsensitive = false } = options;
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const flags = caseInsensitive ? "i" : "";
  if (!globstar) {
    const withWildcards = escaped.replace(/\*/g, ".*").replace(/\?/g, ".");
    return new RegExp(`^${withWildcards}$`, flags);
  }
  const withGlob = escaped
    .replace(/\*\*\//g, "§§SLASH§§")
    .replace(/\*\*/g, "§§")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/§§SLASH§§/g, "(?:.*/)?")
    .replace(/§§/g, ".*");
  return new RegExp(`^${withGlob}$`, flags);
}
