import { Link } from "react-router";
import { ChevronDown, ExternalLink, History } from "lucide-react";
import { formatDateTime, relativeTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { AutomationRun } from "../../lib/types";
import { Badge, cn } from "../ui";

function statusTone(status: string | null | undefined): "success" | "danger" | "warning" | "default" {
  if (status === "completed") return "success";
  if (status === "failed" || status === "interrupted") return "danger";
  if (status === "running" || status === "waiting_approval" || status === "queued") return "warning";
  return "default";
}

export function RunsList({ runs }: { runs: AutomationRun[] }) {
  const { t, lang } = useI18n();
  return (
    <section className="space-y-3">
      <div className="flex items-center gap-2">
        <History className="h-4 w-4 text-accent" />
        <h2 className="text-base font-semibold text-text">{t("automations.recentRuns")}</h2>
        <span className="rounded-full bg-surface2 px-2 py-0.5 text-[10px] text-muted">
          {runs.length}
        </span>
      </div>

      {runs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-surface/40 px-4 py-8 text-center">
          <p className="text-sm font-medium text-text">{t("automations.noRuns")}</p>
          <p className="mt-1 text-xs text-muted">{t("automations.noRunsHint")}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {runs.map((run) => (
            <details
              key={run.id}
              className="group overflow-hidden rounded-xl border border-border bg-surface"
            >
              <summary className="flex cursor-pointer items-center gap-3 px-4 py-3 transition-colors hover:bg-surface2/40">
                <span
                  className={cn(
                    "h-2 w-2 shrink-0 rounded-full",
                    run.unread ? "bg-emerald-400" : "bg-border-strong",
                  )}
                />
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-text">
                      {run.title || run.kind || t("automations.recentRuns")}
                    </span>
                    {run.kind ? <Badge tone="default">{run.kind}</Badge> : null}
                    {run.unread ? <Badge tone="success">{t("automations.unread")}</Badge> : null}
                    {run.status ? (
                      <Badge tone={statusTone(run.status)}>{run.status}</Badge>
                    ) : null}
                  </span>
                  <span className="mt-0.5 block text-[11px] text-faint">
                    {run.updatedAt || run.createdAt
                      ? formatDateTime(run.updatedAt || run.createdAt, null, lang)
                      : ""}
                    {run.updatedAt || run.createdAt
                      ? ` · ${relativeTime(run.updatedAt || run.createdAt, lang)}`
                      : ""}
                  </span>
                </span>
                <ChevronDown className="h-4 w-4 shrink-0 text-faint transition-transform group-open:rotate-180" />
              </summary>
              <div className="space-y-2 border-t border-border px-4 py-3">
                {run.preview ? (
                  <p className="text-xs leading-relaxed whitespace-pre-wrap text-muted">
                    {run.preview}
                  </p>
                ) : (
                  <p className="text-xs text-faint">{t("automations.noRunsHint")}</p>
                )}
                {run.triggerSource ? (
                  <p className="text-[11px] text-faint">
                    {t("automations.trigger")}: {run.triggerSource}
                  </p>
                ) : null}
                {run.conversationId ? (
                  <Link
                    to={`/c/${run.conversationId}`}
                    className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {t("automations.openRun")}
                  </Link>
                ) : null}
              </div>
            </details>
          ))}
        </div>
      )}
    </section>
  );
}
