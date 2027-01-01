import {
  FolderPathSchema, SETTINGS_FILE, SKILLS_DIR, isHomeFile, isSkillMetadata, isSkillPath, homeRelativePath,
} from "@helloovo/shared";
import type { FileEntry } from "../../lib/types";

export const OVO = ".ovo";
export const SKILLS_HOME = "~/" + SKILLS_DIR;
export const SKILLS_PAGE = "/mcp?tab=skills";
export const inSkills = isSkillPath;
export const homePath = (path: string) => path ? "~/" + path : "~";
export const skillsLink = (id?: string) => "/workspace?path=" + SKILLS_HOME + (id ? "/" + encodeURIComponent(id) : "");
export const homeDestination = homeRelativePath;
export const protectedName = (path: string) => !isHomeFile(path);

export function initialDirectory(path: string | null): string[] {
  if (path === "~/.ovo") return ["", OVO];
  if (path === SKILLS_HOME) return ["", OVO, SKILLS_DIR];
  if (path?.startsWith(SKILLS_HOME + "/")) {
    const id = path.slice(SKILLS_HOME.length + 1);
    const directory = SKILLS_DIR + "/" + id;
    if (!id.includes("/") && !id.startsWith(".") && FolderPathSchema.safeParse(directory).success) {
      return ["", OVO, SKILLS_DIR, directory];
    }
  }
  return [""];
}

// Keep real file paths unchanged. Only settings opens a server-backed editor.
export function homeEntries(entries: readonly FileEntry[], path: string): FileEntry[] {
  if (path === SKILLS_DIR) return entries.filter(item => !isSkillMetadata(item.path));
  if (path && path !== OVO) return [...entries];
  const rows = entries.map(item => {
    if (item.folderId || item.type !== "folder") return item;
    if (item.path === OVO || item.path === SKILLS_DIR) return { ...item, systemEntry: "directory" as const };
    return item;
  });
  if (path === OVO) rows.push({ name: "settings.json", path: SETTINGS_FILE, type: "file", systemEntry: "settings" });
  return rows;
}
