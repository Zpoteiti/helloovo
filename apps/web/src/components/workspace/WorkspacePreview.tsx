import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, ExternalLink, FileText, Image as ImageIcon, Pencil, Sparkles, Trash2, X } from "lucide-react";
import { api, ApiError, errorText } from "../../lib/api";
import { formatBytes, formatDateTime, isImageName } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { FileEntry } from "../../lib/types";
import { homePath, inSkills } from "./homePaths";
import { Button, CopyButton, InlineAlert, Modal, Spinner } from "../ui";

const INLINE_IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp"]);

function getExtLower(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx + 1).toLowerCase() : "";
}

export function WorkspacePreview({
  workspaceId,
  personal = false,
  file,
  readOnly,
  onClose,
  onDelete,
  onAskOvo,
  deleting,
  compact = false,
  escapeDisabled = false,
}: {
  workspaceId: string;
  personal?: boolean;
  file: FileEntry;
  readOnly: boolean;
  onClose: () => void;
  onDelete: (entry: FileEntry) => void;
  onAskOvo?: (entry: FileEntry) => void;
  deleting: boolean;
  escapeDisabled?: boolean;
  compact?: boolean;
}) {
  const { t, lang } = useI18n();
  const client = useQueryClient();
  const [draft, setDraft] = useState<{ original: string; text: string; version: string }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [conflict, setConflict] = useState(false);

  useEffect(() => {
    if (escapeDisabled || draft) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [escapeDisabled, draft, onClose]);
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

  const canEdit = !readOnly && !previewBinary && !previewQuery.isError && !previewQuery.data?.truncated && previewQuery.data?.etag;
  const closeEditor = () => {
    if (saving || (draft?.text !== draft?.original && !window.confirm(t("computer.discard")))) return;
    setDraft(undefined);
    if (conflict) void previewQuery.refetch();
  };
  const save = async (copy = false) => {
    if (readOnly || saving || !draft) return;
    setSaving(true); setError("");
    try {
      const name = copy ? file.path + ".copy-" + crypto.randomUUID().slice(0, 8) : file.path;
      const result = await api.putFileContent(workspaceId, name, draft.text, "text/plain", copy ? null : draft.version);
      if (!copy) client.setQueryData(["fileContent", workspaceId, file.path], { content: draft.text, etag: result.etag });
      setDraft(undefined); setConflict(false);
      for (const key of ["files", "fileContent", "computer", ...(personal && inSkills(file.path) ? ["skills"] : [])]) void client.invalidateQueries({ queryKey: [key] });
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setConflict(true); setError(t("computer.fileChanged"));
      } else setError(errorText(err, t("common.error")));
    } finally { setSaving(false); }
  };

  return (
    <aside
      aria-label={file.name}
      className={compact ? "absolute inset-0 z-20 flex min-w-0 flex-col bg-surface" : "fixed inset-0 z-40 flex flex-col bg-surface pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] lg:static lg:inset-auto lg:z-auto lg:w-[340px] lg:shrink-0 lg:border-l lg:border-border lg:pt-0 lg:pb-0 xl:w-[420px]"}
    >
      {draft && <Modal open title={file.name} maxWidth="max-w-3xl" onClose={closeEditor}
        footer={<>
          <Button variant="ghost" disabled={saving} onClick={closeEditor}>{t("common.cancel")}</Button>
          <Button variant="primary" disabled={saving || draft.text === draft.original || readOnly} onClick={() => void save(conflict)}>
            {saving && <Spinner className="size-4" />}{t(conflict ? "computer.saveCopy" : "common.save")}
          </Button>
        </>}>
        <textarea autoFocus spellCheck={false} value={draft.text} aria-label={file.name} disabled={saving}
          className="h-[50dvh] w-full rounded-lg border border-border bg-bg p-3 font-mono text-sm leading-relaxed text-text outline-none focus:border-accent"
          onChange={e => setDraft({ ...draft, text: e.target.value })} />
        {error && <InlineAlert tone="error">{error}</InlineAlert>}
      </Modal>}
      <div className="flex items-start gap-1 border-b border-border px-3 py-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-accent">
          {isImageName(file.name) ? (
            <ImageIcon className="h-4 w-4" />
          ) : (
            <FileText className="h-4 w-4" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-semibold text-text">{file.name}</p>
          {file.path !== file.name && <p className="truncate font-mono text-[10px] text-faint">{personal ? homePath(file.path) : file.path}</p>}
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
        {!readOnly && <Button variant="ghost" size="iconSm" disabled={deleting}
          title={t("workspace.deleteFile")} aria-label={t("workspace.deleteFile")}
          onClick={() => onDelete({ ...file, etag: previewQuery.data?.etag ?? file.etag })}><Trash2 className="size-3.5" /></Button>}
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
        <span>{formatBytes(previewQuery.data?.size ?? file.size)}</span>
        {canEdit && <Button size="sm" className="ml-auto" onClick={() => {
          const text = previewQuery.data!.content;
          setDraft({ text, original: text, version: previewQuery.data!.etag! }); setConflict(false); setError("");
        }}><Pencil className="size-3.5" />{t("common.edit")}</Button>}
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
