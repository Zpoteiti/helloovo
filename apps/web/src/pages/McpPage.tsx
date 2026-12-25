import { useMemo } from "react";
import { Link } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  Brain,
  Code2,
  FileText,
  FolderOpen,
  Globe,
  Plug,
  Search,
  Sparkles,
  WandSparkles,
} from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { BUILTIN_SKILL_DEFS, buildBuiltinSkills } from "../lib/skills";
import type { Skill } from "../lib/types";
import { Badge, Card, PageHeader, Spinner } from "../components/ui";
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

export function McpPage() {
  const { t } = useI18n();
  const skillsQuery = useQuery({
    queryKey: ["skills"],
    queryFn: api.getSkills,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const builtin = useMemo(() => buildBuiltinSkills(t), [t]);

  const skillList = useMemo<Skill[]>(() => {
    const seen = new Set<string>();
    const list: Skill[] = [];
    for (const skill of [...builtin, ...(skillsQuery.data ?? [])]) {
      const key = skill.name.trim().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      list.push(skill);
    }
    return list;
  }, [builtin, skillsQuery.data]);

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-5 px-4 py-6 sm:px-6">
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

        <section className="space-y-3">
          <div>
            <h2 className="text-base font-semibold text-text">{t("mcp.skillsTitle")}</h2>
            <p className="mt-1 text-xs text-muted">{t("mcp.skillsDesc")}</p>
          </div>
          {skillList.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted">
              {skillsQuery.isLoading ? (
                <span className="inline-flex items-center gap-2">
                  <Spinner className="h-4 w-4" />
                  {t("common.loading")}
                </span>
              ) : (
                t("mcp.noSkills")
              )}
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
              {skillList.map((skill, index) => {
                const def = BUILTIN_SKILL_DEFS.find(
                  (item) => t(item.nameKey).toLowerCase() === skill.name.toLowerCase(),
                );
                const Icon = (def && SKILL_ICONS[def.id]) || WandSparkles;
                const source =
                  skill.source === "builtin" || def ? t("mcp.sourceBuiltin") : skill.source;
                return (
                  <div
                    key={`${skill.id ?? index}-${skill.name}`}
                    className="flex flex-col rounded-xl border border-border bg-surface p-4 transition-colors hover:border-border-strong"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="flex h-9 w-9 items-center justify-center rounded-lg border border-accent/20 bg-accent/10 text-accent">
                        <Icon className="h-4 w-4" />
                      </span>
                      {source ? <Badge tone="default">{source}</Badge> : null}
                    </div>
                    <h3 className="mt-3 text-sm font-semibold text-text">{skill.name}</h3>
                    <p className="mt-1 text-xs leading-relaxed text-muted">
                      {skill.description || t("mcp.skill")}
                    </p>
                    {skill.category ? (
                      <span className="mt-3 text-[10px] font-medium tracking-wider text-faint uppercase">
                        {skill.category}
                      </span>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
