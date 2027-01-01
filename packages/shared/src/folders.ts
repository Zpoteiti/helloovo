import { isHomeFile, isSkillPath } from "./home.js";
import { z } from "zod";

const internal = new Set([".offload", ".screenshots", ".sync-cache"]);

/** Source and entry paths are relative. Keep a single canonical spelling per database key. */
export const FolderPathSchema = z.string().min(1).max(768).refine((path) => {
  const parts = path.split("/");
  return parts.length <= 48 && new TextEncoder().encode(path).length <= 768 &&
    parts.every((part, i) => (part !== ".ovo" || (i === 0 && isSkillPath(path) && isHomeFile(path))) && part && part === part.trim() && part !== "." && part !== ".." &&
      !internal.has(part) && !/[\\\x00-\x1f\x7f]/.test(part) && new TextEncoder().encode(part).length <= 255);
}, "Choose a regular folder path relative to the file root.");

export const FolderSourceSchema = z.strictObject({ path: FolderPathSchema });
export const MoveFolderSchema = FolderSourceSchema.extend({ to: FolderPathSchema });
export const FolderEntrySchema = z.strictObject({ path: FolderPathSchema.nullable() });
export const FolderInfoSchema = FolderSourceSchema.extend({
  id: z.string(), workspaceId: z.string(), name: z.string(),
});
export type FolderInfo = z.infer<typeof FolderInfoSchema>;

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
