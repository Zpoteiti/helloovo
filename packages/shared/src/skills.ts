import { FolderPathSchema } from "./folders.js";
import { SKILLS_DIR } from "./home.js";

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
  etag?: string;
  /** Relative path preview. Only SKILL.md at the package root is the entry point. */
  supportingFiles?: string[];
  /** Total number of supporting files, including those beyond the preview. */
  supportingFileCount?: number;
}

export interface SkillsInitialization { changed: boolean }

export interface SkillDetail extends SkillSummary {
  content: string;
  body: string;
  frontmatterError?: string;
}

const LONE_SURROGATE_RE =
  /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/;

export function isValidSkillId(raw: string): boolean {
  if (!raw || raw.includes("/") || raw.startsWith(".")) return false;
  if (LONE_SURROGATE_RE.test(raw)) return false;
  return FolderPathSchema.safeParse(`${SKILLS_DIR}/${raw}`).success;
}
