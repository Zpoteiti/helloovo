import {
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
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
  etag?: string;
  lastModified?: Date;
  contentType?: string;
}

export interface StoredObjectHead {
  size: number;
  etag?: string;
  lastModified?: Date;
  contentType?: string;
}

export interface WorkspaceStorage {
  readonly kind: "s3";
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
  head?(key: string): Promise<StoredObjectHead | null>;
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

  async ensureBucketExists(): Promise<void> {
    try {
      await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
    } catch (error) {
      const name = (error as { name?: string }).name;
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (name === "NotFound" || name === "NoSuchBucket" || status === 404) {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
        return;
      }
      // On providers like R2 with bucket-scoped tokens, HeadBucket may return 403 even when objects work.
      if (status === 403) return;
      throw error;
    }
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
          etag: item.ETag?.replace(/^"+|"+$/g, "") || undefined,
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
    return (await this.head(key)) !== null;
  }

  async head(key: string): Promise<StoredObjectHead | null> {
    const safeKey = sanitizeStorageKey(key);
    try {
      const res = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: safeKey }),
      );
      return {
        size: res.ContentLength ?? 0,
        etag: res.ETag?.replace(/^"+|"+$/g, "") || undefined,
        lastModified: res.LastModified,
        contentType: res.ContentType,
      };
    } catch (error) {
      const name = (error as { name?: string }).name;
      const status = (error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
      if (name === "NotFound" || name === "NoSuchKey" || name === "403" || status === 404 || status === 403) {
        return null;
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
  cfg: Pick<AppConfig, "s3" | "nodeEnv"> = defaultConfig,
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
  if (cfg.nodeEnv === "test") {
    return new S3WorkspaceStorage({
      bucket: "test-bucket",
      region: "us-east-1",
      endpoint: "http://127.0.0.1:9",
      accessKeyId: "test",
      secretAccessKey: "test",
      forcePathStyle: true,
    });
  }
  throw new Error(
    "Missing required S3 configuration: S3_BUCKET, S3_ACCESS_KEY_ID, and S3_SECRET_ACCESS_KEY are required.",
  );
}

export const workspaceStorage = createWorkspaceStorage();
