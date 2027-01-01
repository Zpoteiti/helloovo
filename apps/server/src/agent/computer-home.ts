import { CLOUD_HOME } from "@helloovo/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { computerHomes } from "../db/schema.js";
import { getRedisClient, withRedisLock } from "../infra/redis.js";
import { openHomeBlock, sealHomeBlock, sha256Hex } from "../lib/crypto.js";
import type { WorkspaceStorage } from "../storage/index.js";
import { getOwnedFileUsage, withWorkspaceMutation } from "../storage/quota.js";
import { checkMountAccess, computerKey, type ComputerScope } from "./computer-scope.js";
import { BLOCK_BYTES, homeCommand, MAX_HOME_ENTRIES } from "./home-script.js";
import type { ComputerLifecycle } from "./managed-sandbox.js";
import type { SandboxInstance } from "./sandbox.js";

type Version = typeof computerHomes.$inferInsert;
export interface HomeVersions {
  read(userId: string): Promise<Version | undefined>;
  publish(next: Version, expected: string | null): Promise<boolean>;
}

const versions: HomeVersions = {
  async read(userId) {
    return (await db.select().from(computerHomes).where(eq(computerHomes.userId, userId)).limit(1))[0];
  },
  async publish(next, expected) {
    const id = { id: computerHomes.userId };
    const result = expected === null
      ? await db.insert(computerHomes).values(next).onConflictDoNothing().returning(id)
      : await db.update(computerHomes).set({ ...next, updatedAt: new Date() }).where(and(
          eq(computerHomes.userId, next.userId), eq(computerHomes.revision, expected),
        )).returning(id);
    return result.length === 1;
  },
};

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const response = z.object({
  platform: z.string().min(1).max(200), digest: digest.optional(),
  size: z.number().int().nonnegative().optional(), toolBlocks: z.number().int().nonnegative().optional(), parts: z.array(digest).optional(),
});
const baseline = z.object({
  platform: z.string(), revision: z.string().nullable(), scope: z.string(), digest,
});
const MAX_BLOCK = BLOCK_BYTES + 8192;
const stale = () => Object.assign(new Error("Personal environment changed or its lease expired. Reopen the cloud computer."), {
  code: "home_conflict",
});
const quota = () => Object.assign(new Error("Computer disk is full. Remove unused files or software and try again."), {
  code: "home_quota",
});
export const homePrefix = (userId: string) => "computer-homes/v1/" + sha256Hex(userId) + "/";
export const homeLock = (userId: string) => "ovo:home:save:" + sha256Hex(userId);
const stateKey = (instance: SandboxInstance) =>
  "ovo:home:loaded:" + sha256Hex(JSON.stringify([instance.nodeId, instance.id]));
const lockOptions = { renew: true, ttlSeconds: 120, waitMs: 180_000 };

// Bound peak memory and finish all in-flight I/O before cleaning up the guest.
async function batches<T>(list: T[], apply: (item: T, i: number) => Promise<void>) {
  for (let i = 0; i < list.length; i += 3) {
    const done = await Promise.allSettled(list.slice(i, i + 3).map((item, j) => apply(item, i + j)));
    const failed = done.find(r => r.status === "rejected");
    if (failed) throw failed.reason;
  }
}

export function privateHome(storage: WorkspaceStorage, {
  limit = config.persistComputerHome ? config.workspaceQuotaBytes : 0, key = config.encryptionKey, store = versions, dir = CLOUD_HOME,
}: { limit?: number; key?: string; store?: HomeVersions; dir?: string } = {}): ComputerLifecycle | undefined {
  if (!limit || !key) return;
  const maxBlocks = Math.ceil((limit + 2048 * MAX_HOME_ENTRIES) / (BLOCK_BYTES / 4)) + 1;

  async function retrieve(userId: string, hash: string) {
    const path = homePrefix(userId) + digest.parse(hash);
    const blob = await storage.read(path);
    if (!blob || blob.length > MAX_BLOCK + 28) throw new Error("Private disk block is missing or oversized");
    const bytes = openHomeBlock(blob, path, key);
    if (sha256Hex(bytes) !== hash) throw new Error("Private disk checksum mismatch");
    return bytes;
  }

  async function run(instance: SandboxInstance, scope: ComputerScope, load: boolean, verify?: () => Promise<void>) {
    const toolsOnly = scope.audience === "automation";
    if (scope.audience === "group" || (toolsOnly && !load)) return;
    const identity = computerKey(scope);
    const userId = scope.userId;
    await withRedisLock(homeLock(userId), async assertHeld => {
      const redis = getRedisClient();
      const state = stateKey(instance);
      const previous = await store.read(userId);
      const toolBlocks = previous?.manifest.toolBlocks ?? 0;
      if (!Number.isSafeInteger(toolBlocks) || toolBlocks < 0 || toolBlocks > (previous?.manifest.blocks.length ?? 0)) throw stale();
      if (toolsOnly && !toolBlocks) return;
      const tmp = "/tmp/.ovo-home-" + crypto.randomUUID();
      const guest = async (action: "start" | "pack" | "restore",
        opts?: { previous?: string; blocks?: number; toolBlocks?: number; clean?: boolean; known?: string[] }) => {
        const result = await instance.exec(homeCommand({ action, dir, tmp, limit, ...opts }),
          { workingDirectory: "/", timeoutSeconds: 180 });
        if (result.exitCode === 40) throw quota();
        if (result.exitCode === 42) throw new Error("The personal environment changed while being saved. Try again when the install has finished.");
        if (result.exitCode !== 0 || result.timedOut) throw new Error("Personal environment " + action + " failed");
        return response.parse(JSON.parse(result.stdout));
      };
      const pin = async (revision: string | null, latest: z.infer<typeof response>) => {
        const saved = baseline.parse({ revision, scope: identity, platform: latest.platform, digest: latest.digest });
        const ttl = Math.max(86400 * 7, (config.openSandbox?.sleepTtlSeconds ?? 0) + 3600);
        await redis.set(state, JSON.stringify(saved), "EX", ttl);
      };
      const check = async () => {
        await checkMountAccess(scope);
        await verify?.();
        await assertHeld();
      };
      await check();
      try {
        if (load) {
          const start = await guest("start");
          if (previous?.manifest.blocks.length && previous.platform !== start.platform) {
            throw new Error("This node cannot restore the saved environment. A compatible image is required.");
          }
          const blocks = previous?.manifest.blocks.slice(0, toolsOnly ? toolBlocks : undefined) ?? [];
          if (blocks.length > maxBlocks || (previous?.sizeBytes ?? 0) > limit) throw quota();
          await batches(blocks, async (hash, i) => {
            await instance.writeFile(tmp + "/" + i, await retrieve(userId, hash));
          });
          const latest = await guest("restore", { blocks: blocks.length, toolBlocks, clean: Boolean(previous) });
          await check();
          if (toolsOnly) return;
          if (previous && latest.size !== previous.sizeBytes) throw new Error("Incomplete private disk restore");
          await pin(previous?.revision ?? null, latest);
          return;
        }
        const raw = await redis.get(state);
        const loaded = raw ? baseline.parse(JSON.parse(raw)) : null;
        if (!loaded || !identity || loaded.scope !== identity) throw stale();
        const upgrade = previous?.manifest.blocks.length && previous.manifest.toolBlocks === undefined;
        const latest = await guest("pack", { previous: upgrade ? undefined : loaded.digest, known: previous?.manifest.blocks.slice(0, 1024) });
        if (latest.platform !== loaded.platform || latest.size === undefined || !latest.digest) throw stale();
        if (!upgrade && latest.digest === loaded.digest) {
          await redis.expire(state, 86400 * 7);
          return;
        }
        if (loaded.revision !== (previous?.revision ?? null)) throw stale();
        const blocks = latest.parts;
        if (!blocks || blocks.length > maxBlocks || latest.size > limit) throw quota();
        if (latest.toolBlocks === undefined || latest.toolBlocks > blocks.length) throw stale();
        const known = new Set(previous?.manifest.blocks);
        const added = new Map<string, number>();
        blocks.forEach((hash, i) => { if (!known.has(hash) && !added.has(hash)) added.set(hash, i); });
        const revision = crypto.randomUUID();
        const { size: sizeBytes, digest } = latest;
        const prior = previous && {
          revision: previous.revision, platform: previous.platform, sizeBytes: previous.sizeBytes,
          digest: previous.manifest.digest, blocks: previous.manifest.blocks, toolBlocks,
        };
        // Same lock order as account deletion. Serialize the disk reservation
        // and publication with writes from other sessions and folder editors.
        await withWorkspaceMutation(userId, async () => {
          if (sizeBytes > (previous?.sizeBytes ?? 0)) {
            const files = await getOwnedFileUsage(userId, storage);
            if (files.usedBytes + sizeBytes > limit) throw quota();
          }
          let uploaded = 0;
          await batches([...added], async ([hash, i]) => {
            const bytes = await instance.readFile(tmp + "/" + i, MAX_BLOCK);
            uploaded += bytes.length;
            if (uploaded > limit + 2048 * MAX_HOME_ENTRIES || bytes.length > MAX_BLOCK) throw quota();
            if (!bytes.length || sha256Hex(bytes) !== hash) throw new Error("Invalid personal environment block");
            const path = homePrefix(userId) + hash;
            await storage.write(path, sealHomeBlock(bytes, path, key), "application/octet-stream");
            await retrieve(userId, hash);
          });
          await check();
          const published = await store.publish({
            userId, revision, platform: loaded.platform, sizeBytes,
            manifest: { digest, toolBlocks: latest.toolBlocks, blocks, prior },
          }, loaded.revision);
          if (!published) throw stale();
        });
        await pin(revision, latest);
        // Obsolete and interrupted uploads do not accumulate across saves.
        await assertHeld();
        if ((await store.read(userId))?.revision !== revision) throw stale();
        const live = new Set([...blocks, ...prior?.blocks ?? []].map(hash => homePrefix(userId) + hash));
        const prefix = homePrefix(userId);
        const old = await storage.list(prefix, { limit: Number.MAX_SAFE_INTEGER }).catch(err => {
          console.warn("[computer] cannot list retired environment blocks", err); return [];
        });
        await batches(old.filter(item => item.key.startsWith(prefix) && !live.has(item.key)), async item => {
          await assertHeld();
          await storage.delete(item.key, item.etag).catch(err => console.warn("[computer] cannot delete retired block", err));
        });
      } finally {
        await instance.exec("/bin/rm -rf -- " + tmp, { workingDirectory: "/", timeoutSeconds: 30 })
          .catch(() => console.warn("[computer] temporary file cleanup failed"));
      }
    }, lockOptions);
  }
  return {
    async current(instance, scope) {
      const raw = await getRedisClient().get(stateKey(instance));
      if (!raw) return false;
      const loaded = baseline.safeParse(JSON.parse(raw));
      if (!loaded.success || loaded.data.scope !== computerKey(scope)) return false;
      return loaded.data.revision === ((await store.read(scope.userId))?.revision ?? null);
    },
    restore: (instance, scope) => run(instance, scope, true),
    checkpoint: (instance, scope, verify) => run(instance, scope, false, verify),
  };
}
