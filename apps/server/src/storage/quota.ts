import { SKILLS_INDEX_REL } from "@helloovo/shared";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { computerHomes, workspaces } from "../db/schema.js";
import { withRedisLock } from "../infra/redis.js";
import type { WorkspaceStorage } from "./index.js";
import { allObjectPages } from "./pages.js";

/** Check grants and quota, then commit under the same owner lock across all aliases and replicas.
 * Never wait for a sandbox sync while holding this lock — sync takes its own lease first. */
export function withWorkspaceMutation<T>(ownerUserId: string, fn: () => Promise<T>): Promise<T> {
  if (!ownerUserId) throw new Error("Workspace mutation requires an owner");
  return withRedisLock(`ovo:workspace:mutation:${ownerUserId}`, fn, {
    ttlSeconds: 90, waitMs: 120_000, retryMs: 60, renew: true,
  });
}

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
      `Computer disk quota exceeded (${usedMb} MiB used of ${quotaMb} MiB). Remove unused files or software and try again.`,
    );
    this.name = "WorkspaceQuotaExceededError";
  }
}

export async function getOwnedFileUsage(
  ownerUserId: string,
  storage: Pick<WorkspaceStorage, "list">,
  existingKey?: string | readonly string[],
): Promise<{ usedBytes: number; existingBytes: number }> {
  const owned = await db
    .select({ storagePrefix: workspaces.storagePrefix })
    .from(workspaces)
    .where(eq(workspaces.ownerUserId, ownerUserId));
  const replaced = new Set(typeof existingKey === "string" ? [existingKey] : existingKey);
  let usedBytes = 0;
  let existingBytes = 0;
  for (const ws of owned) {
    for await (const page of allObjectPages(storage, ws.storagePrefix)) {
      for (const obj of page) {
        if (obj.key === `${ws.storagePrefix}/${SKILLS_INDEX_REL}`) continue;
        if (!Number.isSafeInteger(obj.size) || obj.size < 0) throw new Error("Invalid workspace object size");
        usedBytes += obj.size;
        if (replaced.has(obj.key)) existingBytes += obj.size;
      }
    }
  }
  return { usedBytes, existingBytes };
}

/** Include only the published logical size. Checkpoint history, compressed
 * blocks, workspace archives and runtime snapshots are platform overhead. */
export async function getUserWorkspaceUsage(
  ownerUserId: string,
  storage: Pick<WorkspaceStorage, "list">,
  existingKey?: string | readonly string[],
) {
  const [files, [home]] = await Promise.all([
    getOwnedFileUsage(ownerUserId, storage, existingKey),
    db.select({ sizeBytes: computerHomes.sizeBytes, updatedAt: computerHomes.updatedAt })
      .from(computerHomes).where(eq(computerHomes.userId, ownerUserId)).limit(1),
  ]);
  const size = home?.sizeBytes ?? 0;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid saved computer size");
  return { ...files, usedBytes: files.usedBytes + size, savedAt: home?.updatedAt ?? null };
}

export async function assertWorkspaceQuota(input: {
  ownerUserId: string;
  storage: Pick<WorkspaceStorage, "list">;
  newBytes: number;
  existingKey?: string | readonly string[];
  quotaBytes?: number;
}): Promise<number> {
  const quotaBytes = input.quotaBytes ?? config.workspaceQuotaBytes;
  if (!Number.isSafeInteger(input.newBytes) || input.newBytes < 0) throw new Error("Invalid workspace write size");
  const { usedBytes, existingBytes } = await getUserWorkspaceUsage(
    input.ownerUserId,
    input.storage,
    input.existingKey,
  );
  const projected = Math.max(0, usedBytes - existingBytes) + input.newBytes;
  // After a limit reduction an owner must still be able to free space.
  if (projected > quotaBytes && projected > usedBytes) {
    throw new WorkspaceQuotaExceededError(usedBytes, quotaBytes, input.newBytes);
  }
  return projected;
}
