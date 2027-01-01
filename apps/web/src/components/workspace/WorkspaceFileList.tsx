import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import {
  ArrowDown, ArrowUp, Download, FileJson, Ellipsis, FileCode, FileText, FileSpreadsheet, FileArchive, FileImage, FileType, Folder, FolderOpen, FolderSymlink,
  FolderUp, Link2Off, Pencil, Share2, Sparkles, Trash2,
} from "lucide-react";
import { api } from "../../lib/api";
import { formatBytes, formatDateTime, isImageName } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { FileEntry, Workspace } from "../../lib/types";
import { cn } from "../ui";
import type { WorkspaceSortField, WorkspaceSortState } from "./workspaceHelpers";

function fileIcon(name: string) {
  if (isImageName(name)) return [FileImage, "text-violet-400"] as const;
  if (/\.(xlsx?|ods|csv|tsv)$/i.test(name)) return [FileSpreadsheet, "text-emerald-500"] as const;
  if (/\.pdf$/i.test(name)) return [FileType, "text-rose-400"] as const;
  if (/\.(docx?|odt)$/i.test(name)) return [FileText, "text-blue-400"] as const;
  if (/\.(zip|gz|tar|bz2|xz|7z|zst)$/i.test(name)) return [FileArchive, "text-orange-400"] as const;
  if (/\.(tsx?|jsx?|json|html|css|sh|rs|go|py|toml|yaml)$/i.test(name)) return [FileCode, "text-sky-400"] as const;
  return [FileText, "text-muted"] as const;
}

export type FileAction = "ask" | "share" | "move" | "delete" | "link" | "unlink";
interface Props {
  place?: Workspace;
  places: Workspace[];
  entries: FileEntry[];
  selectedPath?: string;
  owns: boolean;
  canAsk?: boolean;
  readOnly?: boolean;
  grid: boolean;
  sort: WorkspaceSortState;
  onSort: (field: WorkspaceSortField) => void;
  onOpen: (entry: FileEntry) => void;
  onAction: (action: FileAction, entry: FileEntry) => void;
}

interface MenuPosition { x: number; y: number; entry: FileEntry }

function EntryMenu({ menu, close, children }: { menu: MenuPosition; close: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.left = Math.max(8, Math.min(menu.x, innerWidth - el.offsetWidth - 8)) + "px";
    el.style.top = Math.max(8, Math.min(menu.y, innerHeight - el.offsetHeight - 8)) + "px";
    el.querySelector<HTMLElement>('[role="menuitem"]')?.focus({ preventScroll: true });
    const outside = (e: Event) => { if (!el.contains(e.target as Node)) close(); };
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "Escape" || e.key === "Tab") { close(); return; }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      e.preventDefault();
      const links = Array.from(el.querySelectorAll<HTMLElement>('[role="menuitem"]'));
      const i = links.indexOf(document.activeElement as HTMLElement);
      links[(i + (e.key === "ArrowDown" ? 1 : -1) + links.length) % links.length]?.focus();
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keydown);
    document.addEventListener("scroll", outside, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", keydown);
      document.removeEventListener("scroll", outside, true);
      window.removeEventListener("resize", close);
    };
  }, [menu, close]);
  return createPortal(
    <div ref={ref} role="menu" aria-label={t("workspace.moreActions")}
      className="fixed z-[70] max-h-[90dvh] w-56 max-w-[90vw] overflow-y-auto rounded-xl border border-border-strong bg-surface p-1.5 text-sm shadow-xl"
      style={{ top: menu.y, left: menu.x }} onClick={close}>
      <div className="truncate border-b border-border px-2.5 py-2 text-xs text-muted">{menu.entry.name}</div>
      {children}
    </div>, document.body,
  );
}

export function WorkspaceFileList({ place, places, entries, selectedPath, owns, canAsk = true, readOnly = Boolean(place?.readOnly || place?.role === "viewer"), grid, onOpen, onAction, sort, onSort }: Props) {
  const { t, lang } = useI18n();
  const [menu, setMenu] = useState<MenuPosition>();
  const close = () => setMenu(undefined);
  const entry = menu?.entry;
  const linked = entry?.folderId ? places.find(p => p.id === entry.folderId) : undefined;
  const folder = entry?.type === "folder";
  const item = "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-surface2 focus-visible:bg-surface2 [&>svg]:size-4";
  const action = (key: FileAction, label: string, icon: ReactNode) => (
    <button type="button" role="menuitem" className={cn(item, key === "delete" && "text-danger")} onClick={() => entry && onAction(key, entry)}>
      {icon}{label}
    </button>
  );
  return <>
    {!grid && <div className="sticky top-0 z-10 hidden items-center gap-4 border-b border-border bg-bg py-2 pr-16 pl-5 text-xs text-faint @lg/list:flex">
      {(["name", "modified", "size"] as const).map((id, i) => (
        <button key={id} type="button" className={cn("flex items-center gap-1 hover:text-text",
          i === 0 ? "flex-1" : i === 1 ? "w-36" : "w-20 justify-end", sort.field === id && "text-muted")}
          onClick={() => onSort(id)}>
          {[t("workspace.sortName"), t("workspace.modified"), t("workspace.size")][i]}
          {sort.field === id && (sort.dir === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />)}
        </button>
      ))}
    </div>}
    <ul className={grid ? "grid grid-cols-[repeat(auto-fill,minmax(min(146px,100%),1fr))] gap-3 p-3 @lg/list:p-5" : "divide-y divide-border/55"}>
      {entries.map(file => {
        const shared = file.folderId && places.find(p => p.id === file.folderId);
        const isFolder = file.type === "folder";
        const [Icon, tone] = file.shortcut === "settings" ? [FileJson, "text-accent"] as const :
          file.shortcut ? [Folder, "fill-accent/15 text-accent"] as const : file.folderId ? [FolderSymlink, "text-accent"] as const :
          isFolder ? [Folder, "fill-amber-400/20 text-amber-500 dark:text-amber-400"] as const : fileIcon(file.name);
        const modified = file.updatedAt ? formatDateTime(file.updatedAt, null, lang) : "";
        const detail = shared ? [shared.ownerName, shared.readOnly ? t("workspace.readOnly") : t("computer.canEdit")].filter(Boolean).join(" · ")
          : [modified, isFolder || file.shortcut ? "" : formatBytes(file.size)].filter(Boolean).join(" · ");
        const active = (!file.shortcut && file.path === selectedPath) || file === entry;
        return <li key={file.shortcut ? "shortcut:" + file.shortcut : "file:" + file.path} className={cn("group relative min-w-0 hover:bg-surface2/60 focus-within:bg-surface2/60",
          grid && "rounded-xl border border-border bg-surface", active && "bg-accent/10")}
          onContextMenu={e => { e.preventDefault(); setMenu({ entry: file, x: e.clientX, y: e.clientY }); }}>
          <button type="button" onClick={() => onOpen(file)} title={file.name}
            className={cn("flex w-full min-w-0 items-center gap-3 text-left text-sm",
              grid ? "flex-col rounded-xl px-3 pt-7 pb-3" : "py-3 pr-16 pl-4 @lg/list:gap-4 @lg/list:pl-5")}>
            <span className={cn("flex min-w-0 flex-1 items-center gap-3", grid && "w-full flex-col text-center")}>
              <Icon className={cn("shrink-0", grid ? "size-9" : "size-5", tone)} />
              <span className="min-w-0 flex-1 max-w-full">
                <span className="block truncate">{file.name}</span>
                {detail && <span className={cn("mt-1 block truncate text-xs text-muted", !grid && !shared && "@lg/list:hidden")}>{detail}</span>}
              </span>
            </span>
            {!grid && <>
              <span className="hidden w-36 shrink-0 truncate text-xs text-muted @lg/list:block">{modified || "—"}</span>
              <span className="hidden w-20 shrink-0 text-right text-xs text-muted tabular-nums @lg/list:block">{isFolder || file.shortcut ? "—" : formatBytes(file.size)}</span>
            </>}
          </button>
          <button type="button" aria-label={t("workspace.moreActions") + " · " + file.name} aria-haspopup="menu"
            aria-expanded={entry === file} className={cn("absolute grid size-8 place-items-center rounded-lg text-muted hover:bg-surface3 hover:text-text",
              grid ? "top-1 right-1" : "top-1/2 right-3 -translate-y-1/2")}
            onClick={e => { const box = e.currentTarget.getBoundingClientRect(); setMenu({ entry: file, x: box.right - 224, y: box.bottom }); }}>
            <Ellipsis className="size-4" />
          </button>
        </li>;
      })}
    </ul>
    {menu && entry && <EntryMenu menu={menu} close={close}>
      <button role="menuitem" className={item} onClick={() => onOpen(entry)}>
        {folder ? <FolderOpen /> : <FileText />}{folder ? t("workspace.openFolder") : entry.shortcut === "settings" ? t("computer.openSettings") : t("workspace.previewFile")}
      </button>
      {folder && !readOnly && !entry.shortcut && !entry.folderId && owns && <>
        {action("share", t("computer.share"), <Share2 />)}
        {action("move", t("computer.move"), <Pencil />)}
        {action("delete", t("computer.deleteFolder"), <Trash2 />)}
      </>}
      {linked?.folder && <>
        {action("link", linked.folder.entryPath ? t("computer.moveLink") : t("computer.addLink"), <FolderUp />)}
        {linked.folder.entryPath && action("unlink", t("computer.removeLink"), <Link2Off />)}
      </>}
      {!folder && !entry.shortcut && place && <>
        {canAsk && action("ask", t("workspace.askOvo"), <Sparkles />)}
        <a role="menuitem" className={item} href={api.getFileRawUrl(place.id, entry.path, true)}><Download />{t("workspace.downloadFile")}</a>
        {!readOnly && action("delete", t("workspace.deleteFile"), <Trash2 />)}
      </>}
    </EntryMenu>}
  </>;
}
