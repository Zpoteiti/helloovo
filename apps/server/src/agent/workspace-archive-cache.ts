import { getRedisClient } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import type { WorkspaceStorage } from "../storage/index.js";

export const SYNC_CACHE_ROOT = "sync-cache";

export interface WorkspaceArchivePointer {
  gen: number;
  archiveKey: string;
  manifestKey: string;
}

const CAS_SET_ARCHIVE_LUA = `
local cur = tonumber(redis.call("get", KEYS[1]) or "0")
local expected = tonumber(ARGV[1])
if cur ~= expected then
  return 0
end
redis.call("set", KEYS[2], ARGV[2])
return 1
`;

export function archiveIdForPrefix(storagePrefix: string): string {
  const normalized = storagePrefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return sha256Hex(normalized).slice(0, 24);
}

export function archivePrefixForStorage(storagePrefix: string): string {
  return `${SYNC_CACHE_ROOT}/${archiveIdForPrefix(storagePrefix)}`;
}

export function archiveKeyForGen(storagePrefix: string, gen: number): string {
  return `${archivePrefixForStorage(storagePrefix)}/${gen}.tar.gz`;
}

export function manifestKeyForStorage(storagePrefix: string): string {
  return `${archivePrefixForStorage(storagePrefix)}/manifest.json`;
}

export function manifestKeyForGen(storagePrefix: string, gen: number): string {
  return `${archivePrefixForStorage(storagePrefix)}/${gen}.manifest.json`;
}

function genRedisKey(storagePrefix: string): string {
  return `ovo:ws:gen:${archiveIdForPrefix(storagePrefix)}`;
}

function archiveRedisKey(storagePrefix: string): string {
  return `ovo:ws:archive:${archiveIdForPrefix(storagePrefix)}`;
}

function parseGen(raw: string | null): number {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function getWorkspaceArchiveGen(storagePrefix: string): Promise<number> {
  try {
    return parseGen(await getRedisClient().get(genRedisKey(storagePrefix)));
  } catch {
    return 0;
  }
}

export async function getWorkspaceArchivePointer(
  storagePrefix: string,
): Promise<WorkspaceArchivePointer | null> {
  try {
    const raw = await getRedisClient().get(archiveRedisKey(storagePrefix));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<WorkspaceArchivePointer>;
    if (
      typeof parsed.gen === "number" &&
      typeof parsed.archiveKey === "string" &&
      typeof parsed.manifestKey === "string"
    ) {
      return {
        gen: parsed.gen,
        archiveKey: parsed.archiveKey,
        manifestKey: parsed.manifestKey,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Atomically store the archive pointer only if `ovo:ws:gen:<id>` still equals
 * `expectedGen` (prevents publishing a stale tarball after a concurrent write).
 */
export async function setWorkspaceArchivePointer(
  storagePrefix: string,
  pointer: WorkspaceArchivePointer,
  expectedGen: number,
  storage?: Pick<WorkspaceStorage, "delete">,
): Promise<boolean> {
  try {
    const client = getRedisClient();
    const prev = storage ? await getWorkspaceArchivePointer(storagePrefix) : null;
    const res = await client.eval(
      CAS_SET_ARCHIVE_LUA,
      2,
      genRedisKey(storagePrefix),
      archiveRedisKey(storagePrefix),
      String(expectedGen),
      JSON.stringify(pointer),
    );
    const ok = Number(res) === 1;
    if (ok && storage && prev) {
      const toDelete: string[] = [];
      if (prev.archiveKey && prev.archiveKey !== pointer.archiveKey) {
        toDelete.push(prev.archiveKey);
      }
      if (prev.manifestKey && prev.manifestKey !== pointer.manifestKey) {
        toDelete.push(prev.manifestKey);
      }
      await Promise.all(toDelete.map((key) => storage.delete(key).catch(() => undefined)));
    }
    return ok;
  } catch {
    return false;
  }
}

export async function invalidateWorkspaceArchive(storagePrefix: string): Promise<number> {
  try {
    const client = getRedisClient();
    const key = genRedisKey(storagePrefix);
    const res = await client.eval(
      `local n = redis.call("incr", KEYS[1]); redis.call("del", KEYS[2]); return n`,
      2,
      key,
      archiveRedisKey(storagePrefix),
    );
    const next = Number(res);
    return Number.isFinite(next) ? next : 0;
  } catch {
    return 0;
  }
}

export async function deleteWorkspaceArchiveCache(
  storagePrefix: string,
  storage: Pick<WorkspaceStorage, "list" | "delete">,
): Promise<void> {
  try {
    const client = getRedisClient();
    await client.del(genRedisKey(storagePrefix), archiveRedisKey(storagePrefix));
  } catch {
    // Best-effort Redis cleanup.
  }
  const cachePrefix = archivePrefixForStorage(storagePrefix);
  const objects = await storage.list(cachePrefix, { limit: 1000 }).catch(() => []);
  await Promise.all(objects.map((obj) => storage.delete(obj.key).catch(() => undefined)));
}
