import {
  FileCode,
  FileText,
  Folder,
  Image as ImageIcon,
  Trash2,
  X,
} from "lucide-react";
import { formatBytes, formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { FileEntry } from "../../lib/types";
import { cn } from "../ui";

function isImageName(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name);
}

function isCodeName(name: string): boolean {
  return /\.(ts|tsx|js|jsx|json|md|css|html|py|go|rs|sh|yml|yaml|toml|sql)$/i.test(name);
}

export function WorkspaceFileList({
  entries,
  selectedPath,
  onOpenFolder,
  onSelectFile,
  readOnly,
  confirmPath,
  setConfirmPath,
  onDelete,
  busyPath,
}: {
  entries: FileEntry[];
  selectedPath?: string;
  onOpenFolder: (entry: FileEntry) => void;
  onSelectFile: (entry: FileEntry) => void;
  readOnly: boolean;
  confirmPath: string | null;
  setConfirmPath: (path: string | null) => void;
  onDelete: (entry: FileEntry) => void;
  busyPath: string | null;
}) {
  const { t, lang } = useI18n();
  const tz = null;

  return (
    <div className="space-y-0.5">
      <div className="hidden items-center gap-3 px-3 pb-1 text-[10px] font-semibold tracking-wider text-faint uppercase sm:flex">
        <span className="flex-1">{t("common.name")}</span>
        <span className="w-28 text-right">{t("workspace.modified")}</span>
        <span className="w-16 text-right">{t("workspace.size")}</span>
        <span className="w-16" />
      </div>
      {entries.map((entry) => {
        const isFolder = entry.type === "folder";
        const selected = selectedPath === entry.path;
        return (
          <div
            key={entry.path}
            className={cn(
              "group flex items-center gap-3 rounded-xl border border-transparent px-3 py-2.5 transition-colors",
              selected
                ? "border-accent/25 bg-accent/10"
                : "hover:border-border hover:bg-surface2/50",
            )}
          >
            <button
              type="button"
              onClick={() => {
                if (isFolder) onOpenFolder(entry);
                else onSelectFile(entry);
              }}
              className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
            >
              <span
                className={cn(
                  "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border",
                  isFolder
                    ? "border-accent/20 bg-accent/10 text-accent"
                    : "border-border bg-surface2 text-muted",
                )}
              >
                {isFolder ? (
                  <Folder className="h-4 w-4 fill-current" />
                ) : isImageName(entry.name) ? (
                  <ImageIcon className="h-4 w-4" />
                ) : isCodeName(entry.name) ? (
                  <FileCode className="h-4 w-4" />
                ) : (
                  <FileText className="h-4 w-4" />
                )}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-text">
                  {entry.name}
                </span>
                <span className="block truncate text-[11px] text-faint sm:hidden">
                  {formatDateTime(entry.updatedAt, tz, lang)}
                </span>
              </span>
            </button>
            <span className="hidden w-28 shrink-0 text-right text-[11px] text-faint sm:block">
              {formatDateTime(entry.updatedAt, tz, lang)}
            </span>
            <span className="hidden w-16 shrink-0 text-right font-mono text-[11px] text-faint sm:block">
              {isFolder ? "—" : formatBytes(entry.size)}
            </span>
            <span className="flex w-16 shrink-0 items-center justify-end">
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
