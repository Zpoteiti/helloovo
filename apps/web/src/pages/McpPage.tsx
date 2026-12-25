import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Brain,
  Code2,
  FileText,
  FolderOpen,
  Globe,
  Pencil,
  Plug,
  Plus,
  Search,
  Sparkles,
  Trash2,
  WandSparkles,
} from "lucide-react";
import { api } from "../lib/api";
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
} from "../components/ui";
import { McpServerSection } from "../components/McpServerSection";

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
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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

  const openEdit = (skill: Skill) => {
    setEditing(skill);
    setName(skill.name);
    setCategory(skill.category || "Custom");
    setDescription(skill.description || "");
    setContent(skill.content || "");
    setError(null);
    setModalOpen(true);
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
      setError(err instanceof Error ? err.message : t("common.error"));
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
      setError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setDeletingId(null);
    }
  };

  const renderCard = (skill: Skill, editable: boolean) => {
    const Icon = (skill.id && SKILL_ICONS[skill.id]) || WandSparkles;
    const badge = sourceBadge(skill.source, t);
    return (
      <div
        key={skill.id ?? skill.name}
        className="flex flex-col rounded-xl border border-border bg-surface p-4 transition-colors hover:border-border-strong"
      >
        <div className="flex items-start justify-between gap-2">
          <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 text-accent">
            <Icon className="h-4 w-4" />
          </span>
          <div className="flex items-center gap-1.5">
            <Badge tone={badge.tone}>{badge.label}</Badge>
            {editable && skill.id ? (
              <>
                <Button
                  size="iconSm"
                  variant="ghost"
                  onClick={() => openEdit(skill)}
                  aria-label={t("common.edit")}
                >
                  <Pencil className="h-3.5 w-3.5" />
                </Button>
                <Button
                  size="iconSm"
                  variant="ghost"
                  onClick={() => void handleDelete(skill.id!)}
                  disabled={deletingId === skill.id}
                  aria-label={t("common.delete")}
                >
                  {deletingId === skill.id ? (
                    <Spinner className="h-3.5 w-3.5" />
                  ) : (
                    <Trash2 className="h-3.5 w-3.5" />
                  )}
                </Button>
              </>
            ) : null}
          </div>
        </div>
        <h3 className="mt-3 text-sm font-semibold text-text">{skill.name}</h3>
        <p className="mt-1 flex-1 text-xs leading-relaxed text-muted">
          {skill.description || t("mcp.skill")}
        </p>
        {skill.category ? (
          <span className="mt-3 text-[10px] font-medium tracking-wider text-faint uppercase">
            {skill.category}
          </span>
        ) : null}
      </div>
    );
  };

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-6 px-4 py-6 sm:px-6">
        <PageHeader title={t("mcp.title")} subtitle={t("mcp.subtitle")} />

        <Card className="p-5">
          <div className="mb-4">
            <h2 className="text-base font-semibold text-text">{t("mcp.personalTitle")}</h2>
            <p className="mt-1 text-xs leading-relaxed text-muted">{t("mcp.personalDesc")}</p>
          </div>
          <McpServerSection scope="personal" orgId={null} />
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
          <div>
            <h2 className="text-base font-semibold text-text">{t("mcp.skillsTitle")}</h2>
            <p className="mt-1 text-xs text-muted">{t("mcp.skillsDesc")}</p>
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
