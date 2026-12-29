import { useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  Download,
  Eye,
  FileCode,
  FileText,
  Folder,
  FolderOpen,
  Image as ImageIcon,
  MoreVertical,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { api } from "../../lib/api";
import { formatBytes, formatDateTime, isImageName } from "../../lib/format";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import type { FileEntry } from "../../lib/types";
import { cn } from "../ui";
import type { WorkspaceSortField, WorkspaceSortState } from "./workspaceHelpers";

function isCodeName(name: string): boolean {
  return /\.(ts|tsx|js|jsx|json|md|css|html|py|go|rs|sh|yml|yaml|toml|sql)$/i.test(name);
}

function EntryActionMenu({
  entry,
  workspaceId,
  readOnly,
  openUp,
  onOpen,
  onAskOvo,
  onRequestDelete,
}: {
  entry: FileEntry;
  workspaceId: string | null;
  readOnly: boolean;
  openUp?: boolean;
  onOpen: () => void;
  onAskOvo?: (entry: FileEntry) => void;
  onRequestDelete?: (entry: FileEntry) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const menuRef = useClickOutside<HTMLDivElement>(() => setOpen(false), open);
  const isFolder = entry.type === "folder";
  const downloadUrl =
    !isFolder && workspaceId ? api.getFileRawUrl(workspaceId, entry.path, true) : null;

  return (
    <div ref={menuRef} className="relative shrink-0 md:hidden">
      <button
        type="button"
        onClick={(event) => {
          event.stopPropagation();
          setOpen((prev) => !prev);
        }}
        aria-label={t("workspace.moreActions")}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex h-9 w-9 cursor-pointer items-center justify-center rounded-full text-muted transition-colors hover:bg-surface2 hover:text-text focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none"
      >
        <MoreVertical className="h-4 w-4" />
      </button>

      {open ? (
        <div
          role="menu"
          className={cn(
            "animate-fade-up absolute right-0 z-30 min-w-[168px] overflow-hidden rounded-xl border border-border bg-surface py-1 shadow-xl shadow-black/30",
            openUp ? "bottom-full mb-1" : "top-full mt-1",
          )}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setOpen(false);
              onOpen();
            }}
            className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left text-xs text-text transition-colors hover:bg-surface2"
          >
            {isFolder ? (
              <FolderOpen className="h-4 w-4 text-accent" />
            ) : (
              <Eye className="h-4 w-4 text-muted" />
            )}
            <span>{isFolder ? t("workspace.openFolder") : t("workspace.previewFile")}</span>
          </button>

          {downloadUrl ? (
            <a
              href={downloadUrl}
              role="menuitem"
              onClick={() => setOpen(false)}
              className="flex w-full items-center gap-2.5 px-3 py-2.5 text-left text-xs text-text transition-colors hover:bg-surface2"
            >
              <Download className="h-4 w-4 text-muted" />
              <span>{t("workspace.downloadFile")}</span>
            </a>
          ) : null}

          {!isFolder && onAskOvo ? (
            <button
              type="button"
              role="menuitem"
              onClick={() => {
                setOpen(false);
                onAskOvo(entry);
              }}
              className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left text-xs text-text transition-colors hover:bg-surface2"
            >
              <Sparkles className="h-4 w-4 text-accent" />
              <span>{t("workspace.askOvo")}</span>
            </button>
          ) : null}

          {!isFolder && !readOnly && onRequestDelete ? (
            <>
              <div className="my-1 border-t border-border/70" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setOpen(false);
                  onRequestDelete(entry);
                }}
                className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left text-xs text-danger transition-colors hover:bg-danger/10"
              >
                <Trash2 className="h-4 w-4" />
                <span>{t("workspace.deleteFile")}</span>
              </button>
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SortHeaderButton({
  label,
  field,
  sort,
  onToggleSort,
  align = "left",
}: {
  label: string;
  field: WorkspaceSortField;
  sort: WorkspaceSortState;
  onToggleSort: (field: WorkspaceSortField) => void;
  align?: "left" | "right";
}) {
  const active = sort.field === field;
  return (
    <button
      type="button"
      onClick={() => onToggleSort(field)}
      className={cn(
        "inline-flex cursor-pointer items-center gap-1 text-[10px] font-semibold tracking-wider uppercase transition-colors hover:text-text",
        align === "right" && "justify-end",
        active ? "text-text" : "text-faint",
      )}
    >
      <span>{label}</span>
      {active ? (
        sort.dir === "asc" ? (
          <ArrowUp className="h-3 w-3 text-accent" />
        ) : (
          <ArrowDown className="h-3 w-3 text-accent" />
        )
      ) : null}
    </button>
  );
}

export function WorkspaceFileList({
  workspaceId,
  entries,
  selectedPath,
  onOpenFolder,
  onSelectFile,
  onAskOvo,
  onRequestDelete,
  readOnly,
  confirmPath,
  setConfirmPath,
  onDelete,
  busyPath,
  sort,
  onToggleSort,
  viewMode = "list",
}: {
  workspaceId?: string | null;
  entries: FileEntry[];
  selectedPath?: string;
  onOpenFolder: (entry: FileEntry) => void;
  onSelectFile: (entry: FileEntry) => void;
  onAskOvo?: (entry: FileEntry) => void;
  onRequestDelete?: (entry: FileEntry) => void;
  readOnly: boolean;
  confirmPath: string | null;
  setConfirmPath: (path: string | null) => void;
  onDelete: (entry: FileEntry) => void;
  busyPath: string | null;
  sort?: WorkspaceSortState;
  onToggleSort?: (field: WorkspaceSortField) => void;
  viewMode?: "list" | "grid";
}) {
  const { t, lang } = useI18n();
  const tz = null;

  return (
    <div
      className={cn(
        viewMode === "grid"
          ? "grid grid-cols-2 gap-2 md:block md:space-y-0.5"
          : "divide-y divide-border/60 md:divide-y-0 md:space-y-0.5",
      )}
    >
      <div className="hidden items-center gap-3 px-3 pb-1.5 md:flex">
        <div className="min-w-0 flex-1">
          {sort && onToggleSort ? (
            <SortHeaderButton
              label={t("common.name")}
              field="name"
              sort={sort}
              onToggleSort={onToggleSort}
            />
          ) : (
            <span className="text-[10px] font-semibold tracking-wider text-faint uppercase">
              {t("common.name")}
            </span>
          )}
        </div>
        <div className="flex w-28 justify-end">
          {sort && onToggleSort ? (
            <SortHeaderButton
              label={t("workspace.modified")}
              field="modified"
              sort={sort}
              onToggleSort={onToggleSort}
              align="right"
            />
          ) : (
            <span className="text-[10px] font-semibold tracking-wider text-faint uppercase">
              {t("workspace.modified")}
            </span>
          )}
        </div>
        <div className="flex w-16 justify-end">
          {sort && onToggleSort ? (
            <SortHeaderButton
              label={t("workspace.size")}
              field="size"
              sort={sort}
              onToggleSort={onToggleSort}
              align="right"
            />
          ) : (
            <span className="text-[10px] font-semibold tracking-wider text-faint uppercase">
              {t("workspace.size")}
            </span>
          )}
        </div>
        <span className="w-16" />
      </div>

      {entries.map((entry, idx) => {
        const isFolder = entry.type === "folder";
        const selected = selectedPath === entry.path;
        const formattedDate = formatDateTime(entry.updatedAt, tz, lang);
        const formattedSize = isFolder ? "" : formatBytes(entry.size);
        const mobileMeta = [formattedDate, formattedSize].filter(Boolean).join(" · ");
        const openUp = entries.length >= 3 && idx >= entries.length - 2;
        const openEntry = () => {
          if (isFolder) onOpenFolder(entry);
          else onSelectFile(entry);
        };

        const fileIcon = isFolder ? (
          <Folder className="h-4.5 w-4.5 fill-current md:h-4 md:w-4" />
        ) : isImageName(entry.name) ? (
          <ImageIcon className="h-4.5 w-4.5 md:h-4 md:w-4" />
        ) : isCodeName(entry.name) ? (
          <FileCode className="h-4.5 w-4.5 md:h-4 md:w-4" />
        ) : (
          <FileText className="h-4.5 w-4.5 md:h-4 md:w-4" />
        );

        return (
          <div
            key={entry.path}
            className={cn(
              "group transition-colors",
              viewMode === "grid"
                ? "relative flex min-w-0 flex-col rounded-xl border border-border bg-surface p-2.5 md:flex-row md:items-center md:gap-3 md:border-transparent md:bg-transparent md:px-3 md:py-2.5"
                : "flex min-h-[56px] items-center gap-2 rounded-none px-2.5 py-2 md:min-h-0 md:gap-3 md:rounded-xl md:border md:border-transparent md:px-3 md:py-2.5",
              selected
                ? "bg-accent/10 md:border-accent/25"
                : "hover:bg-surface2/50 active:bg-surface2/70 md:hover:border-border",
            )}
          >
            {viewMode === "grid" ? (
              <div className="mb-2 flex items-start justify-between gap-1 md:hidden">
                <button
                  type="button"
                  onClick={openEntry}
                  aria-label={entry.name}
                  className={cn(
                    "flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-xl border",
                    isFolder
                      ? "border-accent/20 bg-accent/10 text-accent"
                      : "border-border bg-surface2 text-muted",
                  )}
                >
                  {fileIcon}
                </button>
                <EntryActionMenu
                  entry={entry}
                  workspaceId={workspaceId ?? null}
                  readOnly={readOnly}
                  openUp={openUp}
                  onOpen={openEntry}
                  onAskOvo={onAskOvo}
                  onRequestDelete={onRequestDelete ?? ((target) => setConfirmPath(target.path))}
                />
              </div>
            ) : null}

            <button
              type="button"
              onClick={openEntry}
              className={cn(
                "flex min-w-0 flex-1 cursor-pointer text-left focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none",
                viewMode === "grid"
                  ? "flex-col items-start gap-0.5 md:flex-row md:items-center md:gap-3"
                  : "items-center gap-3",
              )}
            >
              <span
                className={cn(
                  "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border md:h-8 md:w-8",
                  viewMode === "grid" && "hidden md:flex",
                  isFolder
                    ? "border-accent/20 bg-accent/10 text-accent"
                    : "border-border bg-surface2 text-muted",
                )}
              >
                {fileIcon}
              </span>
              <span className="min-w-0 w-full flex-1">
                <span className="block truncate text-sm font-medium text-text">
                  {entry.name}
                </span>
                <span className="block truncate text-xs text-faint md:hidden">
                  {mobileMeta || "—"}
                </span>
              </span>
            </button>

            <span className="hidden w-28 shrink-0 text-right text-[11px] text-faint md:block">
              {formattedDate}
            </span>
            <span className="hidden w-16 shrink-0 text-right font-mono text-[11px] text-faint md:block">
              {isFolder ? "—" : formattedSize}
            </span>

            {/* Mobile ⋮ overflow action menu (list mode) */}
            {viewMode === "list" ? (
              <EntryActionMenu
                entry={entry}
                workspaceId={workspaceId ?? null}
                readOnly={readOnly}
                openUp={openUp}
                onOpen={openEntry}
                onAskOvo={onAskOvo}
                onRequestDelete={onRequestDelete ?? ((target) => setConfirmPath(target.path))}
              />
            ) : null}

            {/* Desktop inline delete confirmation */}
            <span className="hidden w-16 shrink-0 items-center justify-end md:flex">
              {!isFolder && !readOnly ? (
                confirmPath === entry.path ? (
                  <span className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => onDelete(entry)}
                      disabled={busyPath === entry.path}
                      className="cursor-pointer rounded-md bg-danger/15 px-1.5 py-1 text-[10px] font-medium text-danger hover:bg-danger/25"
                    >
                      {busyPath === entry.path ? "…" : t("common.confirm")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setConfirmPath(null)}
                      aria-label={t("common.cancel")}
                      className="cursor-pointer rounded-md p-1 text-faint hover:text-text"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </span>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmPath(entry.path)}
                    title={t("workspace.deleteFile")}
                    aria-label={t("workspace.deleteFile")}
                    className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-danger/10 hover:text-danger focus:opacity-100"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                )
              ) : null}
            </span>
          </div>
        );
      })}
    </div>
  );
}
