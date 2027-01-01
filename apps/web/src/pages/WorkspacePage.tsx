import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft, ArrowRight, ArrowUp, ArrowRightLeft, ArrowUpDown, ChevronLeft, ChevronRight, FilePlus2, Folder, FolderPlus, FolderSymlink, FolderUp, Grid2X2,
  Home, Link2Off, BookOpen, List, Monitor, Plus, RefreshCw, Search, Share2, Sparkles, Trash2, Upload, Users,
} from "lucide-react";
import { api, ApiError, errorText } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatBytes } from "../lib/format";
import { useComputerPanel } from "../components/computer/ComputerPanel";
import { useI18n } from "../lib/i18n";
import type { FileEntry } from "../lib/types";
import { Badge, Button, EmptyState, InlineAlert, Input, Spinner, cn } from "../components/ui";
import { WorkspaceMiniChat } from "../components/workspace/WorkspaceMiniChat";
import { WorkspaceFileList, type FileAction } from "../components/workspace/WorkspaceFileList";
import { WorkspacePreview } from "../components/workspace/WorkspacePreview";
import { FileDialog, type FileDialogAction } from "../components/workspace/FileDialog";
import {
  DEFAULT_WORKSPACE_SORT, isSharedWorkspace, sortWorkspaceEntries, toggleWorkspaceSort, type WorkspaceSortField,
} from "../components/workspace/workspaceHelpers";

import { OVO, SKILLS_PAGE, homeEntries, inSkills, initialDirectory, protectedName, skillsLink } from "../components/workspace/homePaths";

const home = { id: "", path: "" };
const shared = { id: "shared", path: "" };
type Location = typeof home & { entryPath?: string };

export function WorkspacePage() {
  const { me } = useAuth();
  const route = useLocation();
  return me ? <MyComputer key={me.user.id + (route.state?.explorerKey ?? route.key)} userId={me.user.id} /> : null;
}

function diskSize(bytes: number) {
  const i = Math.min(3, Math.max(0, Math.floor(Math.log2(bytes || 1) / 10)));
  return Number((bytes / 1024 ** i).toFixed(1)) + " " + ["B", "KiB", "MiB", "GiB"][i];
}

function MyComputer({ userId }: { userId: string }) {
  const { t } = useI18n();
  const { status } = useComputerPanel();
  const usage = useQuery({
    queryKey: ["computer", userId, "usage"], queryFn: () => api.computer(true), staleTime: 60_000,
    refetchOnWindowFocus: false, retry: 1,
  });
  const storage = usage.data?.storage;
  return <div className="@container flex h-full min-h-0 flex-col overflow-hidden">
    <header className="flex shrink-0 items-center justify-between gap-3 px-3 py-3 @xl:px-5 @xl:py-4">
      <div className="flex min-w-0 items-center gap-2.5">
        <Monitor className="size-5 shrink-0 text-accent" />
        <h1 className="truncate text-base font-semibold tracking-tight @lg:text-lg">{t("workspace.title")}</h1>
        {status && <span className="hidden @lg:inline"><Badge tone={status.state === "running" || status.state === "warm" ? "accent" : "default"}>
          {t(`computer.state.${status.state}`)}
        </Badge></span>}
      </div>
      {storage ? <div className="w-36 max-w-[50%] @lg:w-56" title={t("computer.diskHint")}>
        <div className="flex justify-between gap-2 text-[11px] text-muted">
          <span className="hidden @lg:inline">{t("computer.disk")}</span>
          <span className="ml-auto whitespace-nowrap tabular-nums">{diskSize(storage.usedBytes)} / {diskSize(storage.limitBytes)}</span>
        </div>
        <div role="meter" aria-label={t("computer.disk")} aria-valuenow={Math.min(storage.usedBytes,storage.limitBytes)} aria-valuemin={0}
          aria-valuemax={storage.limitBytes} className="mt-1.5 h-1 overflow-hidden rounded-full bg-surface3">
          <div style={{ width: Math.min(100, storage.usedBytes / storage.limitBytes * 100) + "%" }}
            className={cn("h-full rounded-full", storage.usedBytes > 0 && "min-w-1", storage.usedBytes > storage.limitBytes * 0.9 ? "bg-warning" : "bg-accent")} />
        </div>
      </div> : usage.isError && <button className="text-xs text-muted hover:text-text" onClick={() => void usage.refetch()}>{t("computer.retryDisk")}</button>}
    </header>
    {storage && !storage.environmentPersistent && status && status.state !== "disabled" &&
      <InlineAlert className="mx-4 mb-2" tone="warning">{t("computer.noHome")}</InlineAlert>}
    <ComputerFiles userId={userId} />
  </div>;
}

const PAGE_SIZE = 200;
const toolButton = "@2xl:w-auto @2xl:gap-1.5 @2xl:px-3 @2xl:text-xs";

export function ComputerFiles({ userId, compact = false, active = true }: { userId: string; compact?: boolean; active?: boolean }) {
  const { t } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const route = useLocation();
  const [params] = useSearchParams();
  const [trail, setTrail] = useState<Location[]>(() => initialDirectory(compact ? null : params.get("path")).map(path => ({ id: "", path })));
  const [cursor, setCursor] = useState(trail.length - 1);
  const location: Location = trail[cursor] ?? home;
  const [treeOpen, setTreeOpen] = useState(true);
  const [wide, setWide] = useState(false);
  const explorer = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!explorer.current || compact) return;
    const observer = new ResizeObserver(([entry]) => setWide((entry?.contentRect.width ?? 0) >= 768));
    observer.observe(explorer.current);
    return () => observer.disconnect();
  }, [compact]);
  const [selected, setSelected] = useState<FileEntry | null>(null);
  const [dialog, setDialog] = useState<FileDialogAction>();
  const [miniOpen, setMini] = useState(false);
  const [grid, setGrid] = useState(false);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const [sort, setSort] = useState(DEFAULT_WORKSPACE_SORT);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const chooser = useRef<HTMLInputElement>(null);
  const locations = useQuery({ queryKey: ["workspaces"], queryFn: api.getWorkspaces, enabled: active, retry: false, refetchInterval: 45_000 });
  const places = locations.data ?? [];
  const mine = places.find(item => item.isDefault);
  const incoming = useMemo(() => places.filter(item => isSharedWorkspace(item, userId) || item.folder), [places, userId]);
  const drives = places.filter(item => !item.isDefault && !item.folder && !isSharedWorkspace(item, userId));
  const isShared = location.id === shared.id;
  const place = location.id ? places.find(item => item.id === location.id) : mine;
  const owns = Boolean(place && !place.folder && place.ownerUserId === userId);
  const hasDrive = owns && place && !place.isDefault;
  const personal = Boolean(place?.isDefault && owns);
  const atOvo = personal && location.path === OVO;
  const skillPath = personal && inSkills(location.path);
  const readOnly = atOvo || !place || Boolean(place.readOnly || place.role === "viewer");
  const canCreateFolder = !readOnly && (owns || Boolean(place?.folder));
  const alias = location.entryPath && location.entryPath === place?.folder?.entryPath ? location.entryPath : null;
  const { path } = location;
  // Skill discovery provisions built-ins on a new account. Let it finish before listing packages.
  const discover = useQuery({
    queryKey: ["skills"], queryFn: api.getSkills, staleTime: 60_000, enabled: active && skillPath, retry: false,
  });
  useEffect(() => {
    // First discovery can install built-ins after the meter has already loaded.
    // Reuse newer readings when the user moves between packages.
    const queryKey = ["computer", userId, "usage"];
    const usage = client.getQueryState(queryKey);
    if (active && usage?.dataUpdatedAt && usage.dataUpdatedAt < discover.dataUpdatedAt && !usage.isInvalidated) {
      void client.invalidateQueries({ queryKey });
    }
  }, [active, client, discover.dataUpdatedAt, userId]);
  const files = useQuery({
    queryKey: ["files", place?.id, path], queryFn: ({ signal }) => api.listFiles(place!.id, path, "", signal),
    enabled: Boolean(place) && active && !(skillPath && discover.isLoading), retry: false, gcTime: place?.folder ? 0 : 60_000,
    refetchInterval: place && !owns ? state => (state.state.data?.length ?? 0) >= 999 ? 60_000 : 20_000 : false,
  });
  const roots = useQuery({
    queryKey: ["files", mine?.id, ""], queryFn: ({ signal }) => api.listFiles(mine!.id, "", "", signal),
    enabled: Boolean(mine) && wide && active && treeOpen, retry: false, staleTime: 60_000,
  });
  const existingLabel = t("computer.stored");
  const folders = useMemo(() => homeEntries(roots.data ?? [], "", existingLabel)
    .filter(file => file.type === "folder"), [roots.data, existingLabel]);
  const entries = useMemo(() => sortWorkspaceEntries(isShared ? incoming.map(p => ({
    name: p.name, path: p.id, folderId: p.id, type: "folder", updatedAt: p.updatedAt,
  })) : personal ? homeEntries(files.data ?? [], path, existingLabel) : files.data ?? [], filter, sort),
  [isShared, incoming, personal, path, existingLabel, files.data, filter, sort]);
  const pages = Math.ceil(entries.length / PAGE_SIZE);
  const currentPage = Math.max(0, Math.min(page, pages - 1));
  const visible = entries.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  useEffect(() => { setPage(0); }, [location, filter, sort]);
  const bytes = entries.reduce((n, file) => n + (file.size ?? 0), 0);
  const resetView = () => {
    // A directory change unmounts the clicked row. Keep navigation keys scoped to this explorer.
    if (active && (document.activeElement === document.body || explorer.current?.contains(document.activeElement))) {
      explorer.current?.focus({ preventScroll: true });
    }
    setSelected(null); setDialog(undefined); setFilter(""); setNotice(""); setError(""); setMini(false);
  };
  // Replace only the managed directory link. Explorer Back/Forward keeps its own
  // history and private filenames never become part of a shareable URL.
  const syncDirectory = (next: Location) => {
    if (compact) return;
    const url = next.id ? "/workspace" : next.path === OVO ? "/workspace?path=~/.ovo"
      : inSkills(next.path) ? skillsLink(next.path.split("/")[1]) : "/workspace";
    if (url === route.pathname + route.search) return;
    navigate(url, { replace: true, state: { explorerKey: route.state?.explorerKey ?? route.key } });
  };
  const travel = (index: number) => {
    const next = trail[index];
    if (!next) return;
    resetView(); syncDirectory(next); setCursor(index);
  };
  const visit = (next: Location) => {
    resetView();
    if (location.id === next.id && location.path === next.path && location.entryPath === next.entryPath) return;
    syncDirectory(next);
    const nextTrail = [...trail.slice(0, cursor + 1), next].slice(-100);
    setTrail(nextTrail); setCursor(nextTrail.length - 1);
  };
  useEffect(() => {
    if (!locations.isSuccess || isShared || !location.id || place) return;
    visit(shared);
    setError(t("computer.accessLost"));
  }, [locations.isSuccess, isShared, place, location.id, t]);
  useEffect(() => {
    if (!files.isError) return;
    setSelected(null); setDialog(undefined);
    if (files.error instanceof ApiError && [403, 404].includes(files.error.status)) {
      void client.invalidateQueries({ queryKey: ["workspaces"] });
    }
  }, [files.error, files.isError, client]);
  const refresh = () => {
    for (const key of ["workspaces", "files", "fileContent", "computer", ...(skillPath ? ["skills"] : [])]) void client.invalidateQueries({ queryKey: [key] });
  };
  const upload = async (list: FileList) => {
    if (!place || readOnly || uploading) return;
    const uploadList = Array.from(list);
    if (!uploadList.length) return;
    setUploading(true); setNotice(""); setError("");
    try {
      let done = 0;
      for (const file of uploadList) {
        const target = path ? path + "/" + file.name : file.name;
        if (personal && protectedName(target)) throw new Error(t("computer.reserved"));
        const existing = files.data?.find(f => f.path === target && f.type === "file");
        if (existing && !window.confirm(t("computer.replaced", { name: file.name }))) continue;
        await api.putFileContent(place.id, target, file, file.type || "application/octet-stream", existing?.etag ?? null);
        done++;
      }
      if (done) setNotice(t("workspace.uploaded"));
    } catch (err) {
      setError(err instanceof ApiError && err.status === 412 ? t("computer.stale") : errorText(err, t("workspace.uploadFailed")));
    } finally { setUploading(false); refresh(); }
  };
  const open = (entry: FileEntry) => {
    if (entry.shortcut === "settings") { navigate("/settings?tab=json"); return; }
    if (entry.folderId) visit({ id: entry.folderId, path: "", entryPath: place?.isDefault ? entry.path : undefined });
    else if (entry.type === "folder") visit({ ...location, path: entry.path });
    else setSelected(entry);
  };
  const act = (type: FileAction, item: FileEntry) => {
    if (item.shortcut) return;
    if (type === "ask") { setSelected(item); setMini(true); return; }
    const target = item.folderId ? places.find(p => p.id === item.folderId) : place;
    if (target) setDialog({ type, place: target, item, path });
  };
  const start = (type: FileDialogAction["type"]) => { if (place) setDialog({ type, place, path }); };
  const sortBy = (field: WorkspaceSortField) => setSort(prev => toggleWorkspaceSort(prev, field));
  const saved = (message: string, created?: FileEntry) => {
    if (dialog?.type === "deleteDrive" || dialog?.type === "transfer") visit(home);
    if (dialog?.type === "delete" && selected?.path === dialog.item?.path) setSelected(null);
    if (created) setSelected(created);
    setDialog(undefined); setError(""); setNotice(message); refresh();
  };
  const breadcrumbs: { label: string; to: Location }[] = [];
  if (!location.id || place?.isDefault || alias) breadcrumbs.push({ label: "~", to: home });
  else if (!owns) breadcrumbs.push({ label: t("computer.shared"), to: shared });
  if (skillPath || alias && inSkills(alias)) breadcrumbs.push({ label: OVO, to: { id: "", path: OVO } });
  if (alias) {
    const parents = alias.split("/").slice(0, -1);
    parents.forEach((label, i) => breadcrumbs.push({ label, to: { id: "", path: parents.slice(0, i + 1).join("/") } }));
  }
  if (place && !place.isDefault) breadcrumbs.push({
    label: alias?.split("/").at(-1) ?? place.name, to: { ...location, path: "" },
  });
  const parts = path.split("/").filter(Boolean);
  parts.forEach((label, i) => breadcrumbs.push({ label, to: { ...location, path: parts.slice(0, i + 1).join("/") } }));
  const current = !location.id || place?.isDefault || alias ? "" : owns ? place?.id : shared.id;
  const choose = (id: string, label: string, icon: ReactNode) => (
    <button type="button" key={id} aria-pressed={current === id} onClick={() => visit({ id, path: "" })}
      className={cn("inline-flex min-w-0 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-[13px] font-medium [&>svg]:shrink-0",
        current === id ? "bg-accent/10 text-accent" : "text-muted hover:bg-surface2 hover:text-text")}>
      {icon}<span className="truncate">{label}</span>
      {id === shared.id && incoming.length > 0 && <span className="text-xs tabular-nums">{incoming.length}</span>}
    </button>
  );
  const iconButton = (text: string, icon: ReactNode, fn: () => void) =>
    <Button type="button" variant="ghost" size="iconSm" aria-label={text} title={text} onClick={fn}>{icon}</Button>;
  const actions = place && <>
    {place.folder && <>
      {iconButton(t(place.folder.entryPath ? "computer.moveLink" : "computer.addLink"), <FolderUp className="size-4" />, () => start("link"))}
      {place.folder.entryPath && iconButton(t("computer.removeLink"), <Link2Off className="size-4" />, () => start("unlink"))}
    </>}
    {hasDrive && <>
      {iconButton(t("workspace.shareWorkspace"), <Share2 className="size-4" />, () => start("shareDrive"))}
      {iconButton(t("transfer.action"), <ArrowRightLeft className="size-4" />, () => start("transfer"))}
      {iconButton(t("workspace.deleteWorkspace"), <Trash2 className="size-4" />, () => start("deleteDrive"))}
    </>}
    {path && owns && !(personal && protectedName(path)) && iconButton(t("computer.share"), <Share2 className="size-4" />,
      () => act("share", { name: parts.at(-1)!, path, type: "folder" }))}
  </>;
  const up = breadcrumbs.at(-2);
  const crumbBar = useRef<HTMLElement>(null);
  useEffect(() => {
    const bar = crumbBar.current;
    if (active && bar) bar.scrollLeft = bar.scrollWidth;
  }, [location, active, place?.name]);
  const locationsNav = <nav inert={compact && Boolean(selected)} aria-label={t("workspace.selectWorkspace")}
    className={cn("no-scrollbar flex min-w-0 shrink-0 gap-1 overflow-x-auto border-b border-border p-2",
      !compact && "@3xl:w-48 @3xl:flex-col @3xl:overflow-y-auto @3xl:border-r @3xl:border-b-0 @3xl:bg-surface/30 @3xl:py-3")}>
    {choose("", t("computer.myFiles"), <Home className="size-4" />)}
    {wide && mine && folders.length > 0 && <div className="hidden @3xl:block">
      <button type="button" aria-expanded={treeOpen} onClick={() => setTreeOpen(!treeOpen)}
        className="flex w-full cursor-pointer items-center gap-1.5 px-2 py-1.5 text-xs text-muted hover:text-text">
        <ChevronRight className={cn("size-3.5", treeOpen && "rotate-90")} />{t("computer.folders")}
      </button>
      {treeOpen && <div className="mb-1 ml-3 border-l border-border pl-1.5">
        {folders.map(file => {
          const linked = Boolean(file.folderId);
          const Icon = linked ? FolderSymlink : Folder;
          const active = linked ? alias === file.path : personal && (path === file.path ||
            path.startsWith(file.path + "/") || (file.shortcut === "ovo" && skillPath));
          return <button key={file.path} type="button" title={file.name} aria-pressed={Boolean(active)}
            className={cn("flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-surface2",
              active ? "bg-surface2 text-text" : "text-muted")}
            onClick={() => visit(linked ? { id: file.folderId!, path: "", entryPath: file.path } : { id: "", path: file.path })}>
            <Icon className={cn("size-4 shrink-0", linked || file.shortcut ? "text-accent" : "fill-amber-400/20 text-amber-500 dark:text-amber-400")} />
            <span className="truncate">{file.name}</span>
          </button>;
        })}
      </div>}
    </div>}
    {choose(shared.id, t("computer.shared"), <Users className="size-4" />)}
    {drives.map(d => choose(d.id, d.name, <Folder className="size-4" />))}
  </nav>;
  return <div ref={explorer} tabIndex={-1} role="region" aria-label={t("computer.files")} className="@container relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    onKeyDown={event => {
      if (!active || !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || dialog || selected) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]")) return;
      if (!["ArrowLeft", "ArrowRight", "ArrowUp"].includes(event.key)) return;
      event.preventDefault();
      if (event.key === "ArrowUp") { if (up) visit(up.to); }
      else travel(cursor + (event.key === "ArrowLeft" ? -1 : 1));
    }}>
    <input type="file" ref={chooser} multiple hidden onChange={e => { if (e.target.files) void upload(e.target.files); e.target.value = ""; }} />
    <div inert={compact && Boolean(selected)} className="flex shrink-0 flex-wrap items-center gap-1 border-y border-border bg-surface/40 px-2 py-2 text-muted @xl:px-4">
      <Button size="iconSm" variant="ghost" aria-label={t("panel.back")} title={t("panel.back") + " (Alt+←)"} aria-keyshortcuts="Alt+ArrowLeft" disabled={!cursor} onClick={() => travel(cursor - 1)}>
        <ArrowLeft className="size-4" />
      </Button>
      <Button size="iconSm" variant="ghost" aria-label={t("computer.forward")} title={t("computer.forward") + " (Alt+→)"} aria-keyshortcuts="Alt+ArrowRight" disabled={cursor === trail.length - 1} onClick={() => travel(cursor + 1)}>
        <ArrowRight className="size-4" />
      </Button>
      <Button size="iconSm" variant="ghost" aria-label={t("computer.up")} title={t("computer.up") + " (Alt+↑)"} aria-keyshortcuts="Alt+ArrowUp" disabled={!up} onClick={() => up && visit(up.to)}>
        <ArrowUp className="size-4" />
      </Button>
      {iconButton(t("workspace.refreshFiles"), <RefreshCw className={cn("size-3.5", files.isFetching && "animate-spin")} />, refresh)}
      <nav key={JSON.stringify(location)} className="no-scrollbar ml-1 flex h-9 min-w-24 flex-1 items-center gap-1 overflow-x-auto rounded-lg border border-border bg-bg px-2 text-[13px]"
        aria-label={t("computer.files")} ref={crumbBar}>
        {breadcrumbs.map(({ label, to }, i) => <span key={i} className="inline-flex shrink-0 items-center gap-1">
          {i > 0 ? <ChevronRight className="size-3.5 text-faint" /> : label === "~" ? <Home className="size-4 text-accent" /> : <Folder className="size-4 text-accent" />}
          <button className={cn("max-w-52 cursor-pointer truncate rounded-md px-1 py-1 hover:bg-surface2", i === breadcrumbs.length - 1 && "font-medium text-text")}
            onClick={() => visit(to)}>{label}</button>
        </span>)}
      </nav>
      <div className="relative w-full @lg:ml-1 @lg:w-[30%] @lg:max-w-72">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted" />
        <Input type="search" value={filter} onChange={e => setFilter(e.target.value)} className="h-9 pl-8 text-xs"
          placeholder={t("workspace.filterPlaceholder")} aria-label={t("workspace.filterPlaceholder")} />
      </div>
    </div>
    <div inert={compact && Boolean(selected)} className="no-scrollbar flex min-w-0 shrink-0 items-center gap-1 overflow-x-auto border-b border-border px-2 py-1.5 text-muted @xl:px-4">
      {place && !readOnly && <>
        {canCreateFolder && <Button variant="ghost" size="iconSm" className={toolButton} title={t("workspace.newFolder")} aria-label={t("workspace.newFolder")} onClick={() => start("newFolder")}>
          <FolderPlus className="size-4 text-accent" /><span className="hidden @2xl:inline">{t("workspace.newFolder")}</span>
        </Button>}
        <Button variant="ghost" size="iconSm" className={toolButton} title={t("computer.newFile")} aria-label={t("computer.newFile")} onClick={() => start("newFile")}>
          <FilePlus2 className="size-4" /><span className="hidden @2xl:inline">{t("computer.newFile")}</span>
        </Button>
        <Button variant="ghost" size="iconSm" className={toolButton} title={t("workspace.upload")} aria-label={t("workspace.upload")} disabled={uploading} onClick={() => chooser.current?.click()}>
          {uploading ? <Spinner className="size-4" /> : <Upload className="size-4" />}<span className="hidden @2xl:inline">{t("workspace.upload")}</span>
        </Button>
      </>}
      {actions}
      {(atOvo || skillPath) && <Link to={SKILLS_PAGE} aria-label={t("panel.manageSkills")} title={t("panel.manageSkills")}
        className="flex shrink-0 items-center gap-2 rounded-lg p-2 text-xs text-accent hover:bg-surface2">
        <BookOpen className="size-4" /><span className={atOvo ? "" : "hidden @md:inline"}>{t("panel.manageSkills")}</span>
      </Link>}
      <span className="ml-auto" />
      {place && !atOvo && !compact && iconButton(t("workspace.askOvo"), <Sparkles className="size-4 text-accent" />, () => setMini(!miniOpen))}
        <label className="relative grid size-8 shrink-0 place-items-center rounded-lg hover:bg-surface2">
          <ArrowUpDown className="size-3.5" />
          <select className="absolute inset-0 w-full cursor-pointer opacity-0" aria-label={t("workspace.sortBy")}
            value={sort.field + "-" + sort.dir} onChange={e => {
              const [field, dir] = e.target.value.split("-");
              setSort({ field: field as WorkspaceSortField, dir: dir === "desc" ? "desc" : "asc" });
            }}>
            {(["name", "modified", "size"] as const).flatMap((key, i) => ["asc", "desc"].map(dir => (
              <option key={key + dir} value={key + "-" + dir}>
                {[t("workspace.sortName"), t("workspace.modified"), t("workspace.size")][i]} {dir === "asc" ? "↑" : "↓"}
              </option>
            )))}
          </select>
        </label>
        {iconButton(t(grid ? "workspace.viewList" : "workspace.viewGrid"), grid ? <List className="size-4" /> : <Grid2X2 className="size-4" />,
          () => setGrid(!grid))}
    </div>
    <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col", !compact && "@3xl:flex-row")}>
      {locationsNav}
      <div inert={compact && Boolean(selected)} className="@container/list relative flex min-h-0 min-w-0 flex-1 flex-col"
        onDragOver={e => { e.preventDefault(); if (!readOnly) setDragging(true); }}
        onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false); }}
        onDrop={e => { e.preventDefault(); setDragging(false); void upload(e.dataTransfer.files); }}>
      {place && !owns && <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface/60 px-4 py-2 text-xs text-muted">
        <FolderSymlink className="size-4 text-accent" />{t("computer.sharedOwner", { name: place.ownerName ?? t("workspace.shared") })}
        <Badge tone={readOnly ? "warning" : "accent"}>{readOnly ? t("workspace.readOnly") : t("computer.canEdit")}</Badge>
        {place.folder && <button className="ml-auto cursor-pointer text-accent hover:underline" onClick={() => start("link")}>
          {place.folder.entryPath ? t("computer.moveLink") : t("computer.addLink")}
        </button>}
      </div>}
      {skillPath && discover.isError && <div className="px-4 pt-3">
        <InlineAlert tone="warning">{t("computer.discoveryFailed")}{" "}
          <button type="button" className="underline" onClick={refresh}>{t("common.retry")}</button>
        </InlineAlert>
      </div>}
      {(error || notice) && <div className="px-4 pt-3">
        <InlineAlert tone={error ? "error" : "success"}>{error || notice}</InlineAlert>
      </div>}
      <div className="min-h-0 flex-1 overflow-auto" key={JSON.stringify([location.id, path, currentPage, sort.field, sort.dir])}>
        {locations.isLoading || (skillPath && discover.isLoading) || (place && files.isLoading) ? <div className="grid h-full place-items-center"><Spinner /></div>
          : locations.isError || files.isError || (!place && !isShared) ? <div className="p-5"><InlineAlert tone="error">
            {t("workspace.fileLoadError")} <button type="button" className="underline" onClick={refresh}>{t("common.retry")}</button>
          </InlineAlert></div>
          : !entries.length ? <EmptyState className="m-4 sm:m-6" icon={isShared ? <Users /> : <Folder />}
            title={filter ? t("computer.noMatches") : isShared ? t("computer.emptyShared") : t("workspace.empty")}
            description={filter || (readOnly && !isShared) ? undefined : isShared ? t("computer.emptySharedHint") : t("workspace.emptyHint")}
            action={filter ? <Button size="sm" onClick={() => setFilter("")}>{t("workspace.clearFilter")}</Button> :
              canCreateFolder && <Button size="sm" onClick={() => start("newFolder")}><Plus className="size-4" />{t("workspace.newFolder")}</Button>} />
          : <WorkspaceFileList key={place?.id} place={place} readOnly={readOnly} places={places} entries={visible} owns={owns} grid={grid} selectedPath={selected?.path}
            canAsk={!compact} sort={sort} onSort={sortBy} onOpen={open} onAction={act} />}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-4 border-t border-border px-4 py-2.5 text-xs text-faint">
        <span>{t(entries.length === 1 ? "workspace.singleItem" : "workspace.itemsSummary", { count: entries.length })}{bytes > 0 && " · " + formatBytes(bytes)}</span>
        {pages > 1 ? <nav aria-label={t("computer.filePages")} className="flex shrink-0 items-center gap-1">
          <Button size="iconSm" variant="ghost" aria-label={t("computer.pageBack")} disabled={!currentPage}
            onClick={() => setPage(currentPage - 1)}><ChevronLeft className="size-4" /></Button>
          <span aria-live="polite" className="tabular-nums text-muted">{currentPage + 1} / {pages}</span>
          <Button size="iconSm" variant="ghost" aria-label={t("computer.pageNext")} disabled={currentPage + 1 >= pages}
            onClick={() => setPage(currentPage + 1)}><ChevronRight className="size-4" /></Button>
        </nav> : null}
      </div>
      {dragging && <div className="pointer-events-none absolute inset-2 grid place-items-center rounded-xl border-2 border-dashed border-accent bg-surface/90 text-sm text-accent">
        {t("workspace.dropHere")}
      </div>}
    </div>
    {selected && place && !miniOpen && <WorkspacePreview key={place.id + "/" + selected.path} file={selected} workspaceId={place.id} personal={personal}
      readOnly={readOnly} onClose={() => setSelected(null)} onDelete={entry => act("delete", entry)}
      compact={compact} onAskOvo={compact ? undefined : entry => act("ask", entry)} deleting={false} escapeDisabled={!active || Boolean(dialog)} />}
    {!compact && !atOvo && place && <WorkspaceMiniChat key={place.id} workspace={place} activeFile={selected} collapsed={!miniOpen} onToggle={() => setMini(!miniOpen)} />}
    </div>
    {dialog && <FileDialog action={dialog} onClose={() => setDialog(undefined)} onSaved={saved} />}
  </div>;
}
