import { useMemo, useState } from "react";
import { Link } from "react-router";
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
import { api, errorText } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { Skill } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  Field,
  InlineAlert,
  Input,
  Modal,
  PageHeader,
  Spinner,
  Textarea,
  cn,
} from "../components/ui";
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
  const { t, lang } = useI18n();
  const zh = lang === "zh";
  const queryClient = useQueryClient();
  const skillsQuery = useQuery({
    queryKey: ["skills"],
    queryFn: api.getSkills,
    staleTime: 60_000,
    retry: false,
  });

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<Skill | null>(null);
  const [name, setName] = useState("");
  const [category, setCategory] = useState("Custom");
  const [description, setDescription] = useState("");
  const [content, setContent] = useState("");
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [resettingId, setResettingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [serverMcpOpen, setServerMcpOpen] = useState(true);
  const [clientMcpOpen, setClientMcpOpen] = useState(true);

  const allSkills = skillsQuery.data ?? [];
  const customSkills = useMemo(
    () => allSkills.filter((skill) => skill.source === "user" || skill.source === "agent"),
    [allSkills],
  );
  const builtinSkills = useMemo(
    () => allSkills.filter((skill) => !skill.source || skill.source === "builtin"),
    [allSkills],
  );

  const openCreate = () => {
    setEditing(null);
    setName("");
    setCategory("Custom");
    setDescription("");
    setContent("");
    setError(null);
    setModalOpen(true);
  };

  const openEdit = async (skill: Skill) => {
    setEditing(skill);
    setName(skill.name);
    setCategory(skill.category || "Custom");
    setDescription(skill.description || "");
    setContent(skill.content || "");
    setError(null);
    setModalOpen(true);
    if (skill.id && !skill.content) {
      try {
        const detail = await api.getSkillDetail(skill.id);
        setContent(detail.body ?? detail.content ?? "");
      } catch (err) {
        setError(errorText(err, t("common.error")));
      }
    }
  };

  const handleResetBuiltin = async (id: string) => {
    setResettingId(id);
    setError(null);
    setNotice(null);
    try {
      await api.resetBuiltinSkill(id);
      setNotice(zh ? "已重置为官方默认版本" : "Reset built-in skill to default");
      await queryClient.invalidateQueries({ queryKey: ["skills"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setResettingId(null);
    }
  };

  const handleResetAllBuiltins = async () => {
    setResettingId("__all__");
    setError(null);
    setNotice(null);
    try {
      await api.resetAllBuiltinSkills();
      setNotice(zh ? "已全部重置为官方默认版本" : "All built-in skills reset to default");
      await queryClient.invalidateQueries({ queryKey: ["skills"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setResettingId(null);
    }
  };

  const handleSave = async () => {
    setError(null);
    setNotice(null);
    if (!name.trim()) {
      setError(t("mcp.skillNameRequired"));
      return;
    }
    setSaving(true);
    try {
      if (editing?.id) {
        await api.updateSkill(editing.id, {
          name: name.trim(),
          category: category.trim() || "Custom",
          description: description.trim(),
          content,
        });
        setNotice(t("mcp.skillUpdated"));
      } else {
        await api.createSkill({
          name: name.trim(),
          category: category.trim() || "Custom",
          description: description.trim(),
          content,
        });
        setNotice(t("mcp.skillCreated"));
      }
      setModalOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["skills"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setNotice(null);
    try {
      await api.deleteSkill(id);
      setNotice(t("mcp.skillDeleted"));
      await queryClient.invalidateQueries({ queryKey: ["skills"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setDeletingId(null);
    }
  };

  const renderCard = (skill: Skill, editable: boolean) => {
    const Icon = (skill.id && SKILL_ICONS[skill.id]) || WandSparkles;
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
                onClick={() => void handleResetBuiltin(skill.id!)}
                disabled={resettingId === skill.id}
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
                onClick={() => void openEdit(skill)}
                aria-label={t("common.edit")}
              >
                <Pencil className="h-3.5 w-3.5" />
              </Button>
            ) : null}
            {editable && skill.id ? (
              <Button
                size="iconSm"
                variant="ghost"
                onClick={() => {
                  if (!files || window.confirm(t("mcp.deleteSkillFolder", { name: skill.name }))) {
                    void handleDelete(skill.id!);
                  }
                }}
                disabled={deletingId === skill.id}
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
        <h3 className="mt-3 text-sm font-semibold text-text">{skill.name}</h3>
        <p className="mt-1 flex-1 text-xs leading-relaxed text-muted">
          {skill.description || t("mcp.skill")}
        </p>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2 text-[10px] text-faint">
          {skill.category ? (
            <span className="font-medium tracking-wider uppercase">{skill.category}</span>
          ) : (
            <span />
          )}
          {files > 0 ? (
            <span className="font-mono">{t("mcp.skillFileCount", { count: files })}</span>
          ) : null}
        </div>
      </div>
    );
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-6 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <PageHeader title={t("mcp.title")} subtitle={t("mcp.subtitle")} />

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

        {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

        <section className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-semibold text-text">{t("mcp.mySkillsTitle")}</h2>
              <p className="mt-1 text-xs text-muted">{t("mcp.mySkillsDesc")}</p>
            </div>
            <Button variant="primary" size="sm" onClick={openCreate}>
              <Plus className="h-3.5 w-3.5" />
              {t("mcp.createSkill")}
            </Button>
          </div>
          {customSkills.length === 0 ? (
            <EmptyState
              icon={<WandSparkles className="h-5 w-5" />}
              title={t("mcp.noCustomSkills")}
              description={t("mcp.noCustomSkillsHint")}
              action={
                <Button variant="secondary" size="sm" onClick={openCreate}>
                  <Plus className="h-3.5 w-3.5" />
                  {t("mcp.createSkill")}
                </Button>
              }
            />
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
              disabled={resettingId === "__all__"}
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
      </div>

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editing ? t("mcp.editSkill") : t("mcp.createSkill")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setModalOpen(false)} disabled={saving}>
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
              {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("common.save")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={t("mcp.skillName")}>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t("mcp.skillNamePlaceholder")}
                autoFocus
              />
            </Field>
            <Field label={t("mcp.skillCategory")}>
              <Input
                value={category}
                onChange={(event) => setCategory(event.target.value)}
                placeholder="Custom"
              />
            </Field>
          </div>
          <Field label={t("common.description")}>
            <Input
              value={description}
              onChange={(event) => setDescription(event.target.value)}
              placeholder={t("mcp.skillDescPlaceholder")}
            />
          </Field>
          <Field label={t("mcp.skillContent")}>
            <Textarea
              value={content}
              onChange={(event) => setContent(event.target.value)}
              placeholder={t("mcp.skillContentPlaceholder")}
              rows={6}
              className="font-mono text-xs"
            />
          </Field>
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </div>
      </Modal>
    </div>
  );
}
