import { eq } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import { workspaces, type Workspace } from "../db/schema.js";

export function defaultWorkspacePrefix(userId: string): string {
  return `users/${userId}/workspace`;
}

export function isDefaultWorkspace(row: {
  ownerUserId: string | null;
  orgId: string | null;
  storagePrefix: string;
}): boolean {
  return (
    row.orgId === null &&
    row.ownerUserId !== null &&
    row.storagePrefix === defaultWorkspacePrefix(row.ownerUserId)
  );
}

/**
 * Idempotently return the user's private, non-shareable Default workspace.
 * Reuses `users/<userId>/workspace` so agent tools, chat uploads, and the
 * Workspace UI all read and write the exact same object storage prefix.
 */
export async function getOrCreateDefaultWorkspace(
  userId: string,
  database: Database = db,
): Promise<Workspace> {
  const prefix = defaultWorkspacePrefix(userId);
  const [existing] = await database
    .select()
    .from(workspaces)
    .where(eq(workspaces.storagePrefix, prefix))
    .limit(1);
  if (existing) return existing;

  await database
    .insert(workspaces)
    .values({
      ownerUserId: userId,
      orgId: null,
      name: "Default",
      storagePrefix: prefix,
    })
    .onConflictDoNothing();

  const [created] = await database
    .select()
    .from(workspaces)
    .where(eq(workspaces.storagePrefix, prefix))
    .limit(1);
  if (!created) {
    throw new Error("Failed to initialize default workspace");
  }
  return created;
}
