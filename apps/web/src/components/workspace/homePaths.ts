import { FolderPathSchema, SETTINGS_FILE } from "@helloovo/shared";
import type { FileEntry } from "../../lib/types";

// Only the personal file root has this presentation. All mutations, ETags,
// shares and terminal paths keep using the existing file root and object keys.
export const OVO = ".ovo";
export const SKILLS = "skills";
export const SKILLS_HOME = "~/.ovo/skills";
export const SKILLS_PAGE = "/mcp?tab=skills";
export const inSkills = (path: string) => path === SKILLS || path.startsWith(SKILLS + "/");
export const homePath = (path: string) => !path ? "~" : (inSkills(path) ? "~/.ovo/" : "~/") + path;
export const skillsLink = (id?: string) => "/workspace?path=" + SKILLS_HOME + (id ? "/" + encodeURIComponent(id) : "");

export function initialDirectory(path: string | null): string[] {
  if (path === "~/.ovo") return ["", OVO];
  if (path === SKILLS_HOME) return ["", OVO, SKILLS];
  if (path?.startsWith(SKILLS_HOME + "/")) {
    const id = path.slice(SKILLS_HOME.length + 1);
    if (!id.includes("/") && !id.startsWith(".") && FolderPathSchema.safeParse(id).success) {
      return ["", OVO, SKILLS, SKILLS + "/" + id];
    }
  }
  return [""];
}

export function homeEntries(entries: readonly FileEntry[], path: string, existing: string): FileEntry[] {
  if (!path) {
    // The logical folder is available even before the first skill is installed.
    const result = entries.filter(file => file.folderId || file.type !== "folder" || ![SKILLS, OVO].includes(file.path));
    return [{ name: OVO, path: OVO, type: "folder", shortcut: "ovo" },
      ...result.map(item => item.name === OVO ? { ...item, name: item.name + " " + existing } : item)];
  }
  if (path === OVO) {
    return [
      { name: SKILLS, path: SKILLS, type: "folder", shortcut: "skills" },
      { name: "settings.json", path: SETTINGS_FILE, type: "file", shortcut: "settings" },
      ...entries.map(item => [SKILLS, "settings.json"].includes(item.name)
        ? { ...item, name: item.name + " " + existing } : item),
    ];
  }
  return path === SKILLS ? entries.filter(item =>
    item.name !== ".index.json" && item.name !== ".builtin-manifest.json") : [...entries];
}

export function protectedName(path: string) {
  return path === SKILLS || path === OVO || path === "skills/.index.json" || path === "skills/.builtin-manifest.json";
}

// Convert the path shown in file move and incoming-folder dialogs back to a relative storage key.
export function homeDestination(value: string) {
  const relative = value.replace(/^~\//, "");
  if (relative.startsWith(".ovo/skills/")) return relative.slice(OVO.length + 1);
  return relative;
}
