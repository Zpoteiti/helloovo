import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Download, ExternalLink, FileText, Image as ImageIcon, Sparkles, Trash2, X } from "lucide-react";
import { api } from "../../lib/api";
import { formatBytes, formatDateTime, isImageName } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { FileEntry } from "../../lib/types";
import { Button, CopyButton, InlineAlert, Spinner } from "../ui";

const INLINE_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

function getExtLower(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

export function WorkspacePreview({
  workspaceId,
  file,
  readOnly,
  onClose,
  onDelete,
  onAskOvo,
  deleting,
  escapeDisabled = false,
}: {
  workspaceId: string;
  file: FileEntry;
  readOnly: boolean;
  onClose: () => void;
  onDelete: (entry: FileEntry) => void;
  onAskOvo?: (entry: FileEntry) => void;
  deleting: boolean;
  escapeDisabled?: boolean;
}) {
  const { t, lang } = useI18n();
  const [confirm, setConfirm] = useState(false);

  useEffect(() => {
    if (escapeDisabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [escapeDisabled, onClose]);
  const ext = getExtLower(file.name);
  const isInlineImage = INLINE_IMAGE_EXTS.has(ext);
  const isPdf = ext === "pdf";
  const rawUrl = api.getFileRawUrl(workspaceId, file.path);
  const downloadUrl = api.getFileRawUrl(workspaceId, file.path, true);
  const previewQuery = useQuery({
    queryKey: ["fileContent", workspaceId, file.path],
    queryFn: ({ signal }) => api.getFileContent(workspaceId, file.path, signal),
    enabled: !isInlineImage && !isPdf,
    retry: false,
  });

  const previewBinary = Boolean(
    previewQuery.data &&
      (previewQuery.data.binary ||
        previewQuery.data.mimeType?.startsWith("image/") ||
        previewQuery.data.mimeType?.startsWith("audio/") ||
        previewQuery.data.mimeType?.startsWith("video/") ||
        previewQuery.data.mimeType === "application/pdf" ||
        previewQuery.data.content.includes("\u0000")),
  );

  return (
    <aside
      aria-label={file.name}
      className="fixed inset-0 z-40 flex flex-col bg-surface pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] md:static md:inset-auto md:z-auto md:w-[340px] md:shrink-0 md:border-l md:border-border md:pt-0 md:pb-0 xl:w-[420px]"
    >
      <div className="flex items-start gap-2.5 border-b border-border px-4 py-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-accent">
          {isImageName(file.name) ? (
            <ImageIcon className="h-4 w-4" />
          ) : (
            <FileText className="h-4 w-4" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-text">{file.name}</p>
          <p className="truncate font-mono text-[10px] text-faint">{file.path}</p>
        </div>
        {!isInlineImage && !isPdf && !previewBinary && previewQuery.data?.content ? (
          <CopyButton text={previewQuery.data.content} />
        ) : null}
        {isInlineImage || isPdf ? (
          <a
            href={rawUrl}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted transition hover:bg-surface2 hover:text-text"
            title={t("workspace.openNewTab")}
          >
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
        ) : null}
        <a
          href={downloadUrl}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-muted transition hover:bg-surface2 hover:text-text"
          title={t("workspace.downloadFile")}
        >
          <Download className="h-3.5 w-3.5" />
        </a>
        {onAskOvo ? (
          <Button
            variant="ghost"
            size="iconSm"
            onClick={() => onAskOvo(file)}
            title={t("workspace.askOvo")}
            aria-label={t("workspace.askOvo")}
          >
            <Sparkles className="h-3.5 w-3.5 text-accent" />
          </Button>
        ) : null}
        {!readOnly ? (
          confirm ? (
            <Button
              variant="danger"
              size="iconSm"
              onClick={() => {
                onDelete(file);
                setConfirm(false);
              }}
              disabled={deleting}
              title={t("common.confirm")}
            >
              {deleting ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="iconSm"
              onClick={() => setConfirm(true)}
              title={t("workspace.deleteFile")}
            >
              <Trash2 className="h-3.5 w-3.5" />
            </Button>
          )
        ) : null}
        <Button
          variant="ghost"
          size="iconSm"
          onClick={onClose}
          title={t("workspace.closePreview")}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>
      <div className="flex items-center gap-3 border-b border-border/70 px-4 py-2 text-[11px] text-faint">
        <span>
          {t("workspace.modified")}: {formatDateTime(file.updatedAt, null, lang)}
        </span>
        <span>{formatBytes(file.size)}</span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {isInlineImage ? (
          <div className="flex items-center justify-center p-4">
            <img
              src={rawUrl}
              alt={file.name}
              className="max-h-full max-w-full rounded-lg border border-border object-contain"
            />
          </div>
        ) : isPdf ? (
          <iframe
            src={rawUrl}
            title={file.name}
            className="h-full w-full border-0 bg-white"
          />
        ) : previewQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : previewQuery.isError ? (
          <div className="p-4">
            <InlineAlert tone="error">{t("workspace.fileLoadError")}</InlineAlert>
          </div>
        ) : previewBinary ? (
          <div className="space-y-3 p-4">
            <InlineAlert tone="info">{t("workspace.binaryPreview")}</InlineAlert>
            <div className="rounded-lg border border-border bg-surface2 p-3 text-xs text-muted">
              <p className="font-mono text-[11px] text-text">{file.name}</p>
              <p className="mt-1">
                {previewQuery.data?.mimeType ?? "application/octet-stream"} ·{" "}
                {formatBytes(previewQuery.data?.size ?? file.size)}
              </p>
              <a
                href={downloadUrl}
                className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-border bg-surface px-3 py-1.5 text-xs font-medium text-text transition hover:border-accent/60 hover:text-accent"
              >
                <Download className="h-3.5 w-3.5" />
                {t("workspace.downloadFile")}
              </a>
            </div>
          </div>
        ) : (
          <div className="p-4">
            {previewQuery.data?.truncated ? (
              <div className="mb-3">
                <InlineAlert tone="warning">{t("workspace.previewTruncated")}</InlineAlert>
              </div>
            ) : null}
            <pre className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-text/90">
              {previewQuery.data?.content ?? ""}
            </pre>
          </div>
        )}
      </div>
    </aside>
  );
}
