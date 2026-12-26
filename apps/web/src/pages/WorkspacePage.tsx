import { useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronRight,
  Folder,
  FolderPlus,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Trash2,
  Upload,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import { formatBytes, formatDateTime } from "../lib/format";
import { useI18n } from "../lib/i18n";
import type { FileEntry, Workspace } from "../lib/types";
import {
  Badge,
  Button,
  EmptyState,
  InlineAlert,
  Input,
  Modal,
  PageHeader,
  Select,
  Spinner,
  cn,
} from "../components/ui";
import { WorkspaceMiniChat } from "../components/workspace/WorkspaceMiniChat";
import { WorkspaceFileList } from "../components/workspace/WorkspaceFileList";
import { WorkspacePreview } from "../components/workspace/WorkspacePreview";
import { WorkspaceNewModal } from "../components/workspace/WorkspaceNewModal";
import { ResourceShareDialog } from "../components/ResourceShareDialog";


export function WorkspacePage() {
  const { t, lang } = useI18n();
  const queryClient = useQueryClient();
  const workspacesQuery = useQuery({
    queryKey: ["workspaces"],
    queryFn: api.getWorkspaces,
    retry: false,
  });
  const workspaces = workspacesQuery.data ?? [];

  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [path, setPath] = useState("");
  const [filter, setFilter] = useState("");
  const [selectedFile, setSelectedFile] = useState<FileEntry | null>(null);
  const [miniOpen, setMiniOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [confirmPath, setConfirmPath] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [folderOpen, setFolderOpen] = useState(false);
  const [folderName, setFolderName] = useState("");
  const [newWsOpen, setNewWsOpen] = useState(false);
  const [newWsName, setNewWsName] = useState("");
  const [creatingWs, setCreatingWs] = useState(false);
  const [deleteWsOpen, setDeleteWsOpen] = useState(false);
  const [deletingWs, setDeletingWs] = useState(false);
  const [shareWsOpen, setShareWsOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (workspaces.length === 0) {
      setWorkspaceId(null);
      return;
    }
    if (!workspaceId || !workspaces.some((item) => item.id === workspaceId)) {
      setWorkspaceId(workspaces[0]?.id ?? null);
    }
  }, [workspaces, workspaceId]);

  const workspace = workspaces.find((item) => item.id === workspaceId) ?? null;
  const readOnly = Boolean(workspace?.readOnly || workspace?.role === "viewer");

  useEffect(() => {
    setPath("");
    setFilter("");
    setSelectedFile(null);
    setConfirmPath(null);
    setFolderOpen(false);
    setError(null);
    setNotice(null);
  }, [workspaceId]);

  const filesQuery = useQuery({
    queryKey: ["files", workspaceId, path],
    queryFn: () => api.listFiles(workspaceId as string, path),
    enabled: Boolean(workspaceId),
    staleTime: 8_000,
    retry: false,
  });

  const entries = useMemo(() => {
    const list = (filesQuery.data ?? []).filter((entry) => entry.name !== ".keep");
    const needle = filter.trim().toLowerCase();
    const filtered = needle
      ? list.filter((entry) => entry.name.toLowerCase().includes(needle))
      : list;
    return [...filtered].sort((a, b) => {
      const aFolder = a.type === "folder" ? 0 : 1;
      const bFolder = b.type === "folder" ? 0 : 1;
      if (aFolder !== bFolder) return aFolder - bFolder;
      return a.name.localeCompare(b.name);
    });
  }, [filesQuery.data, filter]);

  const parts = path.split("/").filter(Boolean);
  const tz = null;

  const refreshFiles = () => {
    if (!workspaceId) return;
    void queryClient.invalidateQueries({ queryKey: ["files", workspaceId, path] });
    void queryClient.invalidateQueries({ queryKey: ["workspaces"] });
  };

  const uploadFiles = async (fileList: FileList | File[]) => {
    if (!workspaceId || readOnly) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setUploading(true);
    setError(null);
    setNotice(null);
    try {
      for (const file of files) {
        const target = path ? `${path}/${file.name}` : file.name;
        await api.putFileContent(
          workspaceId,
          target,
          file,
          file.type || "application/octet-stream",
        );
      }
      setNotice(t("workspace.uploaded"));
      refreshFiles();
    } catch (err) {
      setError(errorText(err, t("workspace.uploadFailed")));
    } finally {
      setUploading(false);
    }
  };

  const createFolder = async () => {
    if (!workspaceId || readOnly) return;
    const name = folderName.trim().replace(/[\\/]+/g, "-");
    if (!name) return;
    setError(null);
    setNotice(null);
    try {
      const base = path ? `${path}/${name}` : name;
      await api.putFileContent(workspaceId, `${base}/.keep`, "", "text/plain");
      setFolderName("");
      setFolderOpen(false);
      refreshFiles();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    }
  };

  const createWorkspace = async () => {
    const name = newWsName.trim();
    if (!name) return;
    setCreatingWs(true);
    setError(null);
    try {
      const created = await api.createWorkspace({ name });
      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
      if (created?.id) setWorkspaceId(created.id);
      setNewWsName("");
      setNewWsOpen(false);
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setCreatingWs(false);
    }
  };

  const deleteEntry = async (entry: FileEntry) => {
    if (!workspaceId || readOnly) return;
    setBusyPath(entry.path);
    setError(null);
    setNotice(null);
    try {
      await api.deleteFile(workspaceId, entry.path);
      if (selectedFile?.path === entry.path) setSelectedFile(null);
      setConfirmPath(null);
      setNotice(t("workspace.deleteSuccess"));
      refreshFiles();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusyPath(null);
    }
  };

  const openFolder = (entry: FileEntry) => {
    setPath(entry.path);
    setSelectedFile(null);
    setFilter("");
    setConfirmPath(null);
  };

  const jumpTo = (nextPath: string) => {
    setPath(nextPath);
    setSelectedFile(null);
    setConfirmPath(null);
  };

  const handleDeleteWorkspace = async () => {
    if (!workspace || workspace.isDefault) return;
    setDeletingWs(true);
    setError(null);
    setNotice(null);
    try {
      await api.deleteWorkspace(workspace.id);
      setDeleteWsOpen(false);
      setWorkspaceId(null);
      setNotice(t("workspace.deleted"));
      await queryClient.invalidateQueries({ queryKey: ["workspaces"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setDeletingWs(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setDragging(false);
    if (event.dataTransfer.files?.length) void uploadFiles(event.dataTransfer.files);
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      <div className="shrink-0 px-4 pt-6 pb-4 sm:px-6">
        <PageHeader
          title={t("workspace.title")}
          subtitle={t("workspace.subtitle")}
          actions={
            <Button variant="primary" size="sm" onClick={() => setNewWsOpen(true)}>
              <Plus className="h-3.5 w-3.5" />
              {t("workspace.newWorkspace")}
            </Button>
          }
        />
      </div>

      <div className="flex min-h-0 flex-1 border-t border-border">
        <div
          className="relative flex min-w-0 flex-1 flex-col"
          onDragOver={(event) => {
            event.preventDefault();
            if (!readOnly) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface/40 px-4 py-2.5">
            <Select
              value={workspaceId ?? ""}
              onChange={(event) => setWorkspaceId(event.target.value || null)}
              disabled={workspaces.length === 0}
              className="h-8 w-auto min-w-[160px] max-w-[230px] text-xs"
              aria-label={t("workspace.selectWorkspace")}
            >
              {workspaces.length === 0 ? (
                <option value="">{t("workspace.noWorkspaces")}</option>
              ) : null}
              {workspaces.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.isDefault
                    ? `${t("workspace.defaultLabel")} · ${t("workspace.privateLabel")}`
                    : item.orgId
                      ? `${item.orgName || t("workspace.shared")} · ${item.name}`
                      : `${t("workspace.personal")} · ${item.name}`}
                </option>
              ))}
            </Select>
            {workspace ? (
              workspace.isDefault ? (
                <Badge tone="default">
                  <Lock className="h-3 w-3" />
                  {t("workspace.defaultBadge")}
                </Badge>
              ) : workspace.orgId ? (
                <Badge tone="accent">{workspace.orgName || t("workspace.shared")}</Badge>
              ) : (
                <Badge tone="default">{t("workspace.personal")}</Badge>
              )
            ) : null}
            {workspace && !workspace.isDefault && !readOnly ? (
              <>
                <Button
                  variant="ghost"
                  size="iconSm"
                  onClick={() => setShareWsOpen(true)}
                  title={lang === "zh" ? "共享工作区" : "Share workspace"}
                  aria-label={lang === "zh" ? "共享工作区" : "Share workspace"}
                >
                  <Share2 className="h-3.5 w-3.5 text-muted hover:text-text" />
                </Button>
                <Button
                  variant="ghost"
                  size="iconSm"
                  onClick={() => setDeleteWsOpen(true)}
                  title={t("workspace.deleteWorkspace")}
                  aria-label={t("workspace.deleteWorkspace")}
                >
                  <Trash2 className="h-3.5 w-3.5 text-muted hover:text-danger" />
                </Button>
              </>
            ) : null}
            {readOnly ? (
              <Badge tone="warning">
                <Lock className="h-3 w-3" />
                {t("workspace.readOnly")}
              </Badge>
            ) : null}

            <div className="relative min-w-[140px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <Input
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                placeholder={t("workspace.filterPlaceholder")}
                className="h-8 pl-8 text-xs"
                disabled={!workspace}
              />
            </div>

            <div className="flex items-center gap-1.5">
              <Button
                variant="ghost"
                size="iconSm"
                onClick={refreshFiles}
                disabled={!workspaceId}
                title={t("workspace.refreshFiles")}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setFolderOpen((prev) => !prev)}
                disabled={!workspace || readOnly}
              >
                <FolderPlus className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{t("workspace.newFolder")}</span>
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(event) => {
                  if (event.target.files) void uploadFiles(event.target.files);
                  event.target.value = "";
                }}
              />
              <Button
                variant="primary"
                size="sm"
                onClick={() => fileInputRef.current?.click()}
                disabled={!workspace || readOnly || uploading}
              >
                {uploading ? <Spinner className="h-3.5 w-3.5" /> : <Upload className="h-3.5 w-3.5" />}
                {uploading ? t("workspace.uploading") : t("workspace.upload")}
              </Button>
            </div>
          </div>

          {folderOpen ? (
            <div className="flex flex-wrap items-center gap-2 border-b border-border bg-surface2/40 px-4 py-2">
              <Input
                value={folderName}
                onChange={(event) => setFolderName(event.target.value)}
                placeholder={t("workspace.folderName")}
                className="h-8 w-56 text-xs"
                autoFocus
                onKeyDown={(event) => {
                  if (event.key === "Enter") void createFolder();
                  if (event.key === "Escape") setFolderOpen(false);
                }}
              />
              <Button
                variant="primary"
                size="sm"
                onClick={() => void createFolder()}
                disabled={!folderName.trim()}
              >
                {t("workspace.createFolder")}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setFolderOpen(false)}>
                {t("common.cancel")}
              </Button>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-1 border-b border-border/60 px-4 py-2 text-xs text-muted">
            <button
              type="button"
              onClick={() => jumpTo("")}
              className={cn(
                "cursor-pointer rounded-md px-1.5 py-0.5 transition-colors hover:bg-surface2 hover:text-text",
                parts.length === 0 && "font-medium text-text",
              )}
            >
              {workspace?.name || t("workspace.root")}
            </button>
            {parts.map((part, index) => {
              const nextPath = parts.slice(0, index + 1).join("/");
              return (
                <span key={nextPath} className="flex items-center gap-1">
                  <ChevronRight className="h-3.5 w-3.5 text-faint" />
                  <button
                    type="button"
                    onClick={() => jumpTo(nextPath)}
                    className={cn(
                      "cursor-pointer rounded-md px-1.5 py-0.5 transition-colors hover:bg-surface2 hover:text-text",
                      index === parts.length - 1 && "font-medium text-text",
                    )}
                  >
                    {part}
                  </button>
                </span>
              );
            })}
            <span className="ml-auto hidden text-[11px] text-faint md:inline">
              {t("workspace.uploadHint")}
            </span>
          </div>

          {error ? (
            <div className="px-4 pt-3">
              <InlineAlert tone="error">{error}</InlineAlert>
            </div>
          ) : null}
          {notice ? (
            <div className="px-4 pt-3">
              <InlineAlert tone="success">{notice}</InlineAlert>
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3 sm:px-4">
            {workspacesQuery.isLoading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
                <Spinner className="h-4 w-4" />
                {t("common.loading")}
              </div>
            ) : !workspace ? (
              <EmptyState
                icon={<Folder className="h-8 w-8" />}
                title={t("workspace.noWorkspaces")}
                description={t("workspace.emptyHint")}
                action={
                  <Button variant="primary" size="sm" onClick={() => setNewWsOpen(true)}>
                    <Plus className="h-3.5 w-3.5" />
                    {t("workspace.newWorkspace")}
                  </Button>
                }
              />
            ) : filesQuery.isLoading ? (
              <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
                <Spinner className="h-4 w-4" />
                {t("workspace.loadingFiles")}
              </div>
            ) : filesQuery.isError ? (
              <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
            ) : entries.length === 0 ? (
              <EmptyState
                icon={<Upload className="h-8 w-8" />}
                title={t("workspace.empty")}
                description={t("workspace.emptyHint")}
              />
            ) : (
              <WorkspaceFileList
                entries={entries}
                selectedPath={selectedFile?.path}
                onOpenFolder={openFolder}
                onSelectFile={(entry) => {
                  setSelectedFile(entry);
                  setConfirmPath(null);
                }}
                readOnly={readOnly}
                confirmPath={confirmPath}
                setConfirmPath={setConfirmPath}
                onDelete={(entry) => void deleteEntry(entry)}
                busyPath={busyPath}
              />
            )}
          </div>

          {dragging ? (
            <div className="pointer-events-none absolute inset-0 z-20 flex flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed border-accent bg-bg/85 backdrop-blur-sm">
              <Upload className="h-8 w-8 text-accent" />
              <p className="text-sm font-medium text-accent">{t("workspace.dropHere")}</p>
            </div>
          ) : null}
        </div>

        {selectedFile && workspaceId ? (
          <WorkspacePreview
            key={selectedFile.path}
            workspaceId={workspaceId}
            file={selectedFile}
            readOnly={readOnly}
            onClose={() => {
              setSelectedFile(null);
              setConfirmPath(null);
            }}
            onDelete={(entry) => void deleteEntry(entry)}
            deleting={busyPath === selectedFile.path}
          />
        ) : null}

        <WorkspaceMiniChat
          workspace={workspace}
          activeFile={selectedFile}
          collapsed={!miniOpen}
          onToggle={() => setMiniOpen((prev) => !prev)}
        />
      </div>

      <WorkspaceNewModal
        open={newWsOpen}
        name={newWsName}
        onNameChange={setNewWsName}
        onClose={() => setNewWsOpen(false)}
        onCreate={() => void createWorkspace()}
        creating={creatingWs}
      />
      {workspace && !workspace.isDefault ? (
        <ResourceShareDialog
          open={shareWsOpen}
          onClose={() => setShareWsOpen(false)}
          resourceType="workspace"
          resourceId={workspace.id}
          resourceName={workspace.name}
        />
      ) : null}

      <Modal
        open={deleteWsOpen}
        onClose={() => !deletingWs && setDeleteWsOpen(false)}
        title={t("workspace.deleteWorkspace")}
        description={t("workspace.deleteWorkspaceConfirm", {
          name: workspace?.name ?? "",
        })}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setDeleteWsOpen(false)}
              disabled={deletingWs}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => void handleDeleteWorkspace()}
              disabled={deletingWs}
            >
              {deletingWs ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
              {t("common.delete")}
            </Button>
          </>
        }
      />
    </div>
  );
}
