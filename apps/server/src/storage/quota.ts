import { isPlatformArtifact, SKILLS_INDEX_REL } from "@helloovo/shared";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { computerHomes, workspaces } from "../db/schema.js";
import { getRedisClient, withRedisLock } from "../infra/redis.js";
import type { WorkspaceStorage } from "./index.js";
import { allObjectPages } from "./pages.js";

export interface FileMutation {
  readonly owner: string;
  before?: number;
  after?: number;
}
type UsageStorage = Pick<WorkspaceStorage, "list" | "head" | "listPages">;

/** Check grants and quota, then commit under the same owner lock across all aliases and replicas.
 * Never wait for a sandbox sync while holding this lock — sync takes its own lease first. */
export function withWorkspaceMutation<T>(ownerUserId: string, fn: (usage: FileMutation) => Promise<T>): Promise<T> {
  if (!ownerUserId) throw new Error("Workspace mutation requires an owner");
  return withRedisLock(`ovo:workspace:mutation:${ownerUserId}`, async assertHeld => {
    // Consume before the first possible write. A crash, multi-object operation
    // or unaccounted mutation forces the next writer to recount from storage.
    const redis = getRedisClient();
    const key = "ovo:disk:file-bytes:" + ownerUserId;
    const cached = await redis.getdel(key);
    const usage: FileMutation = { owner: ownerUserId };
    if (cached && Number.isSafeInteger(+cached) && +cached >= 0) usage.before = +cached;
    const result = await fn(usage);
    if (usage.after !== undefined) {
      await assertHeld();
      await redis.set(key, String(usage.after), "EX", 120);
    }
    return result;
  }, {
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
  storage: UsageStorage,
  existingKey?: string | readonly string[],
  usage?: FileMutation,
): Promise<{ usedBytes: number; existingBytes: number }> {
  if (usage && usage.owner !== ownerUserId) throw new Error("Quota owner changed");
  if (usage?.before !== undefined && typeof existingKey === "string" && storage.head) {
    const size = (await storage.head(existingKey))?.size ?? 0;
    if (Number.isSafeInteger(size) && size >= 0 && size <= usage.before) {
      return { usedBytes: usage.before, existingBytes: size };
    }
  }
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
        const relative = obj.key.slice(ws.storagePrefix.length + 1);
        if (relative === SKILLS_INDEX_REL || isPlatformArtifact(relative)) continue;
        if (!Number.isSafeInteger(obj.size) || obj.size < 0) throw new Error("Invalid workspace object size");
        usedBytes += obj.size;
        if (replaced.has(obj.key)) existingBytes += obj.size;
      }
    }
  }
  if (usage) usage.before = usedBytes;
  return { usedBytes, existingBytes };
}

/** Include only the published logical size. Checkpoint history, compressed
 * blocks, workspace archives and runtime snapshots are platform overhead. */
export async function getUserWorkspaceUsage(
  ownerUserId: string,
  storage: UsageStorage,
  existingKey?: string | readonly string[],
  usage?: FileMutation,
) {
  const [files, [home]] = await Promise.all([
    getOwnedFileUsage(ownerUserId, storage, existingKey, usage),
    db.select({ sizeBytes: computerHomes.sizeBytes, updatedAt: computerHomes.updatedAt })
      .from(computerHomes).where(eq(computerHomes.userId, ownerUserId)).limit(1),
  ]);
  const size = home?.sizeBytes ?? 0;
  if (!Number.isSafeInteger(size) || size < 0) throw new Error("Invalid saved computer size");
  return { ...files, usedBytes: files.usedBytes + size, savedAt: home?.updatedAt ?? null };
}

export async function assertWorkspaceQuota(input: {
  ownerUserId: string;
  storage: UsageStorage;
  newBytes: number;
  existingKey?: string | readonly string[];
  /** Pass only when the scope performs exactly this one write or throws. */
  usage?: FileMutation;
  quotaBytes?: number;
}): Promise<number> {
  const quotaBytes = input.quotaBytes ?? config.workspaceQuotaBytes;
  if (!Number.isSafeInteger(input.newBytes) || input.newBytes < 0) throw new Error("Invalid workspace write size");
  const { usedBytes, existingBytes } = await getUserWorkspaceUsage(
    input.ownerUserId,
    input.storage,
    input.existingKey,
    input.usage,
  );
  const projected = Math.max(0, usedBytes - existingBytes) + input.newBytes;
  // After a limit reduction an owner must still be able to free space.
  if (projected > quotaBytes && projected > usedBytes) {
    throw new WorkspaceQuotaExceededError(usedBytes, quotaBytes, input.newBytes);
  }
  if (input.usage?.before !== undefined && typeof input.existingKey === "string") {
    input.usage.after = input.usage.before - existingBytes + input.newBytes;
  }
  return projected;
}
