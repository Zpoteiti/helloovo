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
  return {0, false}
end
local prev = redis.call("get", KEYS[2])
redis.call("set", KEYS[2], ARGV[2])
return {1, prev}
`;

const CAS_SET_ARCHIVE_MONOTONIC_LUA = `
local cur = tonumber(redis.call("get", KEYS[1]) or "0")
local snapshotGen = tonumber(ARGV[1])
if snapshotGen > cur then
  return {0, false}
end
local existing = redis.call("get", KEYS[2])
if existing then
  local ok, parsed = pcall(cjson.decode, existing)
  if ok and type(parsed) == "table" and type(parsed.gen) == "number" and parsed.gen >= snapshotGen then
    return {0, false}
  end
end
redis.call("set", KEYS[2], ARGV[2])
return {1, existing}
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
 * Atomically store the archive pointer.
 * - `"exact"` (default): only succeeds if `ovo:ws:gen:<id>` still equals `expectedGen`.
 * - `"monotonic"`: succeeds if `expectedGen <= currentGen` and any existing pointer is older,
 *   so a cold-pull baseline tarball isn't discarded just because one file changed mid-pull.
 */
export async function setWorkspaceArchivePointer(
  storagePrefix: string,
  pointer: WorkspaceArchivePointer,
  expectedGen: number,
  storage?: Pick<WorkspaceStorage, "delete">,
  options?: { mode?: "exact" | "monotonic" },
): Promise<boolean> {
  try {
    const client = getRedisClient();
    const script =
      options?.mode === "monotonic" ? CAS_SET_ARCHIVE_MONOTONIC_LUA : CAS_SET_ARCHIVE_LUA;
    const res = await client.eval(
      script,
      2,
      genRedisKey(storagePrefix),
      archiveRedisKey(storagePrefix),
      String(expectedGen),
      JSON.stringify(pointer),
    );
    const ok = Array.isArray(res) ? Number(res[0]) === 1 : Number(res) === 1;
    const prevRaw = Array.isArray(res) && typeof res[1] === "string" ? res[1] : null;
    if (ok && storage && prevRaw) {
      let prev: Partial<WorkspaceArchivePointer> | null = null;
      try {
        prev = JSON.parse(prevRaw) as Partial<WorkspaceArchivePointer>;
      } catch (err) {
        console.warn("[archive-cache] failed to parse previous pointer", err);
        prev = null;
      }
      const toDelete = [prev?.archiveKey, prev?.manifestKey].filter(
        (k): k is string =>
          typeof k === "string" &&
          k.length > 0 &&
          k !== pointer.archiveKey &&
          k !== pointer.manifestKey,
      );
      await Promise.all(toDelete.map((key) => storage.delete(key).catch(() => undefined)));
    }
    return ok;
  } catch (err) {
    console.warn(`[archive-cache] pointer swap failed prefix=${storagePrefix}`, err);
    return false;
  }
}

export async function invalidateWorkspaceArchive(storagePrefix: string): Promise<number> {
  try {
    const client = getRedisClient();
    const next = await client.incr(genRedisKey(storagePrefix));
    return Number.isFinite(next) ? next : 0;
  } catch (err) {
    console.warn(`[archive-cache] invalidate failed prefix=${storagePrefix}`, err);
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
  const objects = await storage.list(cachePrefix, { limit: 1000 }).catch((err) => { console.warn(`[archive-cache] list failed prefix=${cachePrefix}`, err); return []; });
  await Promise.all(objects.map((obj) => storage.delete(obj.key).catch(() => undefined)));
}
