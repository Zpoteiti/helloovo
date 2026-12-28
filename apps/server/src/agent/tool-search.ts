/**
 * Score how well a tool's searchable text matches a natural-language query.
 * Returns 0 when no query term matches; higher scores rank first.
 */
export function scoreToolSearchMatch(haystack: string, query: string): number {
  const needle = query.trim().toLowerCase();
  if (!needle) return 1;
  const hay = haystack.toLowerCase();
  if (hay.includes(needle)) return 1000;
  const terms = [
    ...new Set(
      needle
        .split(/[\s,.;:!?/\\|()[\]{}'"`]+/)
        .map((part) => part.trim())
        .filter((part) => part.length >= 2 || /[\u4e00-\u9fff0-9]/.test(part)),
    ),
  ];
  if (terms.length === 0) return hay.includes(needle) ? 1 : 0;
  let hits = 0;
  for (const term of terms) {
    if (hay.includes(term)) hits += 1;
  }
  return hits;
}
