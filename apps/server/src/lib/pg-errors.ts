/** Check whether a Postgres / Drizzle error represents a unique constraint violation (23505). */
export function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const rec = error as { code?: unknown; cause?: { code?: unknown } };
  return rec.code === "23505" || rec.cause?.code === "23505";
}

/** Format a human-readable display label for a resource owner from name or email. */
export function formatOwnerLabel(
  name?: string | null,
  email?: string | null,
): string {
  const trimmedName = name?.trim();
  if (trimmedName) return trimmedName;
  const local = email?.split("@")[0]?.trim();
  return local || "member";
}
