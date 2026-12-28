import { useMemo } from "react";
import { formatCompactNumber, formatCost, formatDate } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { HeatmapDay } from "../../lib/types";
import { cn } from "../ui";

function toDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function UsageHeatmap({
  data,
  days,
}: {
  data: HeatmapDay[];
  days: number;
}) {
  const { t, lang } = useI18n();

  const { cells, maxTokens } = useMemo(() => {
    const byDate = new Map<string, HeatmapDay>();
    for (const day of data) {
      const key = (day.date || "").slice(0, 10);
      if (key) byDate.set(key, day);
    }
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const list: Array<{ key: string; day: HeatmapDay | undefined; tokens: number }> = [];
    let max = 0;
    for (let i = days - 1; i >= 0; i -= 1) {
      const date = new Date(today);
      date.setDate(today.getDate() - i);
      const key = toDateKey(date);
      const day = byDate.get(key);
      const tokens =
        day?.tokens ??
        day?.value ??
        (day?.inputTokens ?? 0) + (day?.outputTokens ?? 0);
      if (tokens > max) max = tokens;
      list.push({ key, day, tokens });
    }
    return { cells: list, maxTokens: max };
  }, [data, days]);

  const levelOf = (tokens: number): number => {
    if (tokens <= 0 || maxTokens <= 0) return 0;
    const ratio = tokens / maxTokens;
    if (ratio <= 0.25) return 1;
    if (ratio <= 0.5) return 2;
    if (ratio <= 0.75) return 3;
    return 4;
  };

  const levelClass = [
    "bg-surface2 border border-border/70",
    "bg-accent/20",
    "bg-accent/40",
    "bg-accent/65",
    "bg-accent",
  ];

  const columnCount = Math.max(1, Math.ceil(cells.length / 7));

  return (
    <div>
      <div className="no-scrollbar overflow-x-auto pb-1">
        <div
          className="grid w-full grid-flow-col grid-rows-7 gap-1.5"
          style={{
            gridTemplateColumns: `repeat(${columnCount}, minmax(14px, 1fr))`,
          }}
        >
          {cells.map((cell) => {
            const level = levelOf(cell.tokens);
            const cost = cell.day?.costUsd ?? 0;
            const title = t("usage.heatmapTooltip", {
              date: formatDate(`${cell.key}T00:00:00`, null, lang),
              tokens: formatCompactNumber(cell.tokens),
              cost: formatCost(cost),
            });
            return (
              <div
                key={cell.key}
                title={title}
                className={cn(
                  "h-5 w-full rounded-[4px] transition-colors sm:h-6",
                  levelClass[level],
                )}
              />
            );
          })}
        </div>
      </div>
      <div className="mt-3 flex items-center justify-between text-[11px] text-faint">
        <span>{cells[0]?.key}</span>
        <span className="flex items-center gap-1.5">
          {t("usage.less")}
          {levelClass.map((cls, index) => (
            <span key={index} className={cn("h-3 w-3 rounded-[3px]", cls)} />
          ))}
          {t("usage.more")}
        </span>
        <span>{cells[cells.length - 1]?.key}</span>
      </div>
    </div>
  );
}
