import { CLOUD_HOME as home, FolderPathSchema, isHomeFile, SKILLS_DIR } from "@helloovo/shared";
import { eq, inArray } from "drizzle-orm";
import { db } from "../db/index.js";
import { sharedFolders, workspaces } from "../db/schema.js";
import { within } from "../workspaces/folder-access.js";
import type { SandboxInstance } from "./sandbox.js";
import type { SandboxMountPlan } from "./sandbox-sync.js";

type Entry = [mount: string, path: string, target: string | null];
type Source = { owner: string; prefix: string; path: string };

export function layoutEntries(plans: SandboxMountPlan[], sources: Source[]): Entry[] {
  const output: Entry[] = [];
  const links: string[] = [];
  for (const plan of plans) {
    const { mountPath, folder } = plan;
    if (plan.isDefault ? mountPath !== home : !/^\/workspaces\/(?!default$)[\p{L}\p{M}\p{N}_-]+$/u.test(mountPath)) {
      throw new Error("Invalid computer mount");
    }
    if (plan.isDefault) output.push([home, SKILLS_DIR, null]);
    if (!folder?.entryPath) continue;
    const entry = FolderPathSchema.parse(folder.entryPath);
    if (!isHomeFile(entry) || plan.isDefault || !plans.some(p => p.isDefault) || links.some(p => within(p, entry) || within(entry, p))) {
      throw new Error("Overlapping folder entries");
    }
    links.push(entry);
    output.push([home, entry, mountPath]);
  }
  for (const plan of plans) {
    for (const source of sources) {
      if (source.owner !== plan.ownerUserId) continue;
      const name = source.prefix + "/" + source.path;
      if (!name.startsWith(plan.storagePrefix + "/")) continue;
      const relative = name.slice(plan.storagePrefix.length + 1);
      if (plan.isDefault && relative === SKILLS_DIR) continue; // Existing grant on the old package root.
      if (plan.isDefault && !isHomeFile(relative)) throw new Error("Reserved home folder");
      const rel = FolderPathSchema.parse(relative);
      if (!plan.isDefault || !links.some(link => within(rel, link))) output.push([plan.mountPath, rel, null]);
    }
  }
  return output;
}

// An entry is a shortcut inside the recipient's own tree. The actual mount
// stays a sibling. No directory walk here or in the upload scan follows it.
const layout = String.raw`# ovo-folder-layout
import base64,errno,json,os,sys
flags=os.O_RDONLY|os.O_NOFOLLOW|os.O_DIRECTORY
def directory(path):
    d=os.open('/',flags)
    try:
        for part in path:
            try: n=os.open(part,flags,dir_fd=d)
            except FileNotFoundError:
                try: os.mkdir(part,0o700,dir_fd=d)
                except FileExistsError: pass
                n=os.open(part,flags,dir_fd=d)
            os.close(d)
            d=n
        return d
    except BaseException:
        os.close(d)
        raise
# Older templates ship an empty default mount. Never touch a link, a
# nonempty folder or an active mount. New images do not create this stub.
if sys.argv[1] == "cold":
    try:
        root=os.open('/workspaces',flags)
        try: os.rmdir('default',dir_fd=root)
        finally: os.close(root)
    except OSError as error:
        if error.errno not in (errno.ENOENT, errno.ENOTEMPTY, errno.EEXIST, errno.ENOTDIR, errno.EBUSY, errno.EROFS, errno.EACCES, errno.EPERM): raise
for mount,path,target in json.loads(base64.b64decode(sys.argv[2])):
    parts=path.split('/')
    if any(p in ('','.','..') for p in parts): raise ValueError("invalid path")
    names=mount.strip('/').split('/')+(parts[:-1] if target else parts)
    parent=directory(names)
    try:
        if target:
            os.close(directory(target.strip('/').split('/')))
            try: os.symlink(target,parts[-1],dir_fd=parent)
            except FileExistsError:
                if os.readlink(parts[-1],dir_fd=parent)!=target: raise
    finally: os.close(parent)
`;

export async function applyLayout(sandbox: SandboxInstance, entries: Entry[], cold = false) {
  // Bound the encoded argument even with many nested or non-ASCII paths.
  for (let i = 0; i < entries.length; i += 48) {
    const arg = Buffer.from(JSON.stringify(entries.slice(i, i + 48))).toString("base64");
    const result = await sandbox.exec("/usr/bin/python3 -IS -c '" + layout.replaceAll("'", "'\\''") + "' " + (cold && i === 0 ? "cold " : "warm ") + arg,
      { workingDirectory: "/", timeoutSeconds: 30 });
    if (result.exitCode !== 0) throw new Error("Cannot prepare folders. Check for conflicting files or links.");
  }
}

export async function syncLayout(sandbox: SandboxInstance, plans: SandboxMountPlan[], cold: boolean) {
  if (!plans.length) return;
  const roots = plans.map(p => p.storagePrefix.split("/").slice(0, p.storagePrefix.startsWith("users/") ? 3 : 2).join("/"));
  const sources = await db.select({
    owner: workspaces.ownerUserId, prefix: workspaces.storagePrefix, path: sharedFolders.path,
  }).from(sharedFolders).innerJoin(workspaces, eq(workspaces.id, sharedFolders.workspaceId))
    .where(inArray(workspaces.storagePrefix, [...new Set(roots)]));
  await applyLayout(sandbox, layoutEntries(plans, sources), cold && plans.some(p => p.isDefault));
}
