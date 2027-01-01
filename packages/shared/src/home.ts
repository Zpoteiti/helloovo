/** One physical root for cloud shells, file APIs, and file-backed skills. */
export const CLOUD_HOME = "/home/ovo";
export const SKILLS_DIR = ".ovo/skills";
export const SKILLS_INDEX_REL = SKILLS_DIR + "/.index.json";
export const BUILTIN_MANIFEST_REL = SKILLS_DIR + "/.builtin-manifest.json";
export const SKILL_METADATA = [SKILLS_INDEX_REL, BUILTIN_MANIFEST_REL] as const;
export const SETTINGS_REL = ".ovo/settings.json";

// Only at the root of the owner's home. A project may have e.g. a .config directory.
// These names never belong in a workspace archive, even when environment saves are off.
export const ENVIRONMENT_ROOTS = [
  ".local", ".config", ".ssh", ".cache", ".npm", ".npmrc", ".pypirc", ".netrc", ".git-credentials",
  ".gitconfig", ".aws", ".azure", ".kube", ".docker", ".gnupg", ".mozilla", ".huggingface",
  ".bash_history", ".zsh_history", ".bashrc", ".bash_profile", ".profile", ".zshrc", ".zprofile",
  ".python_history", ".node_repl_history", ".lesshst", ".viminfo", ".pki", ".dbus", ".gnome",
  ".cargo", ".rustup", ".nvm", ".bun", ".conda", ".venvs", ".ipython", ".jupyter",
  ".codex", ".claude", ".claude.json", ".gemini", ".opencode", ".anthropic", ".openai",
] as const;
const privateRoots = new Set<string>(ENVIRONMENT_ROOTS);

export function isSkillPath(path: string) {
  return path === SKILLS_DIR || path.startsWith(SKILLS_DIR + "/");
}

export function isSkillMetadata(path: string) {
  return SKILL_METADATA.some(key => path === key || path.startsWith(key + "/"));
}

export const ARTIFACT_ROOTS = [".offload", ".screenshots", ".sync-cache"] as const;
export function isPlatformArtifact(path: string) {
  return ARTIFACT_ROOTS.some(root => path === root || path.startsWith(root + "/"));
}

/** Only normalized, relative paths. The two system directories can be listed but not replaced. */
export function isHomeFile(path: string) {
  const first = path.split("/", 1)[0]!;
  if (isPlatformArtifact(first)) return false;
  if (first === ".ovo") return path.startsWith(SKILLS_DIR + "/") && !isSkillMetadata(path);
  return Boolean(first) && first !== "." && first !== ".." && !privateRoots.has(first);
}

export function homeRelativePath(path: string) {
  for (const root of [CLOUD_HOME, "~"]) {
    if (path === root) return "";
    if (path.startsWith(root + "/")) return path.slice(root.length + 1);
  }
  return path;
}

/** Parse cloud tool, folder and file paths. Preserve an absolute non-home
 * path for explicit mount matching. Never collapse ".." through a grant. */
export function parseCloudPath(value: string, home = true): string | null {
  const slash = value.trim().replaceAll("\\", "/").replace(/\/+/g, "/");
  if (/[\0\r\n]/.test(value) || slash.split("/").includes("..")) return null;
  const path = home ? homeRelativePath(slash) : slash;
  return (path.startsWith("/") ? "/" : "") + path.split("/").filter(part => part && part !== ".").join("/");
}

/** Explicit working directories are sent to execd, which does not expand shell tildes. */
export function cloudWorkingDirectory(path?: string) {
  if (!path || path === "~" || path === ".") return CLOUD_HOME;
  if (path.startsWith("/")) return path;
  return CLOUD_HOME + "/" + homeRelativePath(path);
}
