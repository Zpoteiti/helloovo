import { useMemo, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Brain,
  ChevronDown,
  Code2,
  FileText,
  FolderOpen,
  Globe,
  Pencil,
  Plug,
  Plus,
  RotateCcw,
  Search,
  Sparkles,
  Trash2,
  WandSparkles,
} from "lucide-react";
import { api, ApiError, errorText } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { skillLabel } from "../lib/skills";
import type { Skill } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  Modal,
  PageHeader,
  Spinner,
  Switch,
  Textarea,
  Tabs,
  cn,
} from "../components/ui";
import { SKILLS_HOME, skillsLink } from "../components/workspace/homePaths";
import { McpServerSection } from "../components/McpServerSection";
import { DeviceMcpAccordion } from "../components/DeviceMcpAccordion";

const SKILL_ICONS: Record<string, typeof Plug> = {
  composio: Plug,
  "web-search": Search,
  documents: FileText,
  "coding-cli": Code2,
  workspace: FolderOpen,
  "co-browser": Globe,
  memory: Brain,
};

function sourceBadge(
  source: string | null | undefined,
  t: (k: "mcp.sourceBuiltin" | "mcp.sourceUser" | "mcp.sourceAgent") => string,
) {
  if (source === "agent") return { label: t("mcp.sourceAgent"), tone: "info" as const };
  if (source === "user") return { label: t("mcp.sourceUser"), tone: "accent" as const };
  return { label: t("mcp.sourceBuiltin"), tone: "default" as const };
}

export function McpPage() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const mcp = params.get("tab") === "mcp";
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-6 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <PageHeader title={t("mcp.title")} subtitle={t("mcp.subtitle")} />

        <Tabs value={mcp ? "mcp" : "skills"} onChange={tab => {
          const next = new URLSearchParams(params);
          next.set("tab", tab);
          setParams(next, { replace: true });
        }} items={[
          { id: "skills", label: t("panel.skills"), icon: <WandSparkles className="size-4" /> },
          { id: "mcp", label: "MCP", icon: <Plug className="size-4" /> },
        ]} />

        {mcp ? <Connections /> : <Skills />}
      </div>
    </div>
  );
}

function Skills() {
  const { t, lang } = useI18n();
  const zh = lang === "zh";
  const queryClient = useQueryClient();
  const refreshSkills = () => Promise.all(["skills", "files", "fileContent", "computer"]
    .map(key => queryClient.invalidateQueries({ queryKey: [key] })));
  const skillsQuery = useQuery({
    queryKey: ["skills"],
    queryFn: api.getSkills,
    staleTime: 0,
    retry: false,
  });

  const [modalOpen, setModalOpen] = useState(false);
  const [opening, setOpening] = useState<string>();
  const [editing, setEditing] = useState<Skill | null>(null);
  const [editingEtag, setEditingEtag] = useState<string | undefined>(undefined);
  const [frontmatterError, setFrontmatterError] = useState<string | undefined>(undefined);
  const [initial, setInitial] = useState<{
    name: string;
    category: string;
    description: string;
    content: string;
    enabled: boolean;
  } | null>(null);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("Custom");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [enabled, setEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const normalizeEol = (value: string) => value.replace(/\r\n/g, "\n");
  const hasChanges = Boolean(
    !editing ||
      !initial ||
      name.trim() !== initial.name ||
      (category.trim() || "Custom") !== initial.category ||
      normalizeEol(description) !== normalizeEol(initial.description) ||
      normalizeEol(content) !== normalizeEol(initial.content) ||
      enabled !== initial.enabled,
  );

  const allSkills = skillsQuery.data ?? [];
  const customSkills = useMemo(
    () => allSkills.filter((skill) => skill.source === "user" || skill.source === "agent"),
    [allSkills],
  );
  const builtinSkills = useMemo(
    () => allSkills.filter((skill) => !skill.source || skill.source === "builtin"),
    [allSkills],
  );

  const applyDetail = (skill: Skill, detail: Awaited<ReturnType<typeof api.getSkillDetail>>) => {
    const nextName = detail.name ?? skill.name;
    const nextCategory = detail.category || "Custom";
    const nextDescription = detail.description ?? "";
    const nextContent = detail.frontmatterError ? (detail.content ?? "") : (detail.body ?? detail.content ?? "");
    const nextEnabled = detail.enabled !== false;
    setEditing(skill);
    setEditingEtag(detail.etag);
    setFrontmatterError(detail.frontmatterError);
    setInitial({
      name: nextName,
      category: nextCategory,
      description: nextDescription,
      content: nextContent,
      enabled: nextEnabled,
    });
    setName(nextName);
    setCategory(nextCategory);
    setDescription(nextDescription);
    setContent(nextContent);
    setEnabled(nextEnabled);
    setConflict(false);
    setError(null);
  };

  const openCreate = () => {
    setEditing(null);
    setEditingEtag(undefined);
    setFrontmatterError(undefined);
    setInitial(null);
    setConflict(false);
    setName("");
    setCategory("Custom");
    setDescription("");
    setContent("");
    setEnabled(true);
    setError(null);
    setModalOpen(true);
  };

  const openEdit = async (skill: Skill) => {
    if (!skill.id || opening) return;
    setOpening(skill.id);
    setError(null);
    setNotice(null);
    try {
      // Never offer a blank editable draft while a package's instructions are still loading.
      const detail = await api.getSkillDetail(skill.id);
      applyDetail(skill, detail);
      setModalOpen(true);
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setOpening(undefined);
    }
  };

  const reloadEditing = async () => {
    if (!editing?.id || reloading || saving) return;
    if (!frontmatterError && hasChanges && !window.confirm(t("computer.discard"))) return;
    setReloading(true);
    setError(null);
    try {
      const detail = await api.getSkillDetail(editing.id);
      applyDetail(editing, detail);
      await refreshSkills();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setReloading(false);
    }
  };

  const closeModal = () => {
    if (saving || reloading) return;
    if (editing && !frontmatterError && hasChanges && !window.confirm(t("computer.discard"))) return;
    setModalOpen(false);
    if (conflict) void refreshSkills();
  };

  const handleResetBuiltin = async (id: string, name: string) => {
    if (!window.confirm(t("mcp.confirmReset", { name }))) return;
    setResettingId(id);
    setError(null);
    setNotice(null);
    try {
      await api.resetBuiltinSkill(id);
      setNotice(zh ? "已重置为官方默认版本" : "Reset built-in skill to default");
      await refreshSkills();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setResettingId(null);
    }
  };

  const handleResetAllBuiltins = async () => {
    if (!window.confirm(t("mcp.confirmResetAll"))) return;
    setResettingId("__all__");
    setError(null);
    setNotice(null);
    try {
      await api.resetAllBuiltinSkills();
      setNotice(zh ? "已全部重置为官方默认版本" : "All built-in skills reset to default");
      await refreshSkills();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setResettingId(null);
    }
  };

  const handleSave = async () => {
    if (saving || reloading) return;
    setError(null);
    setNotice(null);
    if (editing && (frontmatterError || conflict || !hasChanges)) return;
    if (!name.trim()) {
      setError(t("mcp.skillNameRequired"));
      return;
    }
    setSaving(true);
    try {
      if (editing?.id && initial) {
        const nextName = name.trim();
        const nextCategory = category.trim() || "Custom";
        const patch: {
          name?: string;
          category?: string;
          description?: string;
          content?: string;
          enabled?: boolean;
        } = {};
        if (nextName !== initial.name) patch.name = nextName;
        if (nextCategory !== initial.category) patch.category = nextCategory;
        if (normalizeEol(description) !== normalizeEol(initial.description)) patch.description = description;
        if (normalizeEol(content) !== normalizeEol(initial.content)) patch.content = content;
        if (enabled !== initial.enabled) patch.enabled = enabled;
        const saved = await api.updateSkill(editing.id, patch, editingEtag);
        setEditingEtag(saved.etag);
        setConflict(false);
        setNotice(t("mcp.skillUpdated"));
      } else {
        await api.createSkill({
          name: name.trim(),
          category: category.trim() || "Custom",
          description,
          content,
        });
        setNotice(t("mcp.skillCreated"));
      }
      setModalOpen(false);
      await refreshSkills();
    } catch (err) {
      if (err instanceof ApiError && err.status === 412) {
        setConflict(true);
        setError(t("mcp.skillChanged"));
      } else {
        setError(errorText(err, t("common.error")));
      }
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setNotice(null);
    try {
      await api.deleteSkill(id, allSkills.find(skill => skill.id === id)?.etag);
      setNotice(t("mcp.skillDeleted"));
      await refreshSkills();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setDeletingId(null);
    }
  };

  const renderCard = (skill: Skill, editable: boolean) => {
    const Icon = (skill.id && SKILL_ICONS[skill.id]) || WandSparkles;
    const { name, description } = skillLabel(skill, t);
    const files = skill.supportingFileCount ?? skill.supportingFiles?.length ?? 0;
    const badge = sourceBadge(skill.source, t);
    const isBuiltin = skill.source === "builtin";
    const canReset =
      isBuiltin &&
      Boolean(skill.id) &&
      skill.builtinStatus &&
      skill.builtinStatus !== "official";
    return (
      <div
        key={skill.id ?? skill.name}
        className="flex min-w-0 flex-col rounded-xl border border-border bg-surface p-3.5 transition-colors hover:border-border-strong sm:p-4"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 text-accent">
            <Icon className="h-4 w-4" />
          </span>
          <div className="flex flex-wrap items-center justify-end gap-1.5">
            <Badge tone={badge.tone}>{badge.label}</Badge>
            {skill.enabled === false && skill.builtinStatus !== "deleted" ? (
              <Badge tone="warning">{t("mcp.skillDisabled")}</Badge>
            ) : null}
            {skill.builtinStatus === "customized_outdated" ? (
              <Badge tone="warning">{zh ? "有新版 · 已自定义" : "Update · Customized"}</Badge>
            ) : skill.builtinStatus === "customized" ? (
              <Badge tone="info">{zh ? "已自定义" : "Customized"}</Badge>
            ) : skill.builtinStatus === "deleted" ? (
              <Badge tone="danger">{zh ? "已删除" : "Deleted"}</Badge>
            ) : null}
            {canReset && skill.id ? (
              <Button
                size="iconSm"
                variant="ghost"
                onClick={() => void handleResetBuiltin(skill.id!, name)}
                disabled={Boolean(opening || resettingId)}
                title={zh ? "重置为官方默认版本" : "Reset to official default"}
                aria-label={zh ? "重置为官方默认版本" : "Reset to official default"}
              >
                {resettingId === skill.id ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <RotateCcw className="h-3.5 w-3.5" />
                )}
              </Button>
            ) : null}
            {skill.id && skill.builtinStatus !== "deleted" ? (
              <Button
                size="iconSm"
                variant="ghost"
                disabled={Boolean(opening || resettingId || deletingId === skill.id)} onClick={() => void openEdit(skill)}
                aria-label={t("common.edit")}
              >
                {opening === skill.id ? <Spinner className="size-3.5" /> : <Pencil className="size-3.5" />}
              </Button>
            ) : null}
            {editable && skill.id ? (
              <Button
                size="iconSm"
                variant="ghost"
                onClick={() => {
                  if (window.confirm(t("mcp.deleteSkillFolder", { name }))) {
                    void handleDelete(skill.id!);
                  }
                }}
                disabled={deletingId === skill.id || opening === skill.id}
                aria-label={t("common.delete")}
              >
                {deletingId === skill.id ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
              </Button>
            ) : null}
          </div>
        </div>
        <h3 className="mt-3 text-sm font-semibold break-words text-text">{name}</h3>
        <p className="mt-1 flex-1 text-xs leading-relaxed break-words text-muted">
          {description || t("mcp.skill")}
        </p>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[10px] text-faint">
          {skill.category && skill.category.toLowerCase() !== "custom" ? (
            <span className="min-w-0 break-words font-medium tracking-wider uppercase">{skill.category}</span>
          ) : (
            <span />
          )}
          {skill.id && skill.builtinStatus !== "deleted" && <Link
            to={skillsLink(skill.id)} title={SKILLS_HOME + "/" + skill.id}
            aria-label={t("mcp.openSkillFolder", { name })}
            className="inline-flex items-center gap-1.5 rounded-md py-1 text-xs text-accent hover:underline">
            <FolderOpen className="size-3.5" />
            {files ? t("mcp.skillFileCount", { count: files }) : t("workspace.openFolder")}
          </Link>}
        </div>
      </div>
    );
  };

  return <>
    {error && !modalOpen && <InlineAlert tone="error">{error}</InlineAlert>}
    {skillsQuery.isError && <InlineAlert tone="error">{t("common.networkError")}{" "}
      <button className="underline" onClick={() => void skillsQuery.refetch()}>{t("common.retry")}</button>
    </InlineAlert>}
    {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-text">{t("mcp.mySkillsTitle")}</h2>
          <p className="mt-1 text-xs text-muted">{t("mcp.mySkillsDesc")}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Link to={skillsLink()} className="inline-flex items-center gap-2 font-mono text-xs text-accent hover:underline">
            <FolderOpen className="size-4" />{SKILLS_HOME}
          </Link>
          <Button variant="primary" size="sm" onClick={openCreate} disabled={Boolean(opening)}>
            <Plus className="h-3.5 w-3.5" />
            {t("mcp.createSkill")}
          </Button>
        </div>
      </div>
      {skillsQuery.isLoading ? <Spinner /> : skillsQuery.isError ? null : customSkills.length === 0 ? (
        <p className="rounded-xl border border-dashed border-border bg-surface/40 px-4 py-4 text-sm text-muted">
          {t("mcp.noCustomSkillsHint")}
        </p>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {customSkills.map((skill) => renderCard(skill, true))}
        </div>
      )}
    </section>

    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold text-text">{t("mcp.skillsTitle")}</h2>
          <p className="mt-1 text-xs text-muted">{t("mcp.skillsDesc")}</p>
        </div>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => void handleResetAllBuiltins()}
          disabled={Boolean(opening || resettingId || skillsQuery.isLoading || skillsQuery.isError)}
        >
          {resettingId === "__all__" ? (
            <Spinner className="h-3.5 w-3.5" />
          ) : (
            <RotateCcw className="h-3.5 w-3.5" />
          )}
          {zh ? "全部重置为默认" : "Reset all built-ins"}
        </Button>
      </div>
      {skillsQuery.isLoading ? (
        <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
          <span className="inline-flex items-center gap-2">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </span>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {builtinSkills.map((skill) => renderCard(skill, false))}
        </div>
      )}
    </section>

    <Modal
      open={modalOpen}
      onClose={closeModal}
      title={editing ? t("mcp.editSkill") : t("mcp.createSkill")}
      footer={
        <>
          {editing?.id && (conflict || frontmatterError) ? (
            <Button variant="secondary" onClick={() => void reloadEditing()} disabled={saving || reloading}>
              {reloading ? <Spinner className="h-3.5 w-3.5" /> : <RotateCcw className="h-3.5 w-3.5" />}
              {t("mcp.skillReloadLatest")}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={closeModal} disabled={saving || reloading}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={() => void handleSave()}
            disabled={saving || reloading || Boolean(editing && (frontmatterError || conflict || !hasChanges))}
          >
            {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("common.save")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {editing && frontmatterError ? (
          <>
            <InlineAlert tone="error">
              {t("mcp.skillFrontmatterInvalid", { error: frontmatterError })}
              {editing.id ? (
                <>
                  {" "}
                  <Link to={skillsLink(editing.id)} className="underline">
                    {t("workspace.openFolder")}
                  </Link>
                </>
              ) : null}
            </InlineAlert>
            <Textarea
              value={content}
              readOnly
              rows={10}
              className="font-mono text-xs"
            />
          </>
        ) : (
          <>
            {editing ? (
              <div className="flex items-center justify-between gap-3 rounded-lg border border-border bg-surface2/40 px-3 py-2">
                <span className="text-sm text-text">
                  {enabled ? t("mcp.skillEnabled") : t("mcp.skillDisabled")}
                </span>
                <Switch
                  checked={enabled}
                  onChange={setEnabled}
                  disabled={saving || reloading}
                  label={t("mcp.skillEnabled")}
                />
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t("mcp.skillName")}>
                <Input
                  value={name}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={t("mcp.skillNamePlaceholder")}
                  disabled={saving || reloading}
                  autoFocus
                />
              </Field>
              <Field label={t("mcp.skillCategory")}>
                <Input
                  value={category}
                  onChange={(event) => setCategory(event.target.value)}
                  placeholder="Custom"
                  disabled={saving || reloading}
                />
              </Field>
            </div>
            <Field label={t("common.description")}>
              <Textarea
                value={description}
                onChange={(event) => setDescription(event.target.value)}
                placeholder={t("mcp.skillDescPlaceholder")}
                disabled={saving || reloading}
                rows={3}
              />
            </Field>
            <Field label={t("mcp.skillContent")}>
              <Textarea
                value={content}
                onChange={(event) => setContent(event.target.value)}
                placeholder={t("mcp.skillContentPlaceholder")}
                disabled={saving || reloading}
                rows={6}
                className="font-mono text-xs"
              />
            </Field>
          </>
        )}
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      </div>
    </Modal>
  </>;
}

function Connections() {
  const { t, lang } = useI18n();
  const zh = lang === "zh";
  const [serverMcpOpen, setServerMcpOpen] = useState(true);
  const [clientMcpOpen, setClientMcpOpen] = useState(true);
  return <>
    <Card className="min-w-0 overflow-hidden">
      <button
        type="button"
        onClick={() => setServerMcpOpen((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface2/40 sm:px-5 sm:py-4"
        aria-expanded={serverMcpOpen}
      >
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-text">
            {zh ? "服务端 MCP" : "Server MCP"}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted">{t("mcp.personalDesc")}</p>
        </div>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-faint transition-transform",
            serverMcpOpen && "rotate-180",
          )}
        />
      </button>
      {serverMcpOpen ? (
        <div className="border-t border-border/70 p-3.5 sm:p-5">
          <McpServerSection scope="personal" orgId={null} />
        </div>
      ) : null}
    </Card>

    <Card className="min-w-0 overflow-hidden">
      <button
        type="button"
        onClick={() => setClientMcpOpen((prev) => !prev)}
        className="flex w-full cursor-pointer items-center justify-between gap-3 px-4 py-3.5 text-left transition-colors hover:bg-surface2/40 sm:px-5 sm:py-4"
        aria-expanded={clientMcpOpen}
      >
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-text">
            {zh ? "已配对设备 MCP" : "Paired Device MCP"}
          </h2>
          <p className="mt-0.5 text-xs leading-relaxed text-muted">
            {zh
              ? "仅显示在线且已配置本地 MCP 的自有设备，点击设备展开查看或授权。"
              : "Online owned devices with configured local MCP servers. Click a device to expand."}
          </p>
        </div>
        <ChevronDown
          className={cn(
            "h-4 w-4 shrink-0 text-faint transition-transform",
            clientMcpOpen && "rotate-180",
          )}
        />
      </button>
      {clientMcpOpen ? (
        <div className="border-t border-border/70 p-3.5 sm:p-5">
          <DeviceMcpAccordion />
        </div>
      ) : null}
    </Card>

    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface2/40 px-4 py-3 text-xs text-muted">
      <span>{t("mcp.orgNote")}</span>
      <Link
        to="/organizations"
        className="inline-flex items-center gap-1.5 font-medium text-accent hover:underline"
      >
        <Sparkles className="h-3.5 w-3.5" />
        {t("mcp.orgNoteLink")}
      </Link>
    </div>
  </>;
}
