import { useState } from "react";
import { FolderPathSchema } from "@helloovo/shared";
import { useQuery } from "@tanstack/react-query";
import { homeDestination, homePath, protectedName } from "./homePaths";
import { api, ApiError, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { FileEntry, Workspace } from "../../lib/types";
import { ResourceShareDialog } from "../ResourceShareDialog";
import { ResourceTransferDialog } from "../ResourceTransferDialog";
import { Button, Field, InlineAlert, Input, Modal, Spinner } from "../ui";
import type { FileAction } from "./WorkspaceFileList";

export interface FileDialogAction {
  type: Exclude<FileAction, "ask"> | "newFolder" | "newFile" | "transfer" | "shareDrive" | "deleteDrive";
  place: Workspace;
  item?: FileEntry;
  path: string;
}

export function FileDialog({ action, onClose, onSaved }: {
  action: FileDialogAction;
  onClose: () => void;
  onSaved: (notice: string, created?: FileEntry) => void;
}) {
  const { t } = useI18n();
  const { type, item, place, path } = action;
  const movingHome = type === "move" && place.isDefault;
  const origin = type === "move" ? item?.path : type === "link" ? place.folder?.entryPath : undefined;
  const [value, setValue] = useState(origin ? movingHome || type === "link" ? homePath(origin) : origin :
    type === "link" ? place.name : "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const folder = useQuery({
    queryKey: ["folderId", place.id, item?.path],
    queryFn: () => api.getFolder(place.id, item!.path),
    enabled: type === "share" && Boolean(item),
    refetchOnWindowFocus: false, gcTime: 0, retry: false,
  });
  if (type === "transfer") return <ResourceTransferDialog open onClose={onClose} resourceType="workspace"
    resourceId={place.id} resourceName={place.name} onTransferred={() => onSaved(t("transfer.workspaceSuccess"))} />;
  if (type === "share" || type === "shareDrive") {
    if (type === "share" && !folder.isSuccess) return <Modal open onClose={onClose} title={t("computer.share")}>
      {folder.error ? <InlineAlert tone="error">{errorText(folder.error, t("common.error"))}</InlineAlert> : <Spinner />}
    </Modal>;
    return <ResourceShareDialog open onClose={onClose} resourceType={type === "share" ? "folder" : "workspace"}
      key={type === "share" ? `${place.id}:${item?.path ?? ""}` : place.id}
      resourceId={type === "share" ? folder.data?.id ?? "" : place.id} resourceName={item?.name ?? place.name}
      ensureResourceId={type === "share" && !folder.data
        ? async () => (await api.ensureFolder(place.id, item!.path)).id : undefined}
      onSaved={() => onSaved(t("computer.shareSaved"))} />;
  }
  const name = movingHome || type === "link" ? homeDestination(value.trim()) : value.trim();
  const newItem = type === "newFile" || type === "newFolder";
  const fullName = (newItem && path ? path + "/" : "") + name;
  const isFolder = item?.type === "folder";
  const destructive = type === "delete" || type === "deleteDrive";
  const needsName = newItem || type === "link" || type === "move";
  const reserved = needsName && (type === "link" || place.isDefault) && protectedName(fullName);
  const valid = !needsName || (!reserved && FolderPathSchema.safeParse(fullName).success && (!newItem || !name.includes("/")) &&
    (type !== "move" || name !== item?.path) && (type !== "link" || name !== place.folder?.entryPath));
  const labels = {
    newFile: [t("computer.newFile"), t("computer.filename")],
    newFolder: [t("workspace.newFolder"), t("workspace.folderName")],
    link: [place.folder?.entryPath ? t("computer.moveLink") : t("computer.addLink"), t("computer.location"), t("computer.locationHint")],
    unlink: [t("computer.removeLink"), "", t("computer.removeLinkHint")],
    move: [t("computer.move"), t("computer.destination"), t("computer.moveHint")],
    delete: isFolder ? [t("computer.deleteFolder"), "", t("computer.removeFolderPrompt", { name: item?.name ?? "" })] :
      [t("workspace.deleteFile"), "", t("workspace.deleteFileConfirm", { name: item?.name ?? "" })],
    deleteDrive: [t("workspace.deleteWorkspace"), "", t("workspace.deleteWorkspaceConfirm", { name: place.name })],
  };
  const [title, field, description] = labels[type];
  const submit = async () => {
    if (busy || !valid) return;
    setBusy(true); setError("");
    try {
      switch (type) {
        case "newFile": {
          const result = await api.putFileContent(place.id, fullName, "", "text/plain", null);
          onSaved(t("computer.fileCreated"), { type: "file", path: fullName, name, size: 0, etag: result.etag });
          return;
        }
        case "newFolder": await api.ensureFolder(place.id, fullName); break;
        case "move": await api.moveFolder(place.id, item!.path, fullName); break;
        case "delete":
          if (isFolder) await api.deleteFolder(place.id, item!.path);
          else await api.deleteFile(place.id, item!.path, item!.etag);
          break;
        case "link": case "unlink": await api.setFolderEntry(place.id, type === "link" ? name : null); break;
        case "deleteDrive": await api.deleteWorkspace(place.id); break;
      }
      onSaved(type === "link" ? t("computer.linkSaved") : type === "deleteDrive" ? t("workspace.deleted") :
        type === "delete" && !isFolder ? t("workspace.deleteSuccess") : t("common.saved"));
    } catch (err) {
      setError(err instanceof ApiError && err.status === 412 ? t("computer.stale") :
        err instanceof ApiError && err.status === 409 ? t(type === "delete" ? "computer.deleteNotEmpty" : "computer.conflict") :
        errorText(err, t("common.error")));
    } finally { setBusy(false); }
  };
  return <Modal open title={title} description={description} onClose={() => !busy && onClose()}
    footer={<>
      <Button variant="ghost" disabled={busy} onClick={onClose}>{t("common.cancel")}</Button>
      <Button variant={destructive ? "danger" : "primary"} disabled={!valid || busy} onClick={() => void submit()}>
        {busy && <Spinner className="size-4" />}
        {destructive ? t("common.delete") : newItem ? t("workspace.createFolder") : type === "unlink" ? title : t("common.save")}
      </Button>
    </>}>
    {needsName && <form onSubmit={e => { e.preventDefault(); void submit(); }}>
      <Field label={field ?? ""}>
        <Input value={value} autoFocus autoComplete="off" disabled={busy} onChange={e => setValue(e.target.value)}
          placeholder={type === "link" ? t("computer.locationExample") : field} />
      </Field>
      {reserved && <p role="alert" className="mt-2 text-xs text-warning">{t("computer.reserved")}</p>}
      {type === "link" && <p className="mt-2 break-all text-xs text-muted">{homePath(name)}</p>}
    </form>}
    {error && <InlineAlert tone="error">{error}</InlineAlert>}
  </Modal>;
}
