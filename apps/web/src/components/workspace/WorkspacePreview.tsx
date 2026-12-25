import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { FileText, Image as ImageIcon, Trash2, X } from "lucide-react";
import { api } from "../../lib/api";
import { formatBytes, formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { FileEntry } from "../../lib/types";
import { Button, CopyButton, InlineAlert, Spinner } from "../ui";

function isImageName(name: string): boolean {
  return /\.(png|jpe?g|gif|webp|svg|bmp|ico)$/i.test(name);
}

export function WorkspacePreview({
  workspaceId,
  file,
  readOnly,
  onClose,
  onDelete,
  deleting,
}: {
  workspaceId: string;
  file: FileEntry;
  readOnly: boolean;
  onClose: () => void;
  onDelete: (entry: FileEntry) => void;
  deleting: boolean;
}) {
  const { t, lang } = useI18n();
  const [confirm, setConfirm] = useState(false);
  const previewQuery = useQuery({
    queryKey: ["fileContent", workspaceId, file.path],
    queryFn: () => api.getFileContent(workspaceId, file.path),
    retry: false,
  });

  const previewBinary = Boolean(
    previewQuery.data &&
      (previewQuery.data.mimeType?.startsWith("image/") ||
        previewQuery.data.mimeType?.startsWith("audio/") ||
        previewQuery.data.mimeType?.startsWith("video/") ||
        previewQuery.data.mimeType === "application/pdf" ||
        previewQuery.data.content.includes("\u0000")),
  );

  return (
    <aside className="flex w-[340px] shrink-0 flex-col border-l border-border bg-surface xl:w-[400px]">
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
        <CopyButton text={previewQuery.data?.content ?? ""} />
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
        {previewQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : previewQuery.isError ? (
          <div className="p-4">
            <InlineAlert tone="error">{t("workspace.fileLoadError")}</InlineAlert>
          </div>
        ) : previewBinary ? (
          <div className="p-4">
            <InlineAlert tone="info">{t("workspace.binaryPreview")}</InlineAlert>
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
