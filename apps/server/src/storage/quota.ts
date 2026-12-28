import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { workspaces } from "../db/schema.js";
import type { WorkspaceStorage } from "./index.js";

export class WorkspaceQuotaExceededError extends Error {
  readonly code = "quota_exceeded";
  readonly status = 413;

  constructor(
    public readonly usedBytes: number,
    public readonly quotaBytes: number,
    public readonly requestedBytes: number,
  ) {
    const usedMb = (usedBytes / (1024 * 1024)).toFixed(1);
    const quotaMb = Math.round(quotaBytes / (1024 * 1024));
    super(
      `Workspace storage quota exceeded (${usedMb} MB used of ${quotaMb} MB limit). Delete unused files and try again.`,
    );
    this.name = "WorkspaceQuotaExceededError";
  }
}

export async function getUserWorkspaceUsage(
  ownerUserId: string,
  storage: Pick<WorkspaceStorage, "list">,
  existingKey?: string,
): Promise<{ usedBytes: number; existingBytes: number }> {
  const owned = await db
    .select({ storagePrefix: workspaces.storagePrefix })
    .from(workspaces)
    .where(eq(workspaces.ownerUserId, ownerUserId));
  let usedBytes = 0;
  let existingBytes = 0;
  for (const ws of owned) {
    // Pass a generous high limit so quota checks do not silently truncate at 50k objects.
    const objects = await storage.list(ws.storagePrefix, { limit: Number.MAX_SAFE_INTEGER });
    for (const obj of objects) {
      usedBytes += obj.size;
      if (existingKey && obj.key === existingKey) {
        existingBytes = obj.size;
      }
    }
  }
  return { usedBytes, existingBytes };
}

export async function assertWorkspaceQuota(input: {
  ownerUserId: string;
  storage: Pick<WorkspaceStorage, "list">;
  newBytes: number;
  existingKey?: string;
  quotaBytes?: number;
}): Promise<number> {
  const quotaBytes = input.quotaBytes ?? config.workspaceQuotaBytes;
  const { usedBytes, existingBytes } = await getUserWorkspaceUsage(
    input.ownerUserId,
    input.storage,
    input.existingKey,
  );
  const projected = Math.max(0, usedBytes - existingBytes) + input.newBytes;
  if (projected > quotaBytes) {
    throw new WorkspaceQuotaExceededError(usedBytes, quotaBytes, input.newBytes);
  }
  return projected;
}
