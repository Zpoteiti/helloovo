import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Share2, Trash2 } from "lucide-react";
import { api, errorText } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { ResourceShareEntry } from "../lib/types";
import { Badge, Button, Field, InlineAlert, Modal, Select, Spinner } from "./ui";

export type ShareableResourceType =
  | "device"
  | "workspace"
  | "folder"
  | "mcp_server"
  | "provider_credential";

const ROLE_OPTIONS_BY_TYPE: Record<
  ShareableResourceType,
  Array<"viewer" | "editor" | "operator" | "admin">
> = {
  device: ["operator", "viewer", "admin"],
  workspace: ["viewer", "editor", "admin"],
  folder: ["viewer", "editor"],
  mcp_server: ["operator", "viewer", "admin"],
  provider_credential: ["operator", "viewer"],
};

export async function saveResourceShares(params: {
  resourceType: ShareableResourceType;
  resourceId: string;
  ensureResourceId?: () => Promise<string>;
  draft: ReadonlyArray<Pick<ResourceShareEntry, "targetType" | "targetId" | "role">>;
  getShares: typeof api.getResourceShares;
  putShares: typeof api.putResourceShares;
}): Promise<
  | { status: "noop" }
  | { status: "conflict"; id: string; shares: ResourceShareEntry[] }
  | { status: "saved"; id: string; shares: ResourceShareEntry[] }
> {
  const sharesInput = params.draft.map((item) => ({
    targetType: item.targetType,
    targetId: item.targetId,
    role: item.role,
  }));
  let id = params.resourceId;
  if (!id) {
    if (!params.ensureResourceId || sharesInput.length === 0) return { status: "noop" };
    id = await params.ensureResourceId();
    const existing = await params.getShares(params.resourceType, id);
    if (existing.length > 0) return { status: "conflict", id, shares: existing };
  }
  const { shares } = await params.putShares(params.resourceType, id, sharesInput);
  return { status: "saved", id, shares };
}

export function ResourceShareDialog({
  open,
  onClose,
  resourceType,
  resourceId,
  resourceName,
  ensureResourceId,
  onSaved,
}: {
  open: boolean;
  onClose: () => void;
  resourceType: ShareableResourceType;
  resourceId: string;
  resourceName: string;
  ensureResourceId?: () => Promise<string>;
  onSaved?: () => void;
}) {
  const { t, lang } = useI18n();
  const queryClient = useQueryClient();
  const zh = lang === "zh";
  const roles = ROLE_OPTIONS_BY_TYPE[resourceType];

  const [edits, setEdits] = useState<ResourceShareEntry[]>();
  const [resolvedId, setResolvedId] = useState("");
  const [targetType, setTargetType] = useState<"org" | "org_group" | "user">("org");
  const [targetId, setTargetId] = useState("");
  const [role, setRole] = useState<"viewer" | "editor" | "operator" | "admin">(roles[0]!);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const effectiveId = resourceId || resolvedId;
  const needsEnsure = !effectiveId && Boolean(ensureResourceId);

  const targetsQuery = useQuery({
    queryKey: ["shareTargets"],
    queryFn: api.getShareTargets,
    enabled: open,
    retry: false,
  });

  const sharesQuery = useQuery({
    queryKey: ["shares", resourceType, effectiveId],
    queryFn: () => api.getResourceShares(resourceType, effectiveId),
    enabled: open && Boolean(effectiveId),
    retry: false,
  });

  const draft = edits ?? sharesQuery.data ?? [];
  const ready = needsEnsure || (sharesQuery.isSuccess && !sharesQuery.isFetching);
  useEffect(() => {
    setEdits(undefined);
    setResolvedId("");
  }, [open, resourceType, resourceId]);

  useEffect(() => {
    if (!open) {
      setError(null);
      setTargetId("");
      setRole(roles[0]!);
    }
  }, [open, resourceType]);

  const targets = targetsQuery.data;
  const options =
    targetType === "org"
      ? (targets?.orgs ?? []).map((o) => ({ id: o.id, label: o.name }))
      : targetType === "org_group"
        ? (targets?.groups ?? []).map((g) => ({
            id: g.id,
            label: g.orgName ? `${g.orgName} / ${g.name}` : g.name,
          }))
        : (targets?.users ?? []).map((u) => ({
            id: u.id,
            label: `${u.label} (${u.email})`,
          }));

  useEffect(() => {
    if (!targetId && options.length > 0) setTargetId(options[0]!.id);
    else if (targetId && !options.some((o) => o.id === targetId)) {
      setTargetId(options[0]?.id ?? "");
    }
  }, [targetType, targets]);

  const addEntry = () => {
    if (!targetId) return;
    const option = options.find((o) => o.id === targetId);
    setEdits([
      ...draft.filter((item) => item.targetType !== targetType || item.targetId !== targetId),
      { targetType, targetId, role, targetLabel: option?.label ?? targetId },
    ]);
  };

  const removeEntry = (entry: ResourceShareEntry) => {
    setEdits(draft.filter(
      (item) => item.targetType !== entry.targetType || item.targetId !== entry.targetId,
    ));
  };

  const handleSave = async () => {
    if (saving || !ready) return;
    setSaving(true);
    setError(null);
    try {
      const result = await saveResourceShares({
        resourceType,
        resourceId: effectiveId,
        ensureResourceId,
        draft,
        getShares: api.getResourceShares,
        putShares: (kind, id, shares) => api.putResourceShares(kind, id, shares, needsEnsure),
      });
      if (result.status === "noop") {
        onClose();
        return;
      }
      const queryKey = ["shares", resourceType, result.id];
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData(queryKey, result.shares);
      if (result.status === "conflict") {
        setResolvedId(result.id);
        setEdits(undefined);
        setError(t("computer.shareConflict"));
        return;
      }
      onSaved?.();
      onClose();
    } catch (err) {
      setError(errorText(err, zh ? "保存共享设置失败" : "Failed to save sharing settings"));
    } finally {
      setSaving(false);
    }
  };

  const targetTypeLabel = (tt: ResourceShareEntry["targetType"]) => {
    if (tt === "org") return zh ? "组织" : "Org";
    if (tt === "org_group") return zh ? "用户组" : "Group";
    return zh ? "成员" : "Member";
  };

  return (
    <Modal
      open={open}
      onClose={() => !saving && onClose()}
      title={zh ? `共享「${resourceName}」` : `Share "${resourceName}"`}
      description={
        resourceType === "folder" ? t("computer.shareHint") : zh
          ? "仅可共享给你所在的组织、用户组或同组织成员；模型密钥不会向他人明文暴露。"
          : "Share with your organizations, groups, or fellow org members. API keys are never exposed."
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {zh ? "取消" : "Cancel"}
          </Button>
          <Button variant="primary" onClick={() => void handleSave()} disabled={saving || !ready || (needsEnsure && draft.length === 0)}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : <Share2 className="h-3.5 w-3.5" />}
            {zh ? "保存" : "Save"}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        {resourceType === "workspace" || resourceType === "folder" ? (
          <p className="text-xs leading-relaxed text-muted">
            {t("workspace.shareQuotaNote")}
          </p>
        ) : null}
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

        <div className="grid gap-2 rounded-xl border border-border bg-surface2/40 p-3 sm:grid-cols-[100px_1fr_110px_auto] sm:items-end">
          <Field label={zh ? "对象类型" : "Type"}>
            <Select
              value={targetType}
              onChange={(event) => {
                setTargetType(event.target.value as "org" | "org_group" | "user");
                setTargetId("");
              }}
              className="h-8 text-xs"
            >
              <option value="org">{zh ? "组织" : "Org"}</option>
              <option value="org_group">{zh ? "用户组" : "Group"}</option>
              <option value="user">{zh ? "成员" : "Member"}</option>
            </Select>
          </Field>
          <Field label={zh ? "选择对象" : "Target"}>
            <Select
              value={targetId}
              onChange={(event) => setTargetId(event.target.value)}
              disabled={options.length === 0}
              className="h-8 text-xs"
            >
              {options.length === 0 ? (
                <option value="">{zh ? "无可选对象" : "None available"}</option>
              ) : (
                options.map((opt) => (
                  <option key={opt.id} value={opt.id}>
                    {opt.label}
                  </option>
                ))
              )}
            </Select>
          </Field>
          <Field label={zh ? "角色" : "Role"}>
            <Select
              value={role}
              onChange={(event) =>
                setRole(event.target.value as "viewer" | "editor" | "operator" | "admin")
              }
              className="h-8 text-xs"
            >
              {roles.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </Select>
          </Field>
          <Button size="sm" variant="secondary" onClick={addEntry} disabled={saving || !ready || !targetId}>
            <Plus className="h-3.5 w-3.5" />
            {zh ? "添加" : "Add"}
          </Button>
        </div>

        {sharesQuery.isError || targetsQuery.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : sharesQuery.isLoading || targetsQuery.isLoading ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted">
            <Spinner className="h-3.5 w-3.5" />
            {zh ? "加载中..." : "Loading..."}
          </div>
        ) : draft.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
            {zh ? "仅自己可见（暂未共享）" : "Private — not shared with anyone yet"}
          </p>
        ) : (
          <div className="space-y-2">
            {draft.map((entry) => (
              <div
                key={`${entry.targetType}:${entry.targetId}`}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface2/40 px-3 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <Badge tone="default">{targetTypeLabel(entry.targetType)}</Badge>
                  <span className="truncate text-xs font-medium text-text">
                    {entry.targetLabel || entry.targetId}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  <Select
                    value={entry.role}
                    disabled={saving || !ready}
                    onChange={(event) => {
                      const nextRole = event.target.value as ResourceShareEntry["role"];
                      setEdits(
                        draft.map((item) =>
                          item.targetType === entry.targetType && item.targetId === entry.targetId
                            ? { ...item, role: nextRole }
                            : item,
                        ),
                      );
                    }}
                    className="h-7 w-auto text-xs"
                  >
                    {roles.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </Select>
                  <Button
                    size="iconSm"
                    variant="ghost"
                    disabled={saving || !ready}
                    onClick={() => removeEntry(entry)}
                    title={zh ? "撤销共享" : "Revoke"}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}
