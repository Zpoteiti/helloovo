import { Link } from "react-router";
import { ChevronRight, Clock3 } from "lucide-react";
import { formatDateTime, relativeTime } from "../../lib/format";
import { runLabel } from "../../lib/runLabels";
import { useI18n } from "../../lib/i18n";
import type { AutomationRun } from "../../lib/types";
import { Badge } from "../ui";

function statusTone(status: string | null | undefined): "success" | "danger" | "warning" | "default" {
  if (status === "completed") return "success";
  if (status === "failed" || status === "interrupted") return "danger";
  if (status === "running" || status === "waiting_approval" || status === "queued") return "warning";
  return "default";
}

export function RunsList({ runs }: { runs: AutomationRun[] }) {
  const { t, lang } = useI18n();
  const labels: Record<string, string> = {
    cron: t("automations.schedule"), heartbeat: t("automations.heartbeatTitle"), webhook: "Webhook",
    web: t("automations.manual"), approval_resume: t("automations.resumed"),
  };
  return (
    <section aria-label={t("automations.recentRuns")} className="space-y-3">
      {runs.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-surface/40 px-4 py-8 text-center">
          <p className="text-sm font-medium text-text">{t("automations.noRuns")}</p>
          <p className="mt-1 text-xs text-muted">{t("automations.noRunsHint")}</p>
        </div>
      ) : (
        <div className="divide-y divide-border overflow-hidden rounded-xl border border-border">
          {runs.map(run => {
            const date = run.createdAt || run.updatedAt;
            const source = labels[run.triggerSource] || run.triggerSource;
            return <Link key={run.id} to={"/c/" + run.conversationId} title={t("automations.openRun")}
              className="group flex items-center gap-3 px-4 py-3 hover:bg-surface2">
              <Clock3 className="size-4 shrink-0 text-muted" />
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium">{run.title || source}</span>
                <span className="mt-1 block text-xs text-muted">
                  {run.title && run.title !== source && <span>{source} · </span>}
                  <time dateTime={date} title={formatDateTime(date, null, lang)}>{relativeTime(date, lang)}</time>
                </span>
              </span>
              <Badge tone={statusTone(run.status)}>{runLabel(run.status, t)}</Badge>
              <ChevronRight className="size-4 shrink-0 text-muted group-hover:text-accent" />
            </Link>;
          })}
        </div>
      )}
    </section>
  );
}
