import { createHash } from "node:crypto";
import { vi } from "vitest";
import {
  sanitizeStorageKey,
  type StoredObject,
  type WorkspaceStorage,
} from "../../src/storage/index.js";

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

/** Pure in-memory WorkspaceStorage test double (never imported by runtime code). */
export class InMemoryWorkspaceStorage implements WorkspaceStorage {
  readonly kind = "s3" as const;
  private readonly store = new Map<string, { data: Buffer; contentType?: string; mtime: Date }>();

  async list(
    prefix: string,
    opts: { query?: string; limit?: number } = {},
  ): Promise<StoredObject[]> {
    const safePrefix = prefix ? `${sanitizeStorageKey(prefix.replace(/\/$/, ""))}/` : "";
    const query = opts.query?.toLowerCase();
    const out: StoredObject[] = [];
    for (const [key, entry] of this.store.entries()) {
      if (safePrefix && !key.startsWith(safePrefix)) continue;
      if (query && !key.toLowerCase().includes(query)) continue;
      out.push({ key, size: entry.data.byteLength, lastModified: entry.mtime, contentType: entry.contentType });
    }
    out.sort((a, b) => a.key.localeCompare(b.key));
    return opts.limit ? out.slice(0, opts.limit) : out;
  }

  async read(key: string): Promise<Buffer | null> {
    const entry = this.store.get(sanitizeStorageKey(key));
    return entry ? Buffer.from(entry.data) : null;
  }

  async write(
    key: string,
    data: Uint8Array | Buffer | string,
    contentType?: string,
  ): Promise<void> {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    this.store.set(sanitizeStorageKey(key), { data: buf, contentType, mtime: new Date() });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(sanitizeStorageKey(key));
  }

  async exists(key: string): Promise<boolean> {
    return this.store.has(sanitizeStorageKey(key));
  }
}

export interface FakeStorageOptions {
  initial?: Record<string, string | Buffer>;
  kind?: "s3" | "local";
  presign?: boolean;
  presignGetUrl?: (key: string) => string;
  presignPutUrl?: (key: string) => string;
  trackEtags?: boolean;
  includeEtagInList?: boolean;
  includeLastModified?: boolean;
  normalizePrefixSlash?: boolean;
  fixedEtag?: (key: string, buf: Buffer) => string;
  onWrite?: (key: string, data: Buffer) => void;
  onHead?: (key: string) => { size: number; etag?: string } | null | undefined;
}

export function createFakeStorage(opts: FakeStorageOptions = {}) {
  const store = new Map<string, Buffer>(
    Object.entries(opts.initial ?? {}).map(([k, v]) => [
      k,
      typeof v === "string" ? Buffer.from(v, "utf8") : Buffer.from(v),
    ]),
  );
  const etagOf = (key: string, buf: Buffer) =>
    opts.fixedEtag ? opts.fixedEtag(key, buf) : `etag-${sha256Hex(buf).slice(0, 8)}`;
  const etags = new Map<string, string>(
    opts.trackEtags ? [...store.entries()].map(([k, buf]) => [k, etagOf(k, buf)]) : [],
  );
  const currentEtag = (key: string, buf: Buffer) =>
    opts.trackEtags ? (etags.get(key) ?? etagOf(key, buf)) : etagOf(key, buf);
  const listCalls: string[] = [];
  const writtenKeys: string[] = [];
  const deletedKeys: string[] = [];

  const read = vi.fn(async (key: string) => store.get(key) ?? null);
  const write = vi.fn(async (key: string, data: string | Buffer | Uint8Array) => {
    const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
    writtenKeys.push(key);
    opts.onWrite?.(key, buf);
    store.set(key, buf);
    if (opts.trackEtags) etags.set(key, etagOf(key, buf));
  });
  const del = vi.fn(async (key: string) => {
    deletedKeys.push(key);
    store.delete(key);
    etags.delete(key);
  });
  const head = vi.fn(async (key: string) => {
    const custom = opts.onHead?.(key);
    if (custom !== undefined) return custom;
    const buf = store.get(key);
    if (!buf) return null;
    const etag = currentEtag(key, buf);
    return { size: buf.byteLength, etag };
  });
  const presignGet = vi.fn(
    async (key: string) => opts.presignGetUrl?.(key) ?? `https://r2.example/${key}?sig=secret-get`,
  );
  const presignPut = vi.fn(
    async (key: string) => opts.presignPutUrl?.(key) ?? `https://r2.example/${key}?sig=secret-put`,
  );

  const storage: WorkspaceStorage = {
    kind: opts.kind ?? "s3",
    async list(prefix: string) {
      listCalls.push(prefix);
      const p =
        opts.normalizePrefixSlash === false
          ? prefix
          : prefix.endsWith("/")
            ? prefix
            : `${prefix}/`;
      return [...store.entries()]
        .filter(([k]) => k.startsWith(p))
        .map(([key, buf]) => ({
          key,
          size: buf.byteLength,
          ...(opts.includeEtagInList ? { etag: currentEtag(key, buf) } : {}),
          ...(opts.includeLastModified ? { lastModified: new Date() } : {}),
        }));
    },
    read,
    write,
    delete: del,
    async deletePrefix(prefix: string) {
      let count = 0;
      for (const k of [...store.keys()]) {
        if (k.startsWith(prefix)) {
          store.delete(k);
          etags.delete(k);
          count += 1;
        }
      }
      return count;
    },
    async exists(key: string) {
      return store.has(key);
    },
    head,
    ...(opts.presign ? { presignGet, presignPut } : {}),
  };

  return {
    store,
    etags,
    listCalls,
    writtenKeys,
    deletedKeys,
    read,
    write,
    del,
    head,
    presignGet,
    presignPut,
    storage,
  };
}
