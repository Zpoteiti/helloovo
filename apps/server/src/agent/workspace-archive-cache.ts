import { randomUUID } from "node:crypto";
import { deleteRedisKeyIfMatch, getRedisClient } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import type { WorkspaceStorage } from "../storage/index.js";

export const SYNC_CACHE_ROOT = "sync-cache";
const COLD_PULL_WAIT_MS = 30_000;
const COLD_PULL_LEASE_SECONDS = 600;

export interface WorkspaceArchivePointer {
  gen: number;
  archiveKey: string;
  manifestKey: string;
  /** Only the server can consume a multipart archive. Each digest names a tar in this scope. */
  parts?: string[];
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

/** One dirty counter per source workspace, but never a shared archive or
 * manifest across different scopes. Writes to a subfolder wake its parent
 * and vice versa without enumerating aliases or exposing sibling files. */
function generationRoot(storagePrefix: string): string {
  const key = storagePrefix.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return key.match(/^(?:users\/[^/]+\/workspace|workspaces\/[^/]+)(?=\/|$)/)?.[0] ?? key;
}

function genRedisKey(storagePrefix: string): string {
  return `ovo:ws:gen:${archiveIdForPrefix(generationRoot(storagePrefix))}`;
}

function archiveRedisKey(storagePrefix: string): string {
  return `ovo:ws:archive:${archiveIdForPrefix(storagePrefix)}`;
}

export async function getWorkspaceArchiveGen(storagePrefix: string): Promise<number> {
  // A missing key is generation zero. A failed read cannot certify a clean archive.
  const raw = await getRedisClient().get(genRedisKey(storagePrefix));
  if (raw === null) return 0;
  const gen = Number(raw);
  if (!Number.isSafeInteger(gen) || gen < 0 || !raw.trim()) throw new Error("Invalid workspace generation");
  return gen;
}

export function partKey(prefix: string, digest: string): string {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid archive part digest");
  return archivePrefixForStorage(prefix) + "/parts/" + digest + ".tar.gz";
}

export function partManifestKey(prefix: string, gen: number): string {
  return archivePrefixForStorage(prefix) + "/parts/" + gen + ".json";
}

function parsePointer(prefix: string, raw: string): WorkspaceArchivePointer | null {
  try {
    const { gen, archiveKey, manifestKey, parts } = JSON.parse(raw) as WorkspaceArchivePointer;
    if (!Number.isSafeInteger(gen) || gen < 0) return null;
    if (parts !== undefined) {
      if (!Array.isArray(parts) || parts.length < 2 || parts.length > 10_000 ||
          !parts.every(d => typeof d === "string" && /^[0-9a-f]{64}$/.test(d)) ||
          archiveKey !== partKey(prefix, parts[0]!) || manifestKey !== partManifestKey(prefix, gen)) return null;
      return { gen, archiveKey, manifestKey, parts };
    }
    if (archiveKey !== archiveKeyForGen(prefix, gen) || manifestKey !== manifestKeyForGen(prefix, gen)) return null;
    return { gen, archiveKey, manifestKey };
  } catch (err) {
    console.warn("[archive-cache] invalid archive pointer", err);
    return null;
  }
}

export function archiveKeys(prefix: string, pointer: WorkspaceArchivePointer): Set<string> {
  return new Set([pointer.archiveKey, pointer.manifestKey, ...(pointer.parts ?? []).map(d => partKey(prefix, d))]);
}

export async function getWorkspaceArchivePointer(
  storagePrefix: string, options?: { allowParts?: boolean },
): Promise<WorkspaceArchivePointer | null> {
  const raw = await getRedisClient().get(archiveRedisKey(storagePrefix));
  const pointer = raw ? parsePointer(storagePrefix, raw) : null;
  // Direct downloads expect one complete tar. Never give them the first segment.
  return pointer?.parts && !options?.allowParts ? null : pointer;
}

/**
 * Share the first cold download across replicas. Return a pointer to consume,
 * or null if this caller already populated its mount via pullObjects.
 * The lease only saves reads. Publication still uses the generation CAS.
 */
export async function getOrBuildWorkspaceArchive(
  prefix: string,
  pullObjects: () => Promise<void>,
): Promise<WorkspaceArchivePointer | null> {
  const existing = await getWorkspaceArchivePointer(prefix);
  if (existing) return existing;

  const key = `ovo:ws:cold:${archiveIdForPrefix(prefix)}`;
  const token = randomUUID();
  const client = getRedisClient();
  const deadline = Date.now() + COLD_PULL_WAIT_MS;
  let delay = 100;
  while (Date.now() < deadline) {
    const acquired = await client.set(key, token, "NX", "EX", COLD_PULL_LEASE_SECONDS);
    if (acquired === "OK") {
      try {
        const ready = await getWorkspaceArchivePointer(prefix);
        if (ready) return ready;
        await pullObjects();
        return null;
      } finally {
        await deleteRedisKeyIfMatch(key, token, client).catch((err) =>
          console.warn(`[archive-cache] cold lease release failed key=${key}`, err),
        );
      }
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(delay, deadline - Date.now())));
    const ready = await getWorkspaceArchivePointer(prefix);
    if (ready) return ready;
    delay = Math.min(250, delay * 2);
  }
  // A slow or lost builder must not block access to the original files.
  await pullObjects();
  return null;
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
      const previous = parsePointer(storagePrefix, prevRaw);
      if (previous) {
        const keep = archiveKeys(storagePrefix, pointer);
        const expired = [...archiveKeys(storagePrefix, previous)].filter(key => !keep.has(key));
        await Promise.all(expired.map(key => storage.delete(key).catch(error =>
          console.warn("[archive-cache] old archive cleanup failed", error))));
      }
    }
    return ok;
  } catch (err) {
    console.warn(`[archive-cache] pointer swap failed prefix=${storagePrefix}`, err);
    return false;
  }
}

export async function invalidateWorkspaceArchive(storagePrefix: string): Promise<number> {
  const next = await getRedisClient().incr(genRedisKey(storagePrefix));
  if (!Number.isSafeInteger(next) || next < 1) throw new Error("Invalid workspace generation");
  return next;
}

export async function deleteWorkspaceArchiveCache(
  storagePrefix: string,
  storage: Pick<WorkspaceStorage, "list" | "delete">,
): Promise<void> {
  // Keep the generation monotonic. A saved subfolder pointer must never become
  // current again when a parent cache is emptied or a directory is reused.
  await invalidateWorkspaceArchive(storagePrefix);
  await getRedisClient().del(archiveRedisKey(storagePrefix));
  const cachePrefix = archivePrefixForStorage(storagePrefix);
  const objects = await storage.list(cachePrefix, { limit: Number.MAX_SAFE_INTEGER });
  await Promise.all(objects.map((obj) => storage.delete(obj.key)));
}
