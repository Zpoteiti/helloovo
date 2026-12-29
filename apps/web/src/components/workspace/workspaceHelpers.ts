import type { FileEntry, Workspace } from "../../lib/types";

export type WorkspaceSortField = "name" | "modified" | "size";
export type WorkspaceSortDir = "asc" | "desc";

export interface WorkspaceSortState {
  field: WorkspaceSortField;
  dir: WorkspaceSortDir;
}

export const DEFAULT_WORKSPACE_SORT: WorkspaceSortState = {
  field: "name",
  dir: "asc",
};

export function toggleWorkspaceSort(
  current: WorkspaceSortState,
  field: WorkspaceSortField,
): WorkspaceSortState {
  if (current.field === field) {
    return { field, dir: current.dir === "asc" ? "desc" : "asc" };
  }
  return {
    field,
    dir: field === "name" ? "asc" : "desc",
  };
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function sortWorkspaceEntries(
  entries: readonly FileEntry[],
  filter: string,
  sort: WorkspaceSortState = DEFAULT_WORKSPACE_SORT,
): FileEntry[] {
  const needle = filter.trim().toLowerCase();
  const visible = entries.filter((entry) => {
    if (entry.name === ".keep") return false;
    if (needle && !entry.name.toLowerCase().includes(needle)) return false;
    return true;
  });

  const factor = sort.dir === "asc" ? 1 : -1;
  return [...visible].sort((a, b) => {
    const aFolder = a.type === "folder" ? 0 : 1;
    const bFolder = b.type === "folder" ? 0 : 1;
    if (aFolder !== bFolder) return aFolder - bFolder;

    if (sort.field === "modified") {
      const aTime = parseTimestamp(a.updatedAt);
      const bTime = parseTimestamp(b.updatedAt);
      if (aTime !== bTime) {
        if (aTime === null) return 1;
        if (bTime === null) return -1;
        return (aTime - bTime) * factor;
      }
      return a.name.localeCompare(b.name);
    }

    if (sort.field === "size") {
      if (aFolder === 1) {
        const aSize = a.size ?? -1;
        const bSize = b.size ?? -1;
        if (aSize !== bSize) return (aSize - bSize) * factor;
      }
      return a.name.localeCompare(b.name);
    }

    return a.name.localeCompare(b.name) * factor;
  });
}

export function isSharedWorkspace(
  workspace: Workspace,
  currentUserId?: string | null,
): boolean {
  if (workspace.isDefault) return false;
  if (currentUserId && workspace.ownerUserId) {
    return workspace.ownerUserId !== currentUserId;
  }
  return Boolean(workspace.orgId);
}

export function formatWorkspaceLabel(
  workspace: Workspace,
  labels: {
    defaultLabel: string;
    privateLabel: string;
    shared: string;
    personal: string;
  },
  currentUserId?: string | null,
): string {
  if (workspace.isDefault) {
    return `${labels.defaultLabel} · ${labels.privateLabel}`;
  }
  if (isSharedWorkspace(workspace, currentUserId)) {
    return `${workspace.ownerName || workspace.orgName || labels.shared} · ${workspace.name}`;
  }
  return `${labels.personal} · ${workspace.name}`;
}

export function formatWorkspaceShortLabel(
  workspace: Workspace,
  labels: {
    defaultLabel: string;
    privateLabel: string;
  },
): string {
  if (workspace.isDefault) {
    return `${labels.defaultLabel} · ${labels.privateLabel}`;
  }
  return workspace.name;
}
