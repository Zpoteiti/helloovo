import { Readable } from "node:stream";
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  CopyObjectCommand,
  CreateBucketCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadBucketCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { AppConfig } from "../config.js";
import { config as defaultConfig } from "../config.js";
import { assertSafeOutboundUrl } from "../lib/safe-fetch.js";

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

/** Only the server can commit the upload. A signed part URL cannot update a workspace. */
export interface StagedUpload {
  url: string;
  commit(expectedEtag?: string | null): Promise<{ etag?: string }>;
  abort(): Promise<void>;
}

function writeCondition(expectedEtag?: string | null) {
  return expectedEtag === undefined ? {} : expectedEtag === null
    ? { IfNoneMatch: "*" } : { IfMatch: '"' + expectedEtag + '"' };
}

interface ListOptions {
  query?: string;
  limit?: number;
  /** Browse direct children in S3 key order. Never send private storage prefixes to clients. */
  directory?: { after?: string; hideOffload: boolean };
}

export interface WorkspaceStorage {
  readonly kind: "s3";
  readonly relayOnly?: boolean;
  list(
    prefix: string,
    opts?: ListOptions,
  ): Promise<StoredObject[]>;
  /** Scan large prefixes without retaining every page of metadata. */
  listPages?(prefix: string, opts?: ListOptions): AsyncIterable<StoredObject[]>;
  read(key: string): Promise<Buffer | null>;
  readWithMeta?(key: string): Promise<{ data: Buffer; etag?: string; contentType?: string } | null>;
  write(
    key: string,
    data: Uint8Array | Buffer | string,
    contentType?: string,
  ): Promise<void>;
  writeWithMeta?(
    key: string,
    data: Uint8Array | Buffer | string,
    contentType?: string,
    expectedEtag?: string | null,
  ): Promise<{ etag?: string }>;
  stageUpload?(key: string, size: number, sha256: string, expiresIn: number, contentType?: string): Promise<StagedUpload>;
  copy?(from: string, to: string, sourceEtag?: string): Promise<{ etag?: string }>;
  delete(key: string, etag?: string): Promise<void>;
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

/** A private or plain HTTP store stays behind the API. Never send those URLs to a guest. */
export function requiresStorageRelay(endpoint?: string): boolean {
  if (!endpoint) return false;
  try {
    const url = assertSafeOutboundUrl(endpoint);
    return url.protocol !== "https:" || !url.hostname.includes(".") ||
      /\.(local|lan|internal|localhost|home\.arpa)\.?$/i.test(url.hostname);
  } catch (error) {
    if (error instanceof Error) return true;
    throw error;
  }
}

export class S3WorkspaceStorage implements WorkspaceStorage {
  readonly kind = "s3" as const;
  readonly relayOnly: boolean;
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
    this.relayOnly = requiresStorageRelay(options.endpoint);
    this.client = new S3Client({
      region: options.region,
      endpoint: options.endpoint,
      forcePathStyle: options.forcePathStyle ?? false,
      // A presigned request has no body at signing time. Do not sign the
      // default CRC32 for an empty payload. Part uploads bind SHA-256 below.
      requestChecksumCalculation: "WHEN_REQUIRED",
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
    opts: ListOptions = {},
  ): Promise<StoredObject[]> {
    const results: StoredObject[] = [];
    for await (const page of this.listPages(prefix, opts)) results.push(...page);
    return results;
  }

  async *listPages(prefix: string, opts: ListOptions = {}): AsyncGenerator<StoredObject[]> {
    const safePrefix = prefix
      ? `${sanitizeStorageKey(prefix.replace(/\/$/, ""))}/`
      : "";
    const { directory } = opts;
    const grouped = directory ? new Set<string>() : undefined;
    const delimiter = directory && !opts.query ? "/" : undefined;
    const after = directory?.after && Buffer.from(directory.after);
    let continuationToken: string | undefined;
    let remaining = opts.limit ?? 1000;
    while (remaining > 0) {
      const results: StoredObject[] = [];
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: safePrefix,
          ContinuationToken: continuationToken,
          Delimiter: delimiter,
          StartAfter: !continuationToken && directory?.after ? safePrefix + directory.after : undefined,
          MaxKeys: directory ? 1000 : Math.min(1000, remaining),
        }),
      );
      const items = response.Contents ?? [];
      if (delimiter && response.CommonPrefixes?.length) {
        for (const { Prefix } of response.CommonPrefixes) if (Prefix) items.push({ Key: Prefix });
        items.sort((a, b) => Buffer.compare(Buffer.from(a.Key ?? ""), Buffer.from(b.Key ?? "")));
      }
      for (const item of items) {
        if (!item.Key) continue;
        if (directory && grouped) {
          if (!item.Key.startsWith(safePrefix)) continue;
          const relative = item.Key.slice(safePrefix.length);
          if (!relative || (directory.hideOffload && relative.startsWith(".offload/"))) continue;
          if (opts.query && !relative.toLowerCase().includes(opts.query.toLowerCase())) continue;
          const slash = relative.indexOf("/");
          const child = slash < 0 ? relative : relative.slice(0, slash + 1);
          if (grouped.has(child) || (after && Buffer.compare(Buffer.from(child), after) <= 0)) continue;
          grouped.add(child);
        } else if (opts.query && !item.Key.toLowerCase().includes(opts.query.toLowerCase())) continue;
        results.push({
          key: item.Key,
          size: item.Size ?? 0,
          etag: item.ETag?.replace(/^"+|"+$/g, "") || undefined,
          lastModified: item.LastModified,
        });
        if (results.length >= remaining) break;
      }
      remaining -= results.length;
      if (results.length) yield results;
      if (!response.IsTruncated || !response.NextContinuationToken) break;
      continuationToken = response.NextContinuationToken;
    }
  }

  async read(key: string): Promise<Buffer | null> {
    return (await this.readWithMeta(key))?.data ?? null;
  }

  async readWithMeta(key: string): Promise<{ data: Buffer; etag?: string; contentType?: string } | null> {
    const safeKey = sanitizeStorageKey(key);
    try {
      const response = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: safeKey }),
      );
      const body = response.Body;
      const size = response.ContentLength;
      let data: Buffer = Buffer.alloc(0);
      if (body instanceof Readable && size !== undefined && Number.isSafeInteger(size) &&
          size >= 64 * 1024 && size <= 100 * 1024 * 1024) {
        // A large relay part needs only one destination buffer. The SDK's
        // byte-array collector first retains every chunk and concatenates it.
        data = Buffer.alloc(size);
        let offset = 0;
        for await (const chunk of body) {
          if (!(chunk instanceof Uint8Array) || offset + chunk.byteLength > size) throw new Error("Invalid object stream");
          data.set(chunk, offset);
          offset += chunk.byteLength;
        }
        if (offset !== size) throw new Error("Incomplete object stream");
      } else if (body) {
        const bytes = await body.transformToByteArray();
        data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      }
      return { data, contentType: response.ContentType, etag: response.ETag?.replace(/^"+|"+$/g, "") || undefined };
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
    await this.writeWithMeta(key, data, contentType);
  }

  async writeWithMeta(
    key: string,
    data: Uint8Array | Buffer | string,
    contentType?: string,
    expectedEtag?: string | null,
  ): Promise<{ etag?: string }> {
    const safeKey = sanitizeStorageKey(key);
    const response = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: safeKey,
        Body: typeof data === "string" ? Buffer.from(data, "utf8") : data,
        ContentType: contentType,
        ...writeCondition(expectedEtag),
      }),
    );
    return { etag: response.ETag?.replace(/^"+|"+$/g, "") || undefined };
  }

  async stageUpload(key: string, size: number, sha256: string, expiresIn: number, contentType?: string): Promise<StagedUpload> {
    if (!Number.isSafeInteger(size) || size < 0 || !/^[0-9a-f]{64}$/i.test(sha256)) {
      throw new Error("Invalid staged upload metadata");
    }
    const target = { Bucket: this.bucket, Key: sanitizeStorageKey(key) };
    const { UploadId } = await this.client.send(new CreateMultipartUploadCommand({
      ...target, ChecksumAlgorithm: "SHA256", ContentType: contentType,
    }));
    if (!UploadId) throw new Error("Missing multipart upload ID");
    const part = { ...target, UploadId };
    const signed = { PartNumber: 1, ChecksumSHA256: Buffer.from(sha256, "hex").toString("base64") };
    let finished = false;
    const abort = async () => {
      if (!finished) await this.client.send(new AbortMultipartUploadCommand(part));
      finished = true;
    };
    try {
      const url = await getSignedUrl(this.client, new UploadPartCommand({
        ...part, ...signed, ContentLength: size,
      }), { expiresIn });
      const commit = async (expectedEtag?: string | null) => {
        const { Parts } = await this.client.send(new ListPartsCommand(part));
        const uploaded = Parts?.[0];
        if (!uploaded?.ETag || uploaded.Size !== size || uploaded.ChecksumSHA256 !== signed.ChecksumSHA256) {
          throw new Error("Staged upload does not match the approved bytes");
        }
        const response = await this.client.send(new CompleteMultipartUploadCommand({
          ...part, ...writeCondition(expectedEtag),
          MultipartUpload: { Parts: [{ ...signed, ETag: uploaded.ETag }] },
        }));
        finished = true;
        return { etag: response.ETag?.replace(/^"+|"+$/g, "") || undefined };
      };
      return { url, commit, abort };
    } catch (error) {
      await abort();
      throw error;
    }
  }

  async copy(from: string, to: string, sourceEtag?: string): Promise<{ etag?: string }> {
    // Encode each segment once. A literal %2F or + in a filename must stay a literal.
    const source = [this.bucket, ...sanitizeStorageKey(from).split("/")].map((s) =>
      encodeURIComponent(s).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase()),
    ).join("/");
    const response = await this.client.send(new CopyObjectCommand({
      Bucket: this.bucket, Key: sanitizeStorageKey(to), CopySource: source, IfNoneMatch: "*",
      ...(sourceEtag && { CopySourceIfMatch: '"' + sourceEtag + '"' }),
    }));
    return { etag: response.CopyObjectResult?.ETag?.replace(/^"+|"+$/g, "") || undefined };
  }

  async delete(key: string, etag?: string): Promise<void> {
    const safeKey = sanitizeStorageKey(key);
    await this.client.send(
      new DeleteObjectCommand({ Bucket: this.bucket, Key: safeKey, ...(etag && { IfMatch: '"' + etag + '"' }) }),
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
      if (name === "NotFound" || name === "NoSuchKey" || status === 404) {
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
