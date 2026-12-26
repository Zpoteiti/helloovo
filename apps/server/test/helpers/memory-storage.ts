import { sanitizeStorageKey, type StoredObject, type WorkspaceStorage } from "../../src/storage/index.js";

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
