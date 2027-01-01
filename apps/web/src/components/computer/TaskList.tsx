import { useQuery } from "@tanstack/react-query";
import { Bot, CircleCheck, CircleX, Clock3, ListTree, Loader2, SquareTerminal } from "lucide-react";
import { conversationList } from "../../lib/conversations";
import { relativeTime } from "../../lib/format";
import { runLabel } from "../../lib/runLabels";
import { useI18n } from "../../lib/i18n";
import { cn, Spinner } from "../ui";
import { useComputerPanel } from "./computerPanelContext";

export function useComputerTasks() {
  const { status, failed } = useComputerPanel();
  const threads = useQuery(conversationList);
  const tasks = [
    ...status?.tasks.map(command => ({
      kind: "command" as const, command, id: command.id, label: command.label, status: command.status, date: command.startedAt,
    })) ?? [],
    ...(threads.data?.subagents ?? []).filter(thread => thread.taskId).map(thread => ({
      kind: "subagent" as const, thread, id: thread.id, label: thread.title, status: thread.status, date: thread.updatedAt,
    })),
  ].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  return {
    running: tasks.filter(task => task.status === "running"),
    past: tasks.filter(task => task.status !== "running"),
    loading: !status && !failed || threads.isLoading, failed: failed || threads.isError,
  };
}

type Tasks = ReturnType<typeof useComputerTasks>;

export function TaskRows({ items, onSelect, compact }: { items: Tasks["running"]; onSelect?: () => void; compact?: boolean }) {
  const { t, lang } = useI18n();
  const panel = useComputerPanel();
  return <ul className={cn("min-w-0", compact && "max-h-52 overflow-y-auto")}>
    {items.map(task => {
      const running = task.status === "running";
      const Icon = running ? Loader2 : task.status === "completed" ? CircleCheck : CircleX;
      const label = task.label || t(task.kind === "command" ? "panel.command" : "nav.subagent");
      return <li key={task.id}>
        <button type="button" title={label + " · " + runLabel(task.status, t)} className={cn("flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 text-left hover:bg-surface2",
          compact ? "py-2 text-xs" : "py-3 text-sm")}
          onClick={() => { panel.show(task); onSelect?.(); }}>
          {task.kind === "command" ? <SquareTerminal className="size-4 shrink-0 text-muted" /> : <Bot className="size-4 shrink-0 text-muted" />}
          <span className="min-w-0 flex-1">
            <span className="block truncate">{label}</span>
            {!compact && <span className="mt-1 block truncate text-xs text-faint">
              {task.kind === "command" ? task.command.targetDevice ?? "cloud" : t("nav.subagent")} · {relativeTime(task.date, lang)} · {runLabel(task.status, t)}
            </span>}
          </span>
          <Icon className={cn("size-3.5 shrink-0", running ? "animate-spin text-accent" : task.status === "completed" ? "text-success" : "text-warning")} />
        </button>
      </li>;
    })}
  </ul>;
}

export function TaskList() {
  const { t } = useI18n();
  const tasks = useComputerTasks();
  return <section className="min-h-0 flex-1 space-y-5 overflow-auto px-3 py-4">
    {tasks.failed && <p role="alert" className="px-2 text-sm text-danger">{t("common.networkError")}</p>}
    {tasks.loading ? <Spinner /> : (["running", "past"] as const).map(key => {
      const Icon = key === "running" ? ListTree : Clock3;
      return <div key={key}>
        <h3 className="mb-1 flex items-center gap-2 px-2.5 py-1 text-sm font-semibold">
          <Icon className="size-4 text-muted" />{t(key === "running" ? "panel.running" : "panel.history")}
          <span className="text-xs font-normal text-faint">{tasks[key].length}</span>
        </h3>
        {tasks[key].length ? <TaskRows items={tasks[key]} /> :
          <p className="px-2.5 py-3 text-xs text-muted">{t(key === "running" ? "panel.noRunning" : "panel.noHistory")}</p>}
      </div>;
    })}
  </section>;
}
