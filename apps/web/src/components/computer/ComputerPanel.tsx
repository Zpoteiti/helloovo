import {
  createContext, lazy, Suspense, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode,
} from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import {
  Activity, Bot, BookOpen, ChevronLeft, ChevronRight, FolderOpen, Globe, Maximize2, Minimize2,
  PanelRightClose, Plus, Square, SquareTerminal, X,
} from "lucide-react";
import type { ComputerCommand, ComputerStatus, SubagentThread } from "@helloovo/shared";
import { api, errorText } from "../../lib/api";
import { useIsMobile, useClickOutside } from "../../lib/hooks";
import { homePath, SKILLS_PAGE } from "../workspace/homePaths";
import { runLabel } from "../../lib/runLabels";
import { useI18n } from "../../lib/i18n";
import { formatDateTime } from "../../lib/format";
import { Badge, Button, InlineAlert, Spinner, cn } from "../ui";
import { DeferredMarkdown } from "../DeferredMarkdown";

import { TaskList } from "./TaskList";
import { SubagentView } from "./SubagentView";
import { BrowserSlot, hasBrowser, useNativeBrowser } from "./BrowserSlot";

const Shell = lazy(() => import("../workspace/ComputerTerminal").then(m => ({ default: m.TerminalShell })));
const Files = lazy(() => import("../../pages/WorkspacePage").then(m => ({ default: m.ComputerFiles })));
type Tool =
  | { kind: "browser" }
  | { kind: "tasks" }
  | { kind: "subagent"; thread: SubagentThread }
  | { kind: "files" }
  | { kind: "terminal"; session?: string }
  | { kind: "command"; command: ComputerCommand }
  | { kind: "skill"; id: string; name: string };
type Tab = Tool & { key: string; number?: number; detached?: boolean };
type PanelState = {
  status?: ComputerStatus;
  failed: boolean;
  visible: boolean;
  show: (tool: Tool) => void;
  toggleTerminal: () => void;
  hide: () => void;
  browser?: () => void;
};
const Panel = createContext<PanelState | null>(null);

export function useComputerPanel() {
  const ctx = useContext(Panel);
  if (!ctx) throw new Error("ComputerPanel is required");
  return ctx;
}

function SkillView({ id }: { id: string }) {
  const { t } = useI18n();
  const skill = useQuery({ queryKey: ["skills", "detail", id], queryFn: () => api.getSkillDetail(id), retry: false });
  if (!skill.data) return <PanelLoading failed={skill.isError} />;
  return <article className="min-h-0 flex-1 overflow-auto px-5 py-4">
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-border pb-3">
      <code className="break-all text-xs text-muted">{skill.data.path && homePath(skill.data.path)}</code>
      <Link className="text-xs text-accent" to={SKILLS_PAGE}>{t("panel.manageSkills")}</Link>
    </div>
    <DeferredMarkdown content={skill.data.body ?? skill.data.content ?? ""} />
  </article>;
}

function PanelLoading({ failed = false }: { failed?: boolean }) {
  const { t } = useI18n();
  return <div className="grid flex-1 place-items-center p-5 text-sm text-muted">{failed ? t("common.networkError") : <Spinner />}</div>;
}

function CommandView({ command }: { command: ComputerCommand }) {
  const { t, lang } = useI18n();
  const panel = useComputerPanel();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const query = useQuery({
    queryKey: ["command", command.id], queryFn: () => api.commandOutput(command.id), retry: false,
    refetchInterval: q => q.state.data?.status === "running" ? 2_000 : false,
    gcTime: 0,
  });
  const status = query.data?.status ?? command.status;
  const running = status === "running";
  useEffect(() => {
    if (command.status === "running" && !running) void client.invalidateQueries({ queryKey: ["computer"] });
  }, [client, command.status, running]);
  const stop = async () => {
    if (busy || !window.confirm(t("computer.stopPrompt"))) return;
    setError(""); setBusy(true);
    try {
      await api.killTask(command.id);
      await Promise.all([query.refetch(), client.invalidateQueries({ queryKey: ["computer"] }),
        client.invalidateQueries({ queryKey: ["tasks", command.conversationId] })]);
    } catch (err) { setError(errorText(err, t("common.error"))); }
    finally { setBusy(false); }
  };
  return <section className="flex min-h-0 flex-1 flex-col">
    <div className="space-y-3 border-b border-border p-4">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted">
        <Badge tone={running ? "accent" : status === "failed" ? "warning" : "default"}>{runLabel(status, t)}</Badge>
        <span>{command.targetDevice ?? "cloud"}</span><span>{formatDateTime(command.startedAt, null, lang)}</span>
        {running && <Button size="sm" variant="danger" className="ml-auto" disabled={busy} onClick={() => void stop()}>
          {busy ? <Spinner /> : <Square className="size-3" />}{t("computer.stop")}
        </Button>}
      </div>
      <code className="block break-all text-sm">{command.label}</code>
      {error && <InlineAlert tone="error">{error}</InlineAlert>}
    </div>
    <pre className="min-h-0 flex-1 overflow-auto bg-[#0d1016] p-4 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[#e1e6ee] [overflow-wrap:anywhere]">{query.isError
      ? t("common.networkError") : query.isLoading ? t("common.loading")
      : [query.data?.output, query.data?.error].filter(Boolean).join("\n") || t("panel.noOutput")}</pre>
    <Link className="flex items-center justify-between gap-2 border-t border-border p-3 text-xs text-accent" to={"/c/" + command.conversationId} onClick={panel.hide}>
      {t("panel.openConversation")}<ChevronRight className="size-4" />
    </Link>
  </section>;
}

const icons = { tasks: Activity, browser: Globe, subagent: Bot, terminal: SquareTerminal, files: FolderOpen, command: SquareTerminal, skill: BookOpen };
const action = "grid size-8 shrink-0 cursor-pointer place-items-center rounded-md text-muted hover:bg-surface2 hover:text-text focus-visible:outline-accent";

function NewTab({ open, setOpen, tabs }: { open: boolean; setOpen: (next: boolean) => void; tabs: Tab[] }) {
  const { t } = useI18n();
  const { show, browser, status } = useComputerPanel();
  const ref = useClickOutside<HTMLDivElement>(() => setOpen(false), open);
  const pending = status?.terminals.filter(s => !tabs.some(tab => tab.kind === "terminal" && tab.session === s.id)) ?? [];
  const row = "flex w-full cursor-pointer items-center gap-2.5 rounded-md px-3 py-2 text-left text-sm hover:bg-surface2";
  return <div ref={ref} className="shrink-0" onKeyDown={e => { if (e.key === "Escape") { setOpen(false); e.stopPropagation(); } }}>
    <button className={action} type="button" aria-label={t("panel.newTab")} title={t("panel.newTab")} aria-expanded={open} onClick={() => setOpen(!open)}>
      <Plus className="size-4" />
    </button>
    {open && <div style={{ left: "clamp(0.5rem, " + ((ref.current?.offsetLeft ?? 8) - 4) + "px, 100% - 14.5rem)" }}
      className="absolute top-full z-40 mt-1 max-h-[calc(100dvh-5rem)] w-56 overflow-auto rounded-xl border border-border-strong bg-surface p-1.5 shadow-xl"
      onClick={() => setOpen(false)}>
      <button className={row} onClick={() => show({ kind: "terminal" })}><SquareTerminal className="size-4" />{t("terminal.new")}</button>
      <button className={row} onClick={() => show({ kind: "files" })}><FolderOpen className="size-4" />{t("panel.openFile")}</button>
      {browser && <button className={row} onClick={browser}><Globe className="size-4" />{t("nav.browser")}</button>}
      <button className={row} onClick={() => show({ kind: "tasks" })}><Activity className="size-4" />{t("computer.background")}</button>
      {pending.length > 0 && <div className="mt-1 border-t border-border pt-1">
        {pending.map(s => <button key={s.id} className={row} onClick={() => show({ kind: "terminal", session: s.id })}>
          <SquareTerminal className="size-4" />{t("terminal.resume", { time: new Date(s.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }) })}{s.controller === "agent" && <Badge>OvO</Badge>}
        </button>)}
      </div>}
    </div>}
  </div>;
}

export function ComputerPanel({ userId, children }: { userId?: string; children: ReactNode }) {
  const { t } = useI18n();
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [active, setActive] = useState<string>();
  const [expanded, setExpanded] = useState(false);
  const [menu, setMenu] = useState(false);
  const [ratio, setRatio] = useState(48);
  const narrow = useIsMobile(1040);
  const frame = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const serial = useRef(0);
  const { pathname } = useLocation();
  const chat = pathname === "/" || pathname.startsWith("/c/");
  const shell = useRef<{ focus: () => void }>(null);
  const recentTerminal = useRef<string | null>(null);
  const selected = tabs.find(tab => tab.key === active);
  const status = useQuery({
    queryKey: ["computer", userId, "status"], queryFn: () => api.computer(), enabled: Boolean(userId) && (chat || Boolean(selected) || pathname === "/workspace"),
    staleTime: 5_000, retry: 1,
    refetchInterval: q => q.state.data?.tasks.some(task => task.status === "running") ? 5_000 : 30_000,
  });
  const hide = () => {
    setActive(undefined); setExpanded(false); setMenu(false);
    // Reopen only the chosen shell. An unrelated tab must never reclaim control of a PTY.
    setTabs(list => list.map(tab => tab.kind === "terminal" && tab.session ? { ...tab, detached: true } : tab));
  };
  useEffect(() => { if (!chat) hide(); }, [pathname, chat]);
  const select = (key: string) => {
    if (key === active) shell.current?.focus();
    else setActive(key);
  };
  const show = (tool: Tool) => {
    if (tool.kind === "tasks") void status.refetch({ cancelRefetch: false });
    const found = tabs.find(tab => {
      if (tab.kind === "terminal" && tool.kind === "terminal") return Boolean(tool.session && tab.session === tool.session);
      if (tab.kind === "skill" && tool.kind === "skill") return tab.id === tool.id;
      if (tab.kind === "command" && tool.kind === "command") return tab.command.id === tool.command.id;
      if (tab.kind === "subagent" && tool.kind === "subagent") return tab.thread.id === tool.thread.id;
      return tab.kind === tool.kind;
    });
    if (found) { select(found.key); return; }
    const tab = { ...tool, key: crypto.randomUUID(), number: tool.kind === "terminal" ? ++serial.current : undefined };
    setTabs(list => [...list, tab]); setActive(tab.key);
  };
  const browser = hasBrowser ? () => show({ kind: "browser" }) : undefined;
  const toggleTerminal = () => {
    if (selected?.kind === "terminal") return hide();
    const prior = tabs.find(tab => tab.key === recentTerminal.current) ?? tabs.findLast(tab => tab.kind === "terminal");
    if (prior) setActive(prior.key);
    else show({ kind: "terminal", session: status.data?.terminals.at(-1)?.id });
  };
  const close = (key: string) => {
    const i = tabs.findIndex(tab => tab.key === key);
    setTabs(list => list.filter(tab => tab.key !== key));
    if (active === key) {
      const next = tabs[i + 1] ?? tabs[i - 1];
      if (next) setActive(next.key);
      else hide();
    }
  };
  useNativeBrowser(
    () => { if (selected?.kind !== "browser") browser?.(); },
    () => { if (selected?.kind === "browser") close(selected.key); },
  );
  useEffect(() => {
    const shortcut = (e: KeyboardEvent) => {
      if (chat && e.ctrlKey && !e.altKey && !e.metaKey && e.code === "Backquote" && !document.querySelector("dialog[open]")) {
        e.preventDefault(); toggleTerminal();
      }
    };
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  });
  useLayoutEffect(() => {
    const bar = strip.current;
    if (!bar || !active) return;
    if (selected?.kind === "terminal") {
      recentTerminal.current = active;
      if (selected.detached) setTabs(list => list.map(tab => tab.key === active ? { ...tab, detached: false } : tab));
    }
    const reveal = () => {
      const button = bar.querySelector<HTMLElement>('[aria-selected="true"]')?.parentElement;
      if (!button) return;
      const box = bar.getBoundingClientRect(), item = button.getBoundingClientRect();
      if (item.left < box.left || item.right > box.right) bar.scrollLeft += item.left + (item.width - box.width) / 2 - box.left;
    };
    reveal();
    const resize = new ResizeObserver(reveal);
    resize.observe(bar);
    return () => resize.disconnect();
  }, [active, selected?.kind, selected?.detached, tabs.length]);
  const tabKeys = (event: React.KeyboardEvent, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % tabs.length :
      event.key === "ArrowLeft" ? (index + tabs.length - 1) % tabs.length :
      event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setActive(tabs[next]?.key);
    strip.current?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
  };
  const overlay = narrow || expanded;
  const label = (tab: Tab) => tab.kind === "terminal" ? t("terminal.name", { number: tab.number ?? 1 }) :
    tab.kind === "browser" ? t("nav.browser") : tab.kind === "tasks" ? t("computer.background") :
    tab.kind === "subagent" ? tab.thread.title || t("nav.subagent") :
    tab.kind === "command" ? tab.command.label : tab.kind === "skill" ? tab.name : t("computer.files");
  const resize = (percent: number) => setRatio(Math.min(72, Math.max(28, percent)));
  return <Panel.Provider value={{ status: status.data, failed: status.isError, visible: !!selected, show, hide, toggleTerminal, browser }}>
    <div ref={frame} data-ovo-cobrowser-trigger={browser ? "1" : undefined} className="relative flex min-h-0 min-w-0 flex-1 overflow-hidden">
      <div inert={!!selected && overlay} className="flex min-h-0 min-w-0 flex-1 flex-col">{children}</div>
      {tabs.length > 0 && <aside aria-label={t("panel.tools")} className={cn("min-h-0 min-w-0 flex-col border-l border-border bg-bg",
        selected ? "flex" : "hidden", narrow ? "fixed inset-0 z-[55] pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)]" :
        expanded ? "absolute inset-0 z-40" : "relative shrink-0")}
        style={overlay ? undefined : { width: "clamp(380px, " + ratio + "%, calc(100% - 400px))" }}>
        {!overlay && <div role="separator" tabIndex={0} aria-label={t("panel.resize")} aria-orientation="vertical"
          aria-valuenow={Math.round(ratio)} aria-valuemin={28} aria-valuemax={72}
          className="absolute inset-y-0 -left-1 z-30 w-2 cursor-col-resize touch-none hover:bg-accent/30 focus-visible:bg-accent/30"
          onKeyDown={e => { if (["ArrowLeft", "ArrowRight"].includes(e.key)) { e.preventDefault(); resize(ratio + (e.key === "ArrowLeft" ? 4 : -4)); } }}
          onPointerDown={e => e.currentTarget.setPointerCapture(e.pointerId)}
          onDoubleClick={() => setRatio(48)}
          onPointerMove={e => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId)) return;
            const box = frame.current?.getBoundingClientRect();
            if (box?.width) resize((box.right - e.clientX) * 100 / box.width);
          }} />}
        <div className="relative z-20 flex min-h-12 shrink-0 sm:min-h-14 [@media(max-height:500px)]:min-h-10 items-center gap-1 border-b border-border bg-surface/60 px-2">
          {narrow && <button className={action} onClick={hide} aria-label={t("panel.backToChat")} title={t("panel.backToChat")}><ChevronLeft className="size-4" /></button>}
          <div role="tablist" aria-label={t("panel.tools")} ref={strip} className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
            {tabs.map((tab, index) => {
              const Icon = icons[tab.kind];
              return <div key={tab.key} className={cn("flex shrink-0 items-center gap-1 rounded-lg pr-1 text-xs",
                active === tab.key ? "bg-surface2 text-text" : "text-muted hover:bg-surface2/60")}>
                <button type="button" role="tab" id={"tab-" + tab.key} aria-controls={"content-" + tab.key}
                  onKeyDown={e => tabKeys(e, index)} tabIndex={active === tab.key ? 0 : -1} aria-selected={active === tab.key} onClick={() => select(tab.key)}
                  title={label(tab)} className="flex h-8 max-w-44 cursor-pointer items-center gap-2 pr-1 pl-2">
                  <Icon className="size-3.5 shrink-0" /><span className="truncate">{label(tab)}</span>
                </button>
                <button type="button" aria-label={t("panel.closeTab", { name: label(tab) })} title={t(tab.kind === "terminal" ? "terminal.detach" : "common.close")}
                  className="grid size-5 cursor-pointer place-items-center rounded-md hover:bg-border" onClick={() => close(tab.key)}><X className="size-3" /></button>
              </div>;
            })}
          </div>
          <NewTab tabs={tabs} open={menu} setOpen={setMenu} />
          <div className="ml-auto flex items-center">
            {!narrow && <button className={action} title={t(expanded ? "panel.restore" : "panel.maximize")} aria-label={t(expanded ? "panel.restore" : "panel.maximize")}
              onClick={() => setExpanded(!expanded)}>{expanded ? <Minimize2 className="size-4" /> : <Maximize2 className="size-4" />}</button>}
            {!narrow && <button className={action} aria-label={t("panel.hide")} title={t("panel.hide")} onClick={hide}><PanelRightClose className="size-4" /></button>}
          </div>
        </div>
        {tabs.map(tab => <div key={tab.key} role="tabpanel" id={"content-" + tab.key} aria-labelledby={"tab-" + tab.key} className={cn("min-h-0 min-w-0 flex-1 flex-col", active === tab.key ? "flex" : "hidden")}>
          <Suspense fallback={<PanelLoading />}>
            {tab.kind === "terminal" ? !status.data ? <PanelLoading failed={status.isError} /> :
              status.data.state === "disabled" || !status.data.idleSeconds ? <InlineAlert tone="warning">{t("terminal.disabled")}</InlineAlert> :
              ((selected && !tab.detached) || !tab.session || active === tab.key) && <Shell ref={active === tab.key ? shell : undefined}
                active={active === tab.key} compute={status.data.compute} target={tab.session ?? "new"}
                onEnd={() => close(tab.key)} onReady={id =>
                setTabs(list => list.map(other => other.key === tab.key ? { ...other, session: id, detached: !selected } : other))} />
              : tab.kind === "files" ? <Files userId={userId!} compact active={active === tab.key} /> :
              active !== tab.key ? null : tab.kind === "browser" ? <BrowserSlot covered={menu} /> :
              tab.kind === "tasks" ? <TaskList /> : tab.kind === "subagent" ? <SubagentView thread={tab.thread} /> :
              tab.kind === "command" ? <CommandView command={tab.command} /> : <SkillView id={tab.id} />}
          </Suspense>
        </div>)}
      </aside>}
    </div>
  </Panel.Provider>;
}
