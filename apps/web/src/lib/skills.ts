import type { TranslationKey } from "./i18n-en";
import type { Skill } from "./types";

export interface BuiltinSkillDef {
  id: string;
  nameKey: TranslationKey;
  descKey: TranslationKey;
  icon: string;
  category: string;
}

export const BUILTIN_SKILL_DEFS: BuiltinSkillDef[] = [
  {
    id: "composio",
    nameKey: "mcp.skillComposioName",
    descKey: "mcp.skillComposioDesc",
    icon: "composio",
    category: "Apps",
  },
  {
    id: "web-search",
    nameKey: "mcp.skillSearchName",
    descKey: "mcp.skillSearchDesc",
    icon: "search",
    category: "Research",
  },
  {
    id: "documents",
    nameKey: "mcp.skillDocsName",
    descKey: "mcp.skillDocsDesc",
    icon: "docs",
    category: "Files",
  },
  {
    id: "coding-cli",
    nameKey: "mcp.skillCodingName",
    descKey: "mcp.skillCodingDesc",
    icon: "code",
    category: "Developer",
  },
  {
    id: "workspace",
    nameKey: "mcp.skillWorkspaceName",
    descKey: "mcp.skillWorkspaceDesc",
    icon: "workspace",
    category: "Files",
  },
  {
    id: "co-browser",
    nameKey: "mcp.skillBrowserName",
    descKey: "mcp.skillBrowserDesc",
    icon: "browser",
    category: "Desktop",
  },
  {
    id: "memory",
    nameKey: "mcp.skillMemoryName",
    descKey: "mcp.skillMemoryDesc",
    icon: "memory",
    category: "Personal",
  },
];

// Skill frontmatter is written for model discovery. Use concise translated
// copy on cards only while the package still matches its official version.
const officialSkills = new Map<string, Pick<BuiltinSkillDef, "nameKey" | "descKey">>([
  ...BUILTIN_SKILL_DEFS.map(def => [def.id, def] as const),
  ["self-config", { nameKey: "mcp.selfName", descKey: "mcp.selfDesc" }],
  ["configure-models", { nameKey: "mcp.modelsName", descKey: "mcp.modelsDesc" }],
  ["daily-brief", { nameKey: "mcp.briefName", descKey: "mcp.briefDesc" }],
  ["pair-client", { nameKey: "mcp.pairName", descKey: "mcp.pairDesc" }],
]);

export function skillLabel(skill: Skill, t: (key: TranslationKey) => string): Pick<Skill, "name" | "description"> {
  const def = skill.source === "builtin" && (skill.builtinStatus === "official" || skill.builtinStatus === "deleted")
    && skill.id && officialSkills.get(skill.id);
  return def ? { name: t(def.nameKey), description: t(def.descKey) } : skill;
}

export function buildBuiltinSkills(
  t: (key: TranslationKey, vars?: Record<string, string | number>) => string,
): Skill[] {
  return BUILTIN_SKILL_DEFS.map((def) => ({
    id: def.id,
    name: t(def.nameKey),
    description: t(def.descKey),
    category: def.category,
    source: "builtin",
  }));
}
