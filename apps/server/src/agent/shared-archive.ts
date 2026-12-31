import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { createGzip } from "node:zlib";
import { entries, Header, Pax } from "tar";
import { withRedisLock } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import type { SyncStorage } from "./sandbox-sync.js";
import {
  archiveIdForPrefix, archiveKeyForGen, archiveKeys, getWorkspaceArchiveGen,
  getWorkspaceArchivePointer, manifestKeyForGen, partKey, partManifestKey, setWorkspaceArchivePointer,
} from "./workspace-archive-cache.js";

type Entry = { hash: string; size: number; etag?: string };
type Manifest = { gen: number; files: Record<string, Entry>; trustedDigest: string };
type Bundle = { data: Buffer; manifest: Manifest };

// Never give a recipient a reusable source URL or the contents of a stale
// archive. Only the API builds the shared tar, using authorized regular files.
// Bound live memory independently of the user's file quota.
const MAX_BYTES = 64 * 1024 * 1024;
const MAX_PACKED = MAX_BYTES + 4 * 1024 * 1024;
const TARGET_BYTES = 24 * 1024 * 1024;

function* blocks(files: Map<string, Buffer>) {
  for (const [path, bytes] of files) {
    const header = new Header({ type: "File", path, size: bytes.length, mode: 0o600, mtime: new Date(0) });
    if (header.encode()) yield new Pax({ path }).encode();
    yield header.block!;
    yield bytes;
    if (bytes.length % 512) yield Buffer.alloc(512 - bytes.length % 512);
  }
  yield Buffer.alloc(1024);
}

async function unpack(bundle: Bundle) {
  const files = new Map<string, Buffer>();
  let total = 0;
  for await (const entry of entries(bundle.data, { strict: true })) {
    const expected = bundle.manifest.files[entry.path];
    if (!expected || entry.type !== "File" || expected.size !== entry.size ||
        (total += entry.size) > MAX_BYTES) throw new Error("Invalid cached folder entry");
    const bytes = Buffer.from(await entry.bytes());
    if (sha256Hex(bytes) !== expected.hash) throw new Error("Invalid cached folder contents");
    files.set(entry.path, bytes);
  }
  return files;
}

type Source = { key: string; rel: string; size: number; etag?: string };
type Part = Pick<Manifest, "trustedDigest" | "files">;
type Index = { gen: number; parts: Part[] };

async function readIndex(storage: SyncStorage, prefix: string, onlyGeneration?: number): Promise<Index | null> {
  const pointer = await getWorkspaceArchivePointer(prefix, { allowParts: true });
  if (!pointer || (onlyGeneration !== undefined && pointer.gen !== onlyGeneration)) return null;
  const raw = await storage.read(pointer.manifestKey);
  if (!raw) return null;
  const parsed = JSON.parse(raw.toString("utf8")) as Manifest & Index;
  if (parsed.gen !== pointer.gen) return null;
  const parts = pointer.parts ? parsed.parts : [parsed];
  if (!Array.isArray(parts) || parts.length !== (pointer.parts?.length ?? 1)) return null;
  const seen = new Set<string>();
  for (const [i, part] of parts.entries()) {
    if (!part.files || !part.trustedDigest || (pointer.parts && pointer.parts[i] !== part.trustedDigest)) return null;
    let total = 0;
    for (const [rel, file] of Object.entries(part.files)) {
      if (seen.has(rel) || !Number.isSafeInteger(file.size) || file.size < 0 ||
          (total += file.size) > MAX_BYTES || !/^[0-9a-f]{64}$/.test(file.hash)) return null;
      seen.add(rel);
    }
  }
  return { gen: pointer.gen, parts };
}

async function readPart(storage: SyncStorage, prefix: string, index: Index, part: Part): Promise<Bundle | null> {
  const key = index.parts.length === 1 ? archiveKeyForGen(prefix, index.gen) : partKey(prefix, part.trustedDigest);
  const data = await storage.read(key);
  if (!data || data.length > MAX_PACKED || sha256Hex(data) !== part.trustedDigest) return null;
  return { data, manifest: { ...part, gen: index.gen } };
}

async function buildPart(storage: SyncStorage, gen: number, sources: Source[], cache: Bundle | null): Promise<Bundle | null> {
  const reusable = cache ? await unpack(cache).catch(error => {
    console.warn("[shared-archive] rebuilding cached folder", error);
    return new Map<string, Buffer>();
  }) : new Map<string, Buffer>();
  const contents = new Map<string, Buffer>();
  const files: Record<string, Entry> = Object.create(null);
  let cursor = 0;
  const worker = async () => {
    for (;;) {
      const item = sources[cursor++];
      if (!item) return;
      const { key, rel, etag, size } = item;
      const old = etag && cache?.manifest.files[rel]?.etag === etag ? reusable.get(rel) : null;
      const fetched = old || !storage.readWithMeta ? undefined : await storage.readWithMeta(key);
      const data = old ?? (fetched === undefined ? await storage.read(key) : fetched?.data);
      if (!data || data.length !== size || (etag && fetched && etag !== fetched.etag)) return;
      contents.set(rel, data);
      files[rel] = { size, etag, hash: sha256Hex(data) };
    }
  };
  await Promise.all(Array.from({ length: Math.min(16, sources.length) }, worker));
  if (contents.size !== sources.length) return null;
  // Network completion order must not change the contents or identity of an archive.
  const ordered = new Map(sources.map(({ rel }) => [rel, contents.get(rel)!]));
  const data = await buffer(Readable.from(blocks(ordered)).pipe(createGzip({ level: 1 })));
  if (data.length > MAX_PACKED) return null;
  const sorted = Object.fromEntries(sources.map(({ rel }) => [rel, files[rel]!]));
  return { data, manifest: { gen, files: sorted, trustedDigest: sha256Hex(data) } };
}

function splitSources(files: Source[], maxBytes: number, previous: Index | null): Source[][] {
  const groups: Source[][] = [];
  const pending = new Map(files.map(file => [file.rel, file]));
  let bytes = 0;
  // Keep the old boundaries when the listing changes. An early insertion
  // must not force every later tar to be re-read from source and uploaded.
  if (previous && files.reduce((sum, file) => sum + file.size, 0) > maxBytes) {
    for (const part of previous.parts) {
      const retained: Source[] = [];
      const capacity = Math.max(maxBytes, Object.values(part.files).reduce((n, entry) => n + entry.size, 0));
      let size = 0;
      for (const rel of Object.keys(part.files)) {
        const file = pending.get(rel);
        if (!file || size + file.size > capacity) continue;
        retained.push(file);
        pending.delete(rel);
        size += file.size;
      }
      if (retained.length) { groups.push(retained); bytes = size; }
    }
  }
  for (const file of pending.values()) {
    if (!groups.length || bytes + file.size > maxBytes) { groups.push([]); bytes = 0; }
    groups[groups.length - 1]!.push(file);
    bytes += file.size;
  }
  return groups;
}

export interface RelayOptions {
  remaining: number;
  limit: number;
  allowed: (path: string) => boolean;
  authorize?: () => Promise<void>;
  partBytes?: number;
}

/** Stream verified, independently extractable tar files into a fresh computer.
 * Once a part has been installed, falling back to a different snapshot could
 * leave deleted files in the guest. The coordinator must discard that boot. */
export async function relaySharedArchive(
  storage: SyncStorage, prefix: string, options: RelayOptions, deliver: (bundle: Bundle) => Promise<void>,
): Promise<boolean> {
  const { remaining, limit, allowed, authorize } = options;
  const maxBytes = Math.min(MAX_BYTES, options.partBytes ?? TARGET_BYTES);
  const lock = "ovo:ws:shared:" + archiveIdForPrefix(prefix);
  const lockOptions = { ttlSeconds: 90, waitMs: 120_000, renew: true };
  const load = (gen?: number) => readIndex(storage, prefix, gen).catch(error => {
    console.warn("[shared-archive] invalid index", error);
    return null;
  });

  // Readers of an immutable generation need not hold the builder lease while
  // they transfer data to their computers. Each checks its own live grants.
  await authorize?.();
  const current = await getWorkspaceArchiveGen(prefix);
  const ready = await load(current);
  if (ready) return transfer(current, ready);
  return withRedisLock(lock, async verify => {
    await authorize?.();
    const gen = await getWorkspaceArchiveGen(prefix);
    const pending = new Set<string>();
    try {
      return await transfer(gen, await load(), { verify, pending });
    } finally {
      if (pending.size) {
        try {
          await verify();
          const live = await getWorkspaceArchivePointer(prefix, { allowParts: true });
          const keep = live && archiveKeys(prefix, live);
          for (const key of pending) if (!keep?.has(key)) await storage.delete(key);
        } catch (error) { console.warn("[shared-archive] interrupted upload cleanup failed", error); }
      }
    }
  }, lockOptions);

  async function transfer(
    gen: number, cache: Index | null,
    builder?: { verify: () => Promise<void>; pending: Set<string> },
  ) {
    const hit = cache?.gen === gen;
    let groups: Source[][];
    if (hit) {
      groups = cache.parts.map(part => Object.entries(part.files).map(([rel, { etag, size }]) =>
        ({ key: prefix + "/" + rel, rel, size, etag })));
    } else {
      const objects = await storage.list(prefix, { limit: limit + 1 });
      if (objects.length > limit) return false;
      groups = splitSources(objects.flatMap(({ key, etag, size }) => {
        const rel = key.startsWith(prefix + "/") ? key.slice(prefix.length + 1) : "";
        return rel && allowed(rel) ? [{ key, rel, etag, size }] : [];
      }), maxBytes, cache);
    }
    const all = groups.flat();
    if (!all.length || all.length > limit || all.some(f => !allowed(f.rel) || !Number.isSafeInteger(f.size) ||
        f.size < 0 || f.size > MAX_BYTES) || all.reduce((n, f) => n + f.size, 0) > remaining) return false;

    const parts: Part[] = [];
    let publish = !hit;
    const fail = () => {
      if (parts.length) throw new Error("Shared folder changed during transfer. Retry with a fresh computer.");
      return false;
    };
    const permitted = async () => {
      await builder?.verify();
      await authorize?.();
      return await getWorkspaceArchiveGen(prefix) === gen;
    };
    const byName = new Map<string, Part>();
    if (cache && !hit) for (const part of cache.parts) {
      for (const name of Object.keys(part.files)) byName.set(name, part);
    }
    for (const [i, sources] of groups.entries()) {
      const previous = hit ? cache.parts[i] : byName.get(sources[0]!.rel);
      const cached = cache && previous ? await readPart(storage, prefix, cache, previous) : null;
      const reuse = cached && (hit || (sources.length === Object.keys(cached.manifest.files).length &&
        sources.every(f => f.etag && cached.manifest.files[f.rel]?.etag === f.etag &&
          cached.manifest.files[f.rel]?.size === f.size)));
      const next = reuse ? cached : await buildPart(storage, gen, sources, cached);
      if (!next || !await permitted()) return fail();
      const { trustedDigest, files } = next.manifest;
      if (!reuse && builder) publish = true;
      const single = groups.length === 1;
      const key = single ? archiveKeyForGen(prefix, gen) : partKey(prefix, trustedDigest);
      if (builder && publish && (single || !reuse || cache?.parts.length === 1)) {
        builder.pending.add(key);
        await storage.write(key, next.data, "application/gzip");
        if (!await permitted()) return fail();
      } else if (!builder && !reuse && previous?.trustedDigest === trustedDigest) {
        // Repair a missing or damaged part only if it matches the published bytes.
        await withRedisLock(lock, async () => {
          if (await permitted()) await storage.write(key, next.data, "application/gzip");
        }, lockOptions);
        if (!await permitted()) return fail();
      }
      await deliver({ data: next.data, manifest: { gen, trustedDigest, files } });
      parts.push({ trustedDigest, files });
    }
    if (!await permitted()) return fail();
    if (builder && publish) {
      const digests = parts.map(p => p.trustedDigest);
      const pointer = parts.length === 1
        ? { gen, archiveKey: archiveKeyForGen(prefix, gen), manifestKey: manifestKeyForGen(prefix, gen) }
        : { gen, archiveKey: partKey(prefix, digests[0]!), manifestKey: partManifestKey(prefix, gen), parts: digests };
      const manifest = parts.length === 1 ? { gen, ...parts[0] } : { gen, parts };
      builder.pending.add(pointer.manifestKey);
      await storage.write(pointer.manifestKey, JSON.stringify(manifest), "application/json");
      if (!await setWorkspaceArchivePointer(prefix, pointer, gen, storage)) return fail();
      builder.pending.clear();
    }
    return await permitted() || fail();
  }
}

/** Single-buffer callers retain the original size bound. */
export async function sharedArchive(
  storage: SyncStorage, prefix: string, remaining: number, limit: number,
  allowed: (path: string) => boolean, authorize?: () => Promise<void>,
): Promise<Bundle | null> {
  let result: Bundle | null = null;
  const complete = await relaySharedArchive(storage, prefix, {
    remaining: Math.min(remaining, MAX_BYTES), limit, allowed, authorize, partBytes: MAX_BYTES,
  }, async bundle => {
    if (result) throw new Error("Expected a single archive");
    result = bundle;
  });
  return complete ? result : null;
}
