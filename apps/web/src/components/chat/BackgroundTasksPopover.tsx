import { useState } from "react";
import { CheckCircle2, Layers, Loader2, Square, XCircle } from "lucide-react";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import type { BackgroundTask } from "../../lib/types";
import { cn } from "../ui";

function formatDuration(startedAt: string, finishedAt?: string | null): string {
  const start = new Date(startedAt).getTime();
  const end = finishedAt ? new Date(finishedAt).getTime() : Date.now();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return "";
  const secs = Math.max(0, Math.round((end - start) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  return `${mins}m ${secs % 60}s`;
}

export function BackgroundTasksPopover({
  tasks,
  onKill,
}: {
  tasks: BackgroundTask[];
  onKill: (taskId: string) => Promise<void>;
}) {
  const { lang } = useI18n();
  const [open, setOpen] = useState(false);
  const [killingId, setKillingId] = useState<string | null>(null);
  const ref = useClickOutside<HTMLDivElement>(() => setOpen(false), open);
  const runningCount = tasks.filter((task) => task.status === "running").length;

  if (tasks.length === 0) return null;

  const isZh = lang === "zh";
  const label =
    runningCount > 0
      ? isZh
        ? `${runningCount} 运行中`
        : `${runningCount} running`
      : isZh
        ? `任务 ${tasks.length}`
        : `Tasks ${tasks.length}`;

  const handleKill = async (taskId: string) => {
    setKillingId(taskId);
    try {
      await onKill(taskId);
    } finally {
      setKillingId(null);
    }
  };

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors",
          runningCount > 0
            ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/15"
            : "border-border bg-surface2 text-muted hover:border-border-strong hover:text-text",
        )}
      >
        {runningCount > 0 ? (
          <Loader2 className="h-3.5 w-3.5 animate-spin" />
        ) : (
          <Layers className="h-3.5 w-3.5" />
        )}
        <span className="hidden sm:inline">{label}</span>
        {runningCount > 0 ? <span className="sm:hidden">{runningCount}</span> : null}
      </button>

      {open ? (
        <div className="absolute right-0 top-10 z-40 w-80 overflow-hidden rounded-xl border border-border bg-surface shadow-2xl">
          <div className="flex items-center justify-between border-b border-border/70 px-3.5 py-2.5">
            <span className="text-xs font-semibold text-text">
              {isZh ? "后台任务" : "Background tasks"}
            </span>
            <span className="text-[11px] text-faint">
              {runningCount > 0
                ? isZh
                  ? `${runningCount} 个运行中`
                  : `${runningCount} active`
                : isZh
                  ? "全部已结束"
                  : "All finished"}
            </span>
          </div>
          <div className="max-h-72 divide-y divide-border/50 overflow-y-auto">
            {tasks.slice(0, 12).map((task) => {
              const running = task.status === "running";
              const ok = task.status === "completed";
              return (
                <div key={task.id} className="space-y-1 px-3.5 py-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {running ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                      ) : ok ? (
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                      ) : (
                        <XCircle className="h-3.5 w-3.5 shrink-0 text-danger" />
                      )}
                      <span className="truncate text-xs font-medium text-text">
                        {task.role || "Subagent"}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <span className="font-mono text-[10px] text-faint">
                        {formatDuration(task.startedAt, task.finishedAt)}
                      </span>
                      {running ? (
                        <button
                          type="button"
                          onClick={() => void handleKill(task.id)}
                          disabled={killingId === task.id}
                          className="inline-flex h-5 cursor-pointer items-center gap-1 rounded border border-danger/30 bg-danger/10 px-1.5 text-[10px] font-medium text-danger hover:bg-danger/20 disabled:opacity-50"
                          title={isZh ? "终止任务" : "Stop task"}
                        >
                          <Square className="h-2.5 w-2.5 fill-current" />
                          {isZh ? "停止" : "Kill"}
                        </button>
                      ) : null}
                    </div>
                  </div>
                  <p className="line-clamp-2 text-[11px] leading-snug text-muted">
                    {task.label}
                  </p>
                  <div className="flex items-center gap-2 text-[10px] text-faint">
                    {task.modelId ? <span className="font-mono">{task.modelId}</span> : null}
                    <span>{task.status}</span>
                    {task.steps ? <span>{task.steps} steps</span> : null}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </div>
  );
}
