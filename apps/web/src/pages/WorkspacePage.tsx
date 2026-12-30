import { isEnter } from "../lib/keyboard";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DragEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowDown,
  ArrowRightLeft,
  ArrowUp,
  ChevronRight,
  Folder,
  FolderPlus,
  LayoutGrid,
  List,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Share2,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import { useAuth } from "../lib/auth";
import { formatBytes } from "../lib/format";
import { useClickOutside } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import type { FileEntry, Workspace } from "../lib/types";
import {
  Badge,
  Button,
  EmptyState,
  Field,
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
import {
  DEFAULT_WORKSPACE_SORT,
  formatWorkspaceLabel,
  formatWorkspaceShortLabel,
  isSharedWorkspace,
  sortWorkspaceEntries,
  toggleWorkspaceSort,
  type WorkspaceSortField,
  type WorkspaceSortState,
} from "../components/workspace/workspaceHelpers";
import { ResourceShareDialog } from "../components/ResourceShareDialog";
import { ResourceTransferDialog } from "../components/ResourceTransferDialog";

const SORT_FIELD_ORDER: readonly WorkspaceSortField[] = ["name", "modified", "size"];

export function WorkspacePage() {
  const { t } = useI18n();
  const { me } = useAuth();
  const currentUserId = me?.user?.id ?? null;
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
  const [sort, setSort] = useState<WorkspaceSortState>(DEFAULT_WORKSPACE_SORT);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const [viewMode, setViewMode] = useState<"list" | "grid">("list");
  const [selectedFile, setSelectedFile] = useState<FileEntry | null>(null);
  const [miniOpen, setMiniOpen] = useState(false);
  const [fabOpen, setFabOpen] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [busyPath, setBusyPath] = useState<string | null>(null);
  const [confirmPath, setConfirmPath] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<FileEntry | null>(null);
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
  const [transferWsOpen, setTransferWsOpen] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const preserveNoticeRef = useRef(false);
  const fabRef = useClickOutside<HTMLDivElement>(() => setFabOpen(false), fabOpen);
  const sortMenuRef = useClickOutside<HTMLDivElement>(
    () => setSortMenuOpen(false),
    sortMenuOpen,
  );

  const selectWorkspace = useCallback((id: string | null) => {
    if (id === workspaceId) return;
    setWorkspaceId(id);
    setPath("");
    setFilter("");
    setSelectedFile(null);
    setConfirmPath(null);
    setDeleteTarget(null);
    setFolderOpen(false);
    setFabOpen(false);
    setError(null);
    if (preserveNoticeRef.current) {
      preserveNoticeRef.current = false;
    } else {
      setNotice(null);
    }
  }, [workspaceId]);

  useEffect(() => {
    if (!workspaces.some((item) => item.id === workspaceId)) {
      selectWorkspace(workspaces[0]?.id ?? null);
    }
  }, [workspaces, workspaceId, selectWorkspace]);

  const workspace = workspaces.find((item) => item.id === workspaceId) ?? null;
  const readOnly = Boolean(workspace?.readOnly || workspace?.role === "viewer");
  const canTransferWorkspace = Boolean(
    workspace &&
      !workspace.isDefault &&
      !readOnly &&
      !isSharedWorkspace(workspace, currentUserId) &&
      (!workspace.ownerUserId || workspace.ownerUserId === currentUserId),
  );

  const filesQuery = useQuery({
    queryKey: ["files", workspaceId, path],
    queryFn: ({ signal }) => api.listFiles(workspaceId as string, path, "", signal),
    enabled: Boolean(workspaceId),
    staleTime: 8_000,
    retry: false,
  });

  const entries = useMemo(
    () => sortWorkspaceEntries(filesQuery.data ?? [], filter, sort),
    [filesQuery.data, filter, sort],
  );
  const totalVisibleFileBytes = useMemo(
    () =>
      entries.reduce(
        (sum, entry) => (entry.type === "folder" ? sum : sum + (entry.size ?? 0)),
        0,
      ),
    [entries],
  );

  const parts = path.split("/").filter(Boolean);
  const wsLabels = {
    defaultLabel: t("workspace.defaultLabel"),
    privateLabel: t("workspace.privateLabel"),
    shared: t("workspace.shared"),
    personal: t("workspace.personal"),
  };

  const sortLabel = (field: WorkspaceSortField) =>
    field === "modified"
      ? t("workspace.sortModified")
      : field === "size"
        ? t("workspace.sortSize")
        : t("workspace.sortName");

  const handleToggleSort = (field: WorkspaceSortField) => {
    setSort((prev) => toggleWorkspaceSort(prev, field));
    setSortMenuOpen(false);
  };

  const refreshDirectory = () => {
    void queryClient.invalidateQueries({ queryKey: ["files", workspaceId, path] });
  };

  const refreshFiles = () => {
    refreshDirectory();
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
        void queryClient.invalidateQueries({ queryKey: ["fileContent", workspaceId, target] });
      }
      setNotice(t("workspace.uploaded"));
    } catch (err) {
      setError(errorText(err, t("workspace.uploadFailed")));
    } finally {
      setUploading(false);
      refreshDirectory();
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
      refreshDirectory();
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
      queryClient.setQueryData<Workspace[]>(["workspaces"], (rows) =>
        rows && [...rows.filter((row) => row.id !== created.id), created],
      );
      selectWorkspace(created.id);
      void queryClient.invalidateQueries({ queryKey: ["workspaces"] });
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
      queryClient.removeQueries({ queryKey: ["fileContent", workspaceId, entry.path] });
      if (selectedFile?.path === entry.path) setSelectedFile(null);
      setConfirmPath(null);
      setDeleteTarget(null);
      setNotice(t("workspace.deleteSuccess"));
      refreshDirectory();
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

  const handleAskAboutFile = (entry: FileEntry) => {
    setSelectedFile(entry);
    setMiniOpen(true);
  };

  const handleDeleteWorkspace = async () => {
    if (!workspace || workspace.isDefault) return;
    setDeletingWs(true);
    setError(null);
    setNotice(null);
    try {
      await api.deleteWorkspace(workspace.id);
      setDeleteWsOpen(false);
      queryClient.setQueryData<Workspace[]>(["workspaces"], (rows) =>
        rows?.filter((row) => row.id !== workspace.id),
      );
      selectWorkspace(workspaces.find((row) => row.id !== workspace.id)?.id ?? null);
      setNotice(t("workspace.deleted"));
      void queryClient.invalidateQueries({ queryKey: ["workspaces"] });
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
      {/* Shared hidden upload input for both desktop button and mobile FAB */}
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

      {/* Desktop page header */}
      <div className="hidden shrink-0 px-6 pt-6 pb-4 md:block">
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

      <div className="relative flex min-h-0 flex-1 overflow-hidden md:border-t md:border-border">
        <div
          className="relative flex min-w-0 flex-1 flex-col overflow-hidden"
          onDragOver={(event) => {
            event.preventDefault();
            if (!readOnly) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={handleDrop}
        >
          {/* Mobile Drive-style search pill + AI trigger + workspace switcher */}
          <div className="space-y-2 border-b border-border bg-bg px-3 pt-2.5 pb-2 md:hidden">
            <div className="flex items-center gap-2">
              <div className="relative min-w-0 flex-1">
                <Search className="pointer-events-none absolute top-1/2 left-3 h-4 w-4 -translate-y-1/2 text-faint" />
                <input
                  type="search"
                  value={filter}
                  onChange={(event) => setFilter(event.target.value)}
                  placeholder={t("workspace.filterPlaceholder")}
                  aria-label={t("workspace.filterPlaceholder")}
                  disabled={!workspace}
                  className="h-10 w-full rounded-full border border-border bg-surface2 pr-9 pl-9 text-base text-text placeholder:text-faint focus:border-accent/60 focus:ring-2 focus:ring-accent/15 focus:outline-none disabled:opacity-50"
                />
                {filter ? (
                  <button
                    type="button"
                    onClick={() => setFilter("")}
                    aria-label={t("workspace.clearFilter")}
                    className="absolute top-1/2 right-1.5 flex h-7 w-7 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-faint hover:bg-surface3 hover:text-text"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setMiniOpen(true)}
                disabled={!workspace}
                title={t("workspace.askOvo")}
                aria-label={t("workspace.askOvo")}
                className="flex h-10 w-10 shrink-0 cursor-pointer items-center justify-center rounded-full border border-accent/25 bg-accent/12 text-accent transition-colors hover:bg-accent/20 focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none disabled:opacity-45"
              >
                <Sparkles className="h-4.5 w-4.5" />
              </button>
            </div>

            {workspaces.length > 0 ? (
              <div className="flex items-center gap-1.5">
                <div className="no-scrollbar flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto py-0.5">
                  {workspaces.map((item) => {
                    const active = item.id === workspaceId;
                    const shared = isSharedWorkspace(item, currentUserId);
                    return (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => selectWorkspace(item.id)}
                        className={cn(
                          "inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-3 text-xs font-medium whitespace-nowrap transition-colors",
                          active
                            ? "border-accent/40 bg-accent/12 text-accent"
                            : "border-border bg-surface text-muted hover:text-text",
                        )}
                      >
                        {item.isDefault || item.readOnly || item.role === "viewer" ? (
                          <Lock className="h-3 w-3 shrink-0" />
                        ) : null}
                        <span>{formatWorkspaceShortLabel(item, wsLabels)}</span>
                        {shared ? (
                          <span className="rounded bg-surface2 px-1 py-0.5 text-[10px] leading-none text-faint">
                            {t("workspace.shared")}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => setNewWsOpen(true)}
                    title={t("workspace.newWorkspace")}
                    aria-label={t("workspace.newWorkspace")}
                    className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-border bg-surface text-muted transition-colors hover:border-border-strong hover:text-text"
                  >
                    <Plus className="h-3.5 w-3.5" />
                  </button>
                </div>
                {workspace && !workspace.isDefault && !readOnly ? (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button
                      variant="ghost"
                      size="iconSm"
                      onClick={() => setShareWsOpen(true)}
                      title={t("workspace.shareWorkspace")}
                      aria-label={t("workspace.shareWorkspace")}
                    >
                      <Share2 className="h-4 w-4 text-muted" />
                    </Button>
                    {canTransferWorkspace ? (
                      <Button
                        variant="ghost"
                        size="iconSm"
                        onClick={() => setTransferWsOpen(true)}
                        title={t("transfer.action")}
                        aria-label={t("transfer.action")}
                      >
                        <ArrowRightLeft className="h-4 w-4 text-muted" />
                      </Button>
                    ) : null}
                    <Button
                      variant="ghost"
                      size="iconSm"
                      onClick={() => setDeleteWsOpen(true)}
                      title={t("workspace.deleteWorkspace")}
                      aria-label={t("workspace.deleteWorkspace")}
                    >
                      <Trash2 className="h-4 w-4 text-muted" />
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

          {/* Desktop toolbar */}
          <div className="hidden flex-wrap items-center gap-2 border-b border-border bg-surface/40 px-4 py-2.5 md:flex">
            <Select
              value={workspaceId ?? ""}
              onChange={(event) => selectWorkspace(event.target.value || null)}
              disabled={workspaces.length === 0}
              className="h-8 w-auto min-w-[160px] max-w-[230px] text-xs"
              aria-label={t("workspace.selectWorkspace")}
            >
              {workspaces.length === 0 ? (
                <option value="">{t("workspace.noWorkspaces")}</option>
              ) : null}
              {workspaces.map((item) => (
                <option key={item.id} value={item.id}>
                  {formatWorkspaceLabel(item, wsLabels, currentUserId)}
                </option>
              ))}
            </Select>
            {workspace ? (
              workspace.isDefault ? (
                <Badge tone="default">
                  <Lock className="h-3 w-3" />
                  {t("workspace.defaultBadge")}
                </Badge>
              ) : isSharedWorkspace(workspace, currentUserId) ? (
                <Badge tone="accent">{workspace.ownerName || t("workspace.shared")}</Badge>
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
                  title={t("workspace.shareWorkspace")}
                  aria-label={t("workspace.shareWorkspace")}
                >
                  <Share2 className="h-3.5 w-3.5 text-muted hover:text-text" />
                </Button>
                {canTransferWorkspace ? (
                  <Button
                    variant="ghost"
                    size="iconSm"
                    onClick={() => setTransferWsOpen(true)}
                    title={t("transfer.action")}
                    aria-label={t("transfer.action")}
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5 text-muted hover:text-text" />
                  </Button>
                ) : null}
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
                aria-label={t("workspace.refreshFiles")}
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setFolderOpen(true)}
                disabled={!workspace || readOnly}
              >
                <FolderPlus className="h-3.5 w-3.5" />
                <span>{t("workspace.newFolder")}</span>
              </Button>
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

          {/* Breadcrumb + sort toolbar row */}
          <div className="flex items-center gap-2 border-b border-border/60 px-3 py-2 text-xs text-muted md:px-4">
            <nav
              aria-label={t("workspace.title")}
              className="no-scrollbar flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
            >
              <button
                type="button"
                onClick={() => jumpTo("")}
                className={cn(
                  "shrink-0 cursor-pointer rounded-md px-1.5 py-1 transition-colors hover:bg-surface2 hover:text-text",
                  parts.length === 0 && "font-medium text-text",
                )}
              >
                {workspace?.name || t("workspace.root")}
              </button>
              {parts.map((part, index) => {
                const nextPath = parts.slice(0, index + 1).join("/");
                return (
                  <span key={nextPath} className="flex shrink-0 items-center gap-1">
                    <ChevronRight className="h-3.5 w-3.5 text-faint" />
                    <button
                      type="button"
                      onClick={() => jumpTo(nextPath)}
                      className={cn(
                        "cursor-pointer rounded-md px-1.5 py-1 transition-colors hover:bg-surface2 hover:text-text",
                        index === parts.length - 1 && "font-medium text-text",
                      )}
                    >
                      {part}
                    </button>
                  </span>
                );
              })}
            </nav>

            <span className="hidden shrink-0 text-[11px] text-faint lg:inline">
              {t("workspace.uploadHint")}
            </span>

            {/* Mobile sort menu + list/grid toggle + refresh */}
            <div className="flex shrink-0 items-center gap-0.5 md:hidden">
              <div ref={sortMenuRef} className="relative">
                <button
                  type="button"
                  onClick={() => setSortMenuOpen((prev) => !prev)}
                  aria-haspopup="menu"
                  aria-expanded={sortMenuOpen}
                  aria-label={t("workspace.sortBy")}
                  className="inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg px-2 text-xs font-medium text-text transition-colors hover:bg-surface2"
                >
                  <span>{sortLabel(sort.field)}</span>
                  {sort.dir === "asc" ? (
                    <ArrowUp className="h-3.5 w-3.5 text-muted" />
                  ) : (
                    <ArrowDown className="h-3.5 w-3.5 text-muted" />
                  )}
                </button>
                {sortMenuOpen ? (
                  <div
                    role="menu"
                    className="animate-fade-up absolute top-full right-0 z-30 mt-1 min-w-[144px] overflow-hidden rounded-xl border border-border bg-surface py-1 shadow-xl shadow-black/30"
                  >
                    {SORT_FIELD_ORDER.map((field) => {
                      const active = sort.field === field;
                      return (
                        <button
                          key={field}
                          type="button"
                          role="menuitemradio"
                          aria-checked={active}
                          onClick={() => handleToggleSort(field)}
                          className={cn(
                            "flex w-full cursor-pointer items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-surface2",
                            active ? "font-medium text-accent" : "text-text",
                          )}
                        >
                          <span>{sortLabel(field)}</span>
                          {active ? (
                            sort.dir === "asc" ? (
                              <ArrowUp className="h-3.5 w-3.5" />
                            ) : (
                              <ArrowDown className="h-3.5 w-3.5" />
                            )
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => setViewMode((prev) => (prev === "list" ? "grid" : "list"))}
                title={viewMode === "list" ? t("workspace.viewGrid") : t("workspace.viewList")}
                aria-label={viewMode === "list" ? t("workspace.viewGrid") : t("workspace.viewList")}
                aria-pressed={viewMode === "grid"}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface2 hover:text-text"
              >
                {viewMode === "list" ? (
                  <LayoutGrid className="h-3.5 w-3.5" />
                ) : (
                  <List className="h-3.5 w-3.5" />
                )}
              </button>
              <button
                type="button"
                onClick={refreshFiles}
                disabled={!workspaceId}
                title={t("workspace.refreshFiles")}
                aria-label={t("workspace.refreshFiles")}
                className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface2 hover:text-text disabled:opacity-45"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {error ? (
            <div className="px-3 pt-3 md:px-4">
              <InlineAlert tone="error">{error}</InlineAlert>
            </div>
          ) : null}
          {notice ? (
            <div className="px-3 pt-3 md:px-4">
              <InlineAlert tone="success">{notice}</InlineAlert>
            </div>
          ) : null}

          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2 pb-[calc(8.75rem+env(safe-area-inset-bottom))] md:px-4 md:py-3 md:pb-3 [@media(max-height:500px)]:pb-20">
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
              <>
                <WorkspaceFileList
                  workspaceId={workspaceId}
                  entries={entries}
                  selectedPath={selectedFile?.path}
                  onOpenFolder={openFolder}
                  onSelectFile={(entry) => {
                    setSelectedFile(entry);
                    setConfirmPath(null);
                  }}
                  onAskOvo={handleAskAboutFile}
                  onRequestDelete={(entry) => setDeleteTarget(entry)}
                  readOnly={readOnly}
                  confirmPath={confirmPath}
                  setConfirmPath={setConfirmPath}
                  onDelete={(entry) => void deleteEntry(entry)}
                  busyPath={busyPath}
                  sort={sort}
                  onToggleSort={handleToggleSort}
                  viewMode={viewMode}
                />
                <div className="mt-3 flex items-center justify-between border-t border-border/60 px-2.5 pt-2.5 text-[11px] text-faint md:hidden">
                  <span>{t("workspace.itemsSummary", { count: entries.length })}</span>
                  {totalVisibleFileBytes > 0 ? (
                    <span className="font-mono tabular-nums">
                      {formatBytes(totalVisibleFileBytes)}
                    </span>
                  ) : null}
                </div>
              </>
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
            onAskOvo={handleAskAboutFile}
            deleting={busyPath === selectedFile.path}
            escapeDisabled={miniOpen || Boolean(deleteTarget) || folderOpen || newWsOpen || shareWsOpen || transferWsOpen || deleteWsOpen}
          />
        ) : null}

        <WorkspaceMiniChat
          key={workspace?.id}
          workspace={workspace}
          activeFile={selectedFile}
          collapsed={!miniOpen}
          onToggle={() => setMiniOpen((prev) => !prev)}
        />

        {/* Mobile Google Drive-style floating "+" action button */}
        <div
          ref={fabRef}
          className="fixed right-4 bottom-[calc(4.75rem+env(safe-area-inset-bottom))] z-30 flex flex-col items-end gap-2 sm:bottom-6 md:hidden [@media(max-height:500px)]:bottom-4"
        >
          {fabOpen ? (
            <div
              role="menu"
              aria-label={t("workspace.addMenu")}
              className="animate-fade-up min-w-[180px] overflow-hidden rounded-2xl border border-border bg-surface py-1.5 shadow-2xl shadow-black/35"
            >
              <button
                type="button"
                role="menuitem"
                disabled={!workspace || readOnly || uploading}
                onClick={() => {
                  setFabOpen(false);
                  fileInputRef.current?.click();
                }}
                className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left text-sm font-medium text-text transition-colors hover:bg-surface2 disabled:cursor-not-allowed disabled:opacity-45"
              >
                {uploading ? (
                  <Spinner className="h-4 w-4 text-accent" />
                ) : (
                  <Upload className="h-4 w-4 text-accent" />
                )}
                <span>{uploading ? t("workspace.uploading") : t("workspace.upload")}</span>
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={!workspace || readOnly}
                onClick={() => {
                  setFabOpen(false);
                  setFolderOpen(true);
                }}
                className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left text-sm font-medium text-text transition-colors hover:bg-surface2 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <FolderPlus className="h-4 w-4 text-muted" />
                <span>{t("workspace.newFolder")}</span>
              </button>
              <div className="my-1 border-t border-border/70" />
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setFabOpen(false);
                  setNewWsOpen(true);
                }}
                className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left text-sm font-medium text-text transition-colors hover:bg-surface2"
              >
                <Plus className="h-4 w-4 text-muted" />
                <span>{t("workspace.newWorkspace")}</span>
              </button>
            </div>
          ) : null}

          <button
            type="button"
            onClick={() => setFabOpen((prev) => !prev)}
            aria-label={t("workspace.addMenu")}
            aria-haspopup="menu"
            aria-expanded={fabOpen}
            className="flex h-14 w-14 cursor-pointer items-center justify-center rounded-2xl bg-accent text-bg shadow-lg shadow-black/30 transition-transform active:scale-95 focus-visible:ring-2 focus-visible:ring-accent/60 focus-visible:outline-none"
          >
            {fabOpen ? (
              <X className="h-6 w-6" />
            ) : uploading ? (
              <Spinner className="h-6 w-6" />
            ) : (
              <Plus className="h-6 w-6" />
            )}
          </button>
        </div>
      </div>

      <Modal
        open={folderOpen}
        onClose={() => setFolderOpen(false)}
        title={t("workspace.newFolder")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setFolderOpen(false)}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={() => void createFolder()}
              disabled={!folderName.trim()}
            >
              {t("workspace.createFolder")}
            </Button>
          </>
        }
      >
        <Field label={t("workspace.folderName")}>
          <Input
            value={folderName}
            onChange={(event) => setFolderName(event.target.value)}
            placeholder={t("workspace.folderName")}
            autoFocus
            onKeyDown={(event) => {
              if (isEnter(event)) {
                void createFolder();
              }
            }}
          />
        </Field>
      </Modal>

      <Modal
        open={Boolean(deleteTarget)}
        onClose={() => !busyPath && setDeleteTarget(null)}
        title={t("workspace.deleteFile")}
        description={t("workspace.deleteFileConfirm", {
          name: deleteTarget?.name ?? "",
        })}
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setDeleteTarget(null)}
              disabled={Boolean(busyPath)}
            >
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => deleteTarget && void deleteEntry(deleteTarget)}
              disabled={Boolean(busyPath)}
            >
              {busyPath ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
              {t("common.delete")}
            </Button>
          </>
        }
      />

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
      {workspace && canTransferWorkspace ? (
        <ResourceTransferDialog
          open={transferWsOpen}
          onClose={() => setTransferWsOpen(false)}
          resourceType="workspace"
          resourceId={workspace.id}
          resourceName={workspace.name}
          onTransferred={() => {
            preserveNoticeRef.current = true;
            setNotice(t("transfer.workspaceSuccess"));
          }}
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
