import { isHomeFile, isSkillPath, parseCloudPath } from "./home.js";
import { z } from "zod";

const internal = new Set([".offload", ".screenshots", ".sync-cache"]);

const utf8 = new TextEncoder();
// Migration inserted one system component. Charge the old path budget on
// those trees so a valid 48-level, 768-byte directory can still be mounted.
function validFolder(path: string) {
  if (path.split("/", 1)[0] === ".ovo" && !isHomeFile(path)) return false;
  const key = isSkillPath(path) ? path.slice(".ovo/".length) : path.replace(/^Recovered-[a-f0-9-]{36}\//, "");
  return key.split("/").length <= 48 && utf8.encode(key).length <= 768 &&
    path.split("/").every(part => part && part === part.trim() && part !== "." && part !== ".." &&
      !internal.has(part) && !/[\\\x00-\x1f\x7f]/.test(part) && utf8.encode(part).length <= 255);
}

/** Keep one canonical spelling in the database and on the wire. */
export const FolderPathSchema = z.string().min(1).max(1024)
  .refine(path => path === path.trim() && !path.includes("\\") && !path.includes("//") &&
    !path.endsWith("/") && !path.endsWith("/.") && !path.includes("/./"))
  .overwrite(path => parseCloudPath(path) ?? "")
  .refine(validFolder, "Choose a folder inside your home or the selected file root.");

export const FolderSourceSchema = z.strictObject({ path: FolderPathSchema });
export const MoveFolderSchema = FolderSourceSchema.extend({ to: FolderPathSchema });
export const FolderEntrySchema = z.strictObject({ path: FolderPathSchema.nullable() });
export const FolderInfoSchema = FolderSourceSchema.extend({
  id: z.string(), workspaceId: z.string(), name: z.string(),
});
export type FolderInfo = z.infer<typeof FolderInfoSchema>;
export const FolderLookupResultSchema = z.strictObject({ folder: FolderInfoSchema.nullable() });
export type FolderLookupResult = z.infer<typeof FolderLookupResultSchema>;

/** Optional metadata for a virtual workspace in GET /api/workspaces. */
export const FolderMountSchema = z.strictObject({ entryPath: FolderPathSchema.nullable(), version: z.string() });
export type FolderMount = z.infer<typeof FolderMountSchema>;
export const FolderEntryResultSchema = z.strictObject({ ok: z.literal(true), entryPath: FolderPathSchema.nullable() });
export const FolderShareSchema = z.strictObject({
  targetType: z.enum(["org", "org_group", "user"]),
  targetId: z.string().min(1),
  role: z.enum(["viewer", "editor"]).optional(),
});
export type FolderShare = z.infer<typeof FolderShareSchema>;

/** A cursor contains just one visible child name. Folder names include the S3 delimiter. */
export const DirectoryAfterSchema = z.string().min(1).max(1024)
  .regex(/^[^/\\\0]+\/?$/).refine(value => ![".", ".."].includes(value.replace(/\/$/, "")));
export const DirectoryPageSchema = z.object({
  path: z.string(),
  entries: z.array(z.object({
    name: z.string(), path: z.string(), type: z.enum(["file", "folder"]), size: z.number(),
    updatedAt: z.string().optional(), folderId: z.string().optional(), etag: z.string().optional(),
  })),
  nextAfter: DirectoryAfterSchema.nullable(),
});
export type DirectoryPage = z.infer<typeof DirectoryPageSchema>;
