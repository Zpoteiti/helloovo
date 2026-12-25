import { useI18n } from "../lib/i18n";
import { formatCompactNumber } from "../lib/format";

export function ContextRing({
  used,
  limit,
}: {
  used: number | null | undefined;
  limit?: number | null;
}) {
  const { t } = useI18n();
  const safeUsed = Math.max(0, used ?? 0);
  const safeLimit = limit && limit > 0 ? limit : null;
  const pct = safeLimit ? Math.min(100, (safeUsed / safeLimit) * 100) : 0;
  const radius = 10;
  const circumference = 2 * Math.PI * radius;
  const offset = circumference - (pct / 100) * circumference;
  const color = pct >= 90 ? "var(--color-danger)" : pct >= 75 ? "var(--color-warning)" : "var(--color-accent)";
  const title = safeLimit
    ? `${t("chat.contextUsage")}: ${t("chat.contextTokens", { used: formatCompactNumber(safeUsed), limit: formatCompactNumber(safeLimit) })} (${Math.round(pct)}%)`
    : `${t("chat.contextUsage")}: ${formatCompactNumber(safeUsed)} tokens`;

  return (
    <span
      className="relative inline-flex h-8 w-8 shrink-0 items-center justify-center"
      title={title}
      aria-label={title}
    >
      <svg viewBox="0 0 28 28" className="h-7 w-7 -rotate-90">
        <circle
          cx="14"
          cy="14"
          r={radius}
          fill="none"
          stroke="var(--color-border)"
          strokeWidth="2.5"
        />
        <circle
          cx="14"
          cy="14"
          r={radius}
          fill="none"
          stroke={color}
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={safeLimit ? offset : circumference}
          className="transition-all duration-500"
        />
      </svg>
      {safeLimit ? (
        <span className="pointer-events-none absolute text-[8px] font-semibold text-muted">
          {Math.round(pct)}
        </span>
      ) : null}
    </span>
  );
}
