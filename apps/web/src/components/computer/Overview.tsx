import { useState, type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity, BookOpen, ChevronRight, Clock3, FolderOpen, Globe, ListChecks, PanelRight,
  Plus, SquareTerminal, X,
} from "lucide-react";
import { api } from "../../lib/api";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import { skillLabel } from "../../lib/skills";
import type { TodoItem } from "../../lib/types";
import { cn, Spinner } from "../ui";
import { TodoListBody, summarizeTodos } from "../chat/TodoPanel";
import { useComputerPanel } from "./computerPanelContext";
import { TaskRows, useComputerTasks } from "./TaskList";

const row = "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13px] hover:bg-surface2 [&>svg]:size-4 [&>svg]:shrink-0 [&>svg]:text-muted";
const trigger = "relative grid size-8 shrink-0 cursor-pointer place-items-center rounded-lg text-muted hover:bg-surface2 hover:text-text";

function Section({ label, count, icon, children }: { label: string; count?: number; icon: ReactNode; children: ReactNode }) {
  return <details className="group">
    <summary className={cn(row, "list-none [&::-webkit-details-marker]:hidden")}>
      {icon}<span className="min-w-0 flex-1 truncate">{label}</span>
      {count === undefined ? <Spinner className="size-3" /> : <span className="rounded-md bg-surface2 px-1.5 text-[11px] text-muted tabular-nums">{count}</span>}
      <ChevronRight className="transition-transform group-open:rotate-90" />
    </summary>
    {children}
  </details>;
}

export function ComputerActions({ todos }: { todos?: readonly TodoItem[] | null }) {
  const { t } = useI18n();
  const panel = useComputerPanel();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const ref = useClickOutside<HTMLDivElement>(close, open);
  const client = useQueryClient();
  const tasks = useComputerTasks();
  const skills = useQuery({ queryKey: ["skills"], queryFn: api.getSkills, enabled: open, staleTime: 30_000 });
  const enabled = (skills.data ?? []).filter(item => item.enabled !== false && item.id && item.builtinStatus !== "deleted")
    .map(item => ({ id: item.id, ...skillLabel(item, t) }));
  const launch = (fn: () => void) => { close(); fn(); };
  const terminal = () => launch(panel.toggleTerminal);
  const progress = summarizeTodos(todos ?? []);
  return <div ref={ref} className="relative flex items-center gap-0.5">
    <button type="button" title={t("computer.terminal") + " (Ctrl+`)"}
      aria-label={t("computer.terminal")} className={trigger} onClick={terminal}>
      <SquareTerminal className="size-[18px]" />
    </button>
    {panel.browser && <button type="button" title={t("nav.browser")} aria-label={t("nav.browser")}
      className={cn(trigger, "hidden @xl:grid")} onClick={() => launch(panel.browser!)}>
      <Globe className="size-[18px]" />
    </button>}
    <button type="button" title={t("panel.overview")} aria-label={t("panel.overview")} aria-expanded={open}
      className={cn(trigger, (open || panel.visible) && "bg-accent/10 text-accent")} onClick={() => {
        if (!open) for (const key of ["computer", "conversations"]) void client.invalidateQueries({ queryKey: [key] });
        setOpen(!open);
      }}>
      <PanelRight className="size-[18px]" />
      {!!tasks.running.length && <span className="absolute -top-0.5 -right-1 rounded-full bg-accent px-1 text-[10px] font-semibold text-bg">{tasks.running.length}</span>}
    </button>
    {open && <section role="dialog" aria-label={t("panel.overview")}
      className="absolute top-[calc(100%+0.4rem)] right-0 z-50 max-h-[calc(100dvh-6rem)] w-[min(320px,calc(100vw-2rem))] overflow-y-auto rounded-xl border border-border-strong bg-surface p-1.5 text-text shadow-2xl">
      <div className="flex items-center justify-between px-2.5 py-1 text-xs font-medium text-muted">{t("panel.overview")}
        <button className={trigger} onClick={close} aria-label={t("common.close")}><X className="size-4" /></button>
      </div>
      <div className="flex items-center gap-1">
        <button className={row} onClick={() => launch(() => panel.show({ kind: "terminal", session: panel.status?.terminals.at(-1)?.id }))}>
          <SquareTerminal />{t("computer.terminal")}
        </button>
        <button type="button" className={trigger} title={t("terminal.new")} aria-label={t("terminal.new")}
          onClick={() => launch(() => panel.show({ kind: "terminal" }))}><Plus className="size-4" /></button>
      </div>
      {panel.browser && <button className={row} onClick={() => launch(panel.browser!)}><Globe />{t("nav.browser")}</button>}
      <button className={row} onClick={() => launch(() => panel.show({ kind: "files" }))}><FolderOpen />{t("panel.openFile")}</button>
      {todos !== undefined && <div className="mt-1 border-t border-border/70 pt-1">
        <div className="flex items-center gap-2.5 px-2.5 py-2 text-[13px]"><ListChecks className="size-4 text-muted" />{t("chat.todoTitle")}
          {progress.total > 0 && <span className="ml-auto text-xs text-faint">{progress.completedCount}/{progress.total}</span>}
        </div>
        {todos?.length ? <TodoListBody todos={todos} hasActive={progress.hasActive} progressPct={progress.progressPct} listClassName="max-h-40" /> :
          <p className="px-2.5 pb-2 text-xs text-faint">{t("panel.noTodos")}</p>}
      </div>}
      <div className="mt-1 border-t border-border/70 pt-1">
        <Section label={t("panel.skills")} icon={<BookOpen />} count={skills.isLoading ? undefined : enabled.length}>
          <ul className="max-h-48 overflow-y-auto">
            {enabled.map(skill => <li key={skill.id}>
              <button className={cn(row, "truncate pl-9 text-xs")} title={skill.description ?? skill.name}
                onClick={() => launch(() => panel.show({ kind: "skill", id: skill.id!, name: skill.name }))}>{skill.name}</button>
            </li>)}
          </ul>
          {!enabled.length && <div className="px-2.5 py-2 text-xs text-faint">{skills.isLoading ? <Spinner /> : t(skills.isError ? "common.networkError" : "panel.noSkills")}</div>}
        </Section>
        {(["running", "past"] as const).map(key => <Section key={key} label={t(key === "running" ? "panel.running" : "panel.history")}
          icon={key === "running" ? <Activity /> : <Clock3 />} count={tasks.loading ? undefined : tasks[key].length}>
          <TaskRows items={tasks[key]} compact onSelect={close} />
          {!tasks[key].length && <div className="px-2.5 py-2 text-xs text-faint">
            {tasks.loading ? <Spinner /> : tasks.failed ? t("common.networkError") : t(key === "running" ? "panel.noRunning" : "panel.noHistory")}
          </div>}
        </Section>)}
      </div>
      <button className={cn(row, "mt-1 text-accent")} onClick={() => launch(() => panel.show({ kind: "tasks" }))}>
        <Activity />{t("panel.allTasks")}<ChevronRight className="ml-auto" />
      </button>
    </section>}
  </div>;
}
