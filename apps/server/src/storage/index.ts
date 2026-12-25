import { promises as fs } from "node:fs";
import path from "node:path";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { AppConfig } from "../config.js";
import { config as defaultConfig } from "../config.js";

export interface StoredObject {
  key: string;
  size: number;
  lastModified?: Date;
  contentType?: string;
}

export interface WorkspaceStorage {
  readonly kind: "s3" | "local";
  list(
    prefix: string,
    opts?: { query?: string; limit?: number },
  ): Promise<StoredObject[]>;
  read(key: string): Promise<Buffer | null>;
  write(
    key: string,
    data: Uint8Array | Buffer | string,
    contentType?: string,
  ): Promise<void>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  presignGet?(key: string, expiresInSeconds?: number): Promise<string>;
  presignPut?(
    key: string,
    expiresInSeconds?: number,
    contentType?: string,
  ): Promise<string>;
}

export class StoragePathError extends Error {
  readonly code = "invalid_storage_path";
  constructor(message: string) {
    super(message);
    this.name = "StoragePathError";
  }
}

/** Normalize an object key and reject traversal / absolute paths. */
export function sanitizeStorageKey(rawKey: string): string {
  if (!rawKey || rawKey.includes("\0")) {
    throw new StoragePathError("Storage key is empty or contains NUL");
  }
  const normalizedSlashes = rawKey.replace(/\\/g, "/");
  if (normalizedSlashes.startsWith("/")) {
    throw new StoragePathError("Absolute storage keys are not allowed");
  }
  const segments = normalizedSlashes.split("/");
  const cleaned: string[] = [];
  for (const segment of segments) {
    if (segment === "" || segment === ".") continue;
    if (segment === "..") {
      throw new StoragePathError("Path traversal is not allowed");
    }
    cleaned.push(segment);
  }
  if (cleaned.length === 0) {
    throw new StoragePathError("Storage key resolves to an empty path");
  }
  return cleaned.join("/");
}

export class LocalDiskWorkspaceStorage implements WorkspaceStorage {
  readonly kind = "local" as const;
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private resolveSafe(key: string): string {
    const safeKey = sanitizeStorageKey(key);
    const target = path.resolve(this.rootDir, ...safeKey.split("/"));
    const rootWithSep = this.rootDir.endsWith(path.sep)
      ? this.rootDir
      : `${this.rootDir}${path.sep}`;
    if (target !== this.rootDir && !target.startsWith(rootWithSep)) {
      throw new StoragePathError("Resolved path escapes storage root");
    }
    return target;
  }

  private async walk(dir: string, out: string[]): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await this.walk(full, out);
      } else if (entry.isFile()) {
        out.push(full);
      }
    }
  }

  async list(
    prefix: string,
    opts: { query?: string; limit?: number } = {},
  ): Promise<StoredObject[]> {
    const safePrefix = prefix
      ? sanitizeStorageKey(prefix.replace(/\/$/, ""))
      : "";
    const startDir = safePrefix
      ? this.resolveSafe(safePrefix)
      : this.rootDir;
    const files: string[] = [];
    await this.walk(startDir, files);
    const query = opts.query?.toLowerCase();
    const results: StoredObject[] = [];
    for (const file of files) {
      const rel = path
        .relative(this.rootDir, file)
        .split(path.sep)
        .join("/");
      if (query && !rel.toLowerCase().includes(query)) continue;
      const stat = await fs.stat(file);
      results.push({
        key: rel,
        size: stat.size,
        lastModified: stat.mtime,
      });
      if (opts.limit && results.length >= opts.limit) break;
    }
    results.sort((a, b) => a.key.localeCompare(b.key));
    return results;
  }

  async read(key: string): Promise<Buffer | null> {
    const target = this.resolveSafe(key);
    try {
      return await fs.readFile(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async write(
    key: string,
    data: Uint8Array | Buffer | string,
  ): Promise<void> {
    const target = this.resolveSafe(key);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
  }

  async delete(key: string): Promise<void> {
    const target = this.resolveSafe(key);
    try {
      await fs.unlink(target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
  }

  async exists(key: string): Promise<boolean> {
    try {
      await fs.access(this.resolveSafe(key));
      return true;
    } catch {
      return false;
    }
  }
}

export class S3WorkspaceStorage implements WorkspaceStorage {
  readonly kind = "s3" as const;
  private readonly client: S3Client;
  private readonly bucket: string;

  constructor(options: {
    bucket: string;
    region: string;
    endpoint?: string;
    accessKeyId: string;
    secretAccessKey: string;
    forcePathStyle?: boolean;
  }) {
    this.bucket = options.bucket;
    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle ?? false,
      credentials: {
        accessKeyId: options.accessKeyId,
        secretAccessKey: options.secretAccessKey,
      },
    });
  }

  async list(
    prefix: string,
    opts: { query?: string; limit?: number } = {},
  ): Promise<StoredObject[]> {
    const safePrefix = prefix
      ? `${sanitizeStorageKey(prefix.replace(/\/$/, ""))}/`
      : "";
    const results: StoredObject[] = [];
    let continuationToken: string | undefined;
    const max = opts.limit ?? 1000;
    while (results.length < max) {
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: safePrefix,
          ContinuationToken: continuationToken,
          MaxKeys: Math.min(1000, max - results.length),
        }),
      );
      for (const item of response.Contents ?? []) {
        if (!item.Key) continue;
        if (opts.query && !item.Key.toLowerCase().includes(opts.query.toLowerCase())) {
          continue;
        }
        results.push({
          key: item.Key,
          size: item.Size ?? 0,
          lastModified: item.LastModified,
        });
        if (results.length >= max) break;
      }
      if (!response.IsTruncated || !response.NextContinuationToken) break;
      continuationToken = response.NextContinuationToken;
    }
    return results;
  }

  async read(key: string): Promise<Buffer | null> {
    const safeKey = sanitizeStorageKey(key);
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: safeKey }),
      );
      if (!response.Body) return Buffer.alloc(0);
      const bytes = await response.Body.transformToByteArray();
      return Buffer.from(bytes);
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === "NoSuchKey" || name === "NotFound") return null;
      throw error;
    }
  }

  async write(
    key: string,
    data: Uint8Array | Buffer | string,
    contentType?: string,
  ): Promise<void> {
    const safeKey = sanitizeStorageKey(key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: safeKey,
        Body: typeof data === "string" ? Buffer.from(data, "utf8") : data,
        ContentType: contentType,
      }),
    );
  }

  async delete(key: string): Promise<void> {
    const safeKey = sanitizeStorageKey(key);
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: safeKey }),
    );
  }

  async exists(key: string): Promise<boolean> {
    const safeKey = sanitizeStorageKey(key);
    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: safeKey }),
      );
      return true;
    } catch (error) {
      const name = (error as { name?: string }).name;
      if (name === "NotFound" || name === "NoSuchKey" || name === "403") {
        return false;
      }
      throw error;
    }
  }

  async presignGet(key: string, expiresInSeconds = 300): Promise<string> {
    const safeKey = sanitizeStorageKey(key);
    return getSignedUrl(
      this.client,
      new GetObjectCommand({ Bucket: this.bucket, Key: safeKey }),
      { expiresIn: expiresInSeconds },
    );
  }

  async presignPut(
    key: string,
    expiresInSeconds = 300,
    contentType?: string,
  ): Promise<string> {
    const safeKey = sanitizeStorageKey(key);
    return getSignedUrl(
      this.client,
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: safeKey,
        ContentType: contentType,
      }),
      { expiresIn: expiresInSeconds },
    );
  }
}

export function createWorkspaceStorage(
  cfg: Pick<AppConfig, "s3" | "localStorageDir"> = defaultConfig,
): WorkspaceStorage {
  const { s3 } = cfg;
  if (s3.bucket && s3.accessKeyId && s3.secretAccessKey) {
    return new S3WorkspaceStorage({
      bucket: s3.bucket,
      region: s3.region,
      endpoint: s3.endpoint,
      accessKeyId: s3.accessKeyId,
      secretAccessKey: s3.secretAccessKey,
      forcePathStyle: s3.forcePathStyle,
    });
  }
  return new LocalDiskWorkspaceStorage(cfg.localStorageDir);
}

export const workspaceStorage = createWorkspaceStorage();
