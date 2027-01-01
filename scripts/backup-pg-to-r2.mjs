#!/usr/bin/env node
// Upload a gzipped pg_dump stream from stdin to S3/R2 and prune backups older
// than BACKUP_RETENTION_DAYS (default: 30). Intended to run inside an app
// container so @aws-sdk/client-s3 and S3_* env vars are already present:
//
//   docker exec "$POSTGRES_CONTAINER" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" \
//     | gzip -9 \
//     | docker exec -i "$APP_CONTAINER" node /app/scripts/backup-pg-to-r2.mjs

import {
  S3Client,
  PutObjectCommand,
  ListObjectsV2Command,
  DeleteObjectsCommand,
} from "@aws-sdk/client-s3";

const bucket = process.env.S3_BUCKET;
const endpoint = process.env.S3_ENDPOINT;
const region = process.env.S3_REGION || "auto";
const accessKeyId = process.env.S3_ACCESS_KEY_ID;
const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY;
const forcePathStyle = ["1", "true", "yes", "on"].includes(
  String(process.env.S3_FORCE_PATH_STYLE || "").toLowerCase(),
);
const prefix = (process.env.BACKUP_PREFIX || "backups/postgres/").replace(/^\/+/, "");
const retentionDays = Math.max(1, Number(process.env.BACKUP_RETENTION_DAYS || 30));

if (!bucket || !accessKeyId || !secretAccessKey) {
  console.error("[backup] Missing S3_BUCKET / S3_ACCESS_KEY_ID / S3_SECRET_ACCESS_KEY");
  process.exit(1);
}

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const body = Buffer.concat(chunks);
if (body.byteLength === 0) {
  console.error("[backup] Refusing to upload empty stdin backup");
  process.exit(1);
}

const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const key = `${prefix.endsWith("/") ? prefix : `${prefix}/`}pg-${stamp}.sql.gz`;

const client = new S3Client({
  region,
  ...(endpoint ? { endpoint } : {}),
  credentials: { accessKeyId, secretAccessKey },
  forcePathStyle,
});

await client.send(
  new PutObjectCommand({
    Bucket: bucket,
    Key: key,
    Body: body,
    ContentType: "application/gzip",
  }),
);
console.log(`[backup] uploaded s3://${bucket}/${key} (${body.byteLength} bytes)`);

const cutoffMs = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
const normalizedPrefix = prefix.endsWith("/") ? prefix : `${prefix}/`;
let continuationToken;
let deleted = 0;
do {
  const listed = await client.send(
    new ListObjectsV2Command({
      Bucket: bucket,
      Prefix: normalizedPrefix,
      ContinuationToken: continuationToken,
    }),
  );
  const expired = (listed.Contents || [])
    .filter((obj) => obj.Key && obj.LastModified && obj.LastModified.getTime() < cutoffMs)
    .map((obj) => ({ Key: obj.Key }));
  if (expired.length > 0) {
    await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: expired, Quiet: true },
      }),
    );
    deleted += expired.length;
  }
  continuationToken = listed.IsTruncated ? listed.NextContinuationToken : undefined;
} while (continuationToken);

if (deleted > 0) {
  console.log(`[backup] pruned ${deleted} backup(s) older than ${retentionDays}d`);
}
