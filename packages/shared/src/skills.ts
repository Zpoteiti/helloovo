export type BuiltinSkillStatus = "official" | "customized" | "customized_outdated" | "deleted";

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  category?: string;
  path: string;
  source: "builtin" | "user" | "agent";
  enabled?: boolean;
  builtinStatus?: BuiltinSkillStatus;
  /** Relative path preview. Only SKILL.md at the package root is the entry point. */
  supportingFiles?: string[];
  /** Total number of supporting files, including those beyond the preview. */
  supportingFileCount?: number;
}
