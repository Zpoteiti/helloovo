import { asc, eq } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import { messages, type MessageRow } from "../db/schema.js";
import { invalidateWorkspaceArchive } from "../agent/workspace-archive-cache.js";
import type { FileMutation } from "../storage/quota.js";
import { sha256Hex } from "../lib/crypto.js";
import { assertWorkspaceQuota, withWorkspaceMutation } from "../storage/quota.js";
import { assertFolderWrite, type FileRoot } from "../workspaces/folder-access.js";
import { safeFetch } from "../lib/safe-fetch.js";
import type { WorkspaceStorage } from "../storage/index.js";
import type { ChannelKind, InboundAttachment } from "./types.js";

export const MAX_CHANNEL_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES = 200_000;

export interface StoredChannelAttachment {
  kind: "image" | "file";
  storageKey: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  contentHash: string;
}

export interface ChannelMetaPart {
  type: "channel-meta";
  platformMessageId?: string;
  replyToMessageId?: string;
  channelType?: ChannelKind;
  externalUserId?: string;
  displayName?: string;
  isGroup?: boolean;
  unlinked?: boolean;
}

export interface AttachmentRefPart {
  type: "image-ref" | "file-ref";
  storageKey: string;
  filename: string;
  mimeType: string;
  sizeBytes?: number;
  contentHash?: string;
}

const MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  txt: "text/plain",
  md: "text/markdown",
  json: "application/json",
  csv: "text/csv",
  zip: "application/zip",
  mp3: "audio/mpeg",
  mp4: "video/mp4",
  wav: "audio/wav",
};

export function sanitizeFilename(raw: string | null | undefined): string {
  const base = (raw ?? "").replace(/\\/g, "/").split("/").pop() ?? "";
  const cleaned = base
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .replace(/^\.+/, "")
    .slice(0, 100);
  return cleaned || "attachment";
}

export function guessMimeType(filename: string, contentType?: string | null): string {
  const normalized = (contentType ?? "").trim().toLowerCase();
  if (normalized && normalized !== "application/octet-stream") return normalized;
  const ext = filename.includes(".")
    ? filename.split(".").pop()?.toLowerCase() ?? ""
    : "";
  return MIME_BY_EXT[ext] ?? (normalized || "application/octet-stream");
}

export async function ingestInboundAttachments(input: {
  attachments: InboundAttachment[];
  storage: WorkspaceStorage;
  workspacePrefix: string;
  root?: FileRoot;
  slackToken?: string;
  channelType: ChannelKind;
  connectionId: string;
  fetchImpl?: typeof fetch;
  maxBytes?: number;
  resolveAttachmentUrl?: (
    attachment: InboundAttachment,
  ) => Promise<{ url: string; filename?: string; contentType?: string } | null>;
}): Promise<StoredChannelAttachment[]> {
  if (!input.attachments.length) return [];
  const maxBytes = input.maxBytes ?? MAX_CHANNEL_ATTACHMENT_BYTES;
  const fetcher = (input.fetchImpl ?? (safeFetch as unknown as typeof fetch)).bind(
    globalThis,
  );
  const stored: StoredChannelAttachment[] = [];

  for (const attachment of input.attachments) {
    let url = attachment.url;
    let filename = attachment.filename;
    let contentType = attachment.contentType;
    if (!url && attachment.fileId && input.resolveAttachmentUrl) {
      try {
        const resolved = await input.resolveAttachmentUrl(attachment);
        if (resolved) {
          url = resolved.url;
          filename = resolved.filename ?? filename;
          contentType = resolved.contentType ?? contentType;
        }
      } catch {
        continue;
      }
    }
    if (!url) continue;
    try {
      let currentUrl = url;
      let response = await fetcher(currentUrl, {
        method: "GET",
        redirect: "manual",
        ...(input.channelType === "slack" && input.slackToken && new URL(currentUrl).origin === "https://files.slack.com"
          ? { headers: { Authorization: `Bearer ${input.slackToken}` } } : {}),
      });
      for (let hop = 0; hop < 2; hop += 1) {
        if (!response || response.status < 300 || response.status >= 400) break;
        const location = response.headers?.get("location");
        if (!location) break;
        await response.body?.cancel();
        currentUrl = new URL(location, currentUrl).toString();
        response = await fetcher(currentUrl, {
          method: "GET",
          redirect: "manual",
        } as RequestInit);
      }
      if (!response || !response.ok) continue;
      const declared = Number(response.headers?.get("content-length") ?? "0");
      if (Number.isFinite(declared) && declared > maxBytes) continue;
      let buffer: Buffer;
      const reader = response.body?.getReader();
      if (reader) {
        const chunks: Buffer[] = [];
        let total = 0;
        let oversized = false;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            oversized = true;
            await reader.cancel().catch(() => undefined);
            break;
          }
          chunks.push(Buffer.from(value));
        }
        if (oversized) continue;
        buffer = Buffer.concat(chunks);
      } else {
        buffer = Buffer.from(await response.arrayBuffer());
      }
      if (buffer.byteLength === 0 || buffer.byteLength > maxBytes) continue;
      const safeName = sanitizeFilename(filename || attachment.filename || "attachment");
      const mimeType = guessMimeType(safeName, contentType || response.headers?.get("content-type"));
      const isImage = mimeType.startsWith("image/") || attachment.kind === "image";
      const relative = `channels/${input.channelType}/${input.connectionId}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}-${safeName}`;
      const key = `${input.workspacePrefix}/${relative}`;
      const write = async (usage?: FileMutation) => {
        if (input.root) {
          if (input.root.storagePrefix !== input.workspacePrefix) throw new Error("Attachment workspace changed");
          await assertFolderWrite(input.root.ownerUserId, input.root, relative);
          await assertWorkspaceQuota({
            ownerUserId: input.root.ownerUserId, storage: input.storage, newBytes: buffer.byteLength, existingKey: key, usage,
          });
        }
        await input.storage.write(key, buffer, mimeType);
        await invalidateWorkspaceArchive(input.workspacePrefix);
      };
      if (input.root) await withWorkspaceMutation(input.root.ownerUserId, write);
      else await write();
      stored.push({
        kind: isImage ? "image" : "file",
        storageKey: key,
        filename: safeName,
        mimeType,
        sizeBytes: buffer.byteLength,
        contentHash: sha256Hex(buffer),
      });
    } catch (error) {
      // Keep the text turn, but don't expose signed URLs or credentials in errors.
      console.warn("[channels] attachment unavailable", error instanceof Error ? error.name : "unknown");
    }
  }
  return stored;
}

export function buildAttachmentParts(
  stored: StoredChannelAttachment[],
): unknown[] {
  const parts: unknown[] = [];
  for (const att of stored) {
    if (att.kind === "image") {
      parts.push({
        type: "text",
        text: `[Image attachment: ${att.filename} (${att.mimeType}, ${att.sizeBytes} bytes)]`,
      });
      parts.push({
        type: "image-ref",
        storageKey: att.storageKey,
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        contentHash: att.contentHash,
      });
    } else {
      parts.push({
        type: "text",
        text: `[File attachment: ${att.filename} (${att.mimeType}, ${att.sizeBytes} bytes)]`,
      });
      parts.push({
        type: "file-ref",
        storageKey: att.storageKey,
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        contentHash: att.contentHash,
      });
    }
  }
  return parts;
}

function isAttachmentRefPart(part: unknown): part is AttachmentRefPart {
  if (!part || typeof part !== "object") return false;
  const record = part as Record<string, unknown>;
  return (
    (record.type === "image-ref" || record.type === "file-ref") &&
    typeof record.storageKey === "string" &&
    typeof record.mimeType === "string" &&
    typeof record.filename === "string"
  );
}

function isChannelMetaPart(part: unknown): part is ChannelMetaPart {
  return (
    !!part &&
    typeof part === "object" &&
    (part as { type?: unknown }).type === "channel-meta"
  );
}

export function extractAttachmentRefs(parts: unknown[]): AttachmentRefPart[] {
  const refs: AttachmentRefPart[] = [];
  for (const part of parts) {
    if (isAttachmentRefPart(part)) refs.push(part);
  }
  return refs;
}

export function extractMessagePlatformId(row: Pick<MessageRow, "partsJson">): string | null {
  const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
  for (const part of parts) {
    if (!isChannelMetaPart(part)) continue;
    if (typeof part.platformMessageId === "string" && part.platformMessageId) {
      return part.platformMessageId;
    }
  }
  return null;
}

/**
 * Find attachment refs from an earlier message identified by its platform
 * message id so a quote/reply can hydrate the referenced image automatically.
 */
export function findReferencedAttachmentParts(
  rows: Array<Pick<MessageRow, "partsJson" | "id" | "role">>,
  platformMessageId: string | null | undefined,
  options: { imagesOnly?: boolean } = {},
): unknown[] {
  if (!platformMessageId) return [];
  const out: unknown[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const parts = Array.isArray(row.partsJson) ? row.partsJson : [];
    let matches = false;
    for (const part of parts) {
      if (!isChannelMetaPart(part)) continue;
      if (part.platformMessageId === platformMessageId) {
        matches = true;
        break;
      }
    }
    if (!matches) continue;
    for (const ref of extractAttachmentRefs(parts)) {
      if (options.imagesOnly && ref.type !== "image-ref") continue;
      if (seen.has(ref.storageKey)) continue;
      seen.add(ref.storageKey);
      out.push(ref);
    }
  }
  return out;
}

export function buildChannelMetaPart(input: ChannelMetaPart): ChannelMetaPart {
  return input;
}

export async function readChannelAttachment(input: {
  conversationId: string;
  messageId?: string;
  attachmentIndex: number;
  storage: WorkspaceStorage;
  database?: Database;
  userId?: string;
}): Promise<
  | {
      ok: true;
      messageId: string;
      attachmentIndex: number;
      kind: "image" | "file";
      filename: string;
      mimeType: string;
      sizeBytes: number;
      storageKey?: string;
      content?: string;
      truncated?: boolean;
    }
  | { ok: false; error: { code: string; message: string } }
> {
  const database = input.database ?? db;
  const rows = await database
    .select()
    .from(messages)
    .where(eq(messages.conversationId, input.conversationId))
    .orderBy(asc(messages.seq));
  if (rows.length === 0) {
    return {
      ok: false,
      error: { code: "not_found", message: "Conversation has no messages" },
    };
  }
  let target: MessageRow | null = null;
  if (input.messageId) {
    for (const row of rows) {
      if (
        row.id === input.messageId ||
        extractMessagePlatformId(row) === input.messageId
      ) {
        target = row;
        break;
      }
    }
    if (!target) {
      return {
        ok: false,
        error: { code: "not_found", message: "Message not found in conversation" },
      };
    }
  } else {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const refs = extractAttachmentRefs(
        Array.isArray(rows[i]!.partsJson) ? rows[i]!.partsJson : [],
      );
      if (refs.length > 0) {
        target = rows[i]!;
        break;
      }
    }
    if (!target) {
      return {
        ok: false,
        error: { code: "not_found", message: "No attachments found in conversation" },
      };
    }
  }
  const refs = extractAttachmentRefs(
    Array.isArray(target.partsJson) ? target.partsJson : [],
  );
  const index = Number.isFinite(input.attachmentIndex)
    ? Math.max(0, Math.floor(input.attachmentIndex))
    : 0;
  const ref = refs[index];
  if (!ref) {
    return {
      ok: false,
      error: {
        code: "attachment_not_found",
        message: `Attachment index ${index} out of range (${refs.length} available)`,
      },
    };
  }
  const meta = target.partsJson.find(isChannelMetaPart);
  if (!meta || target.supersededBySeq !== null || (meta.isGroup === false && input.userId !== target.userId)) {
    return { ok: false, error: { code: "forbidden", message: "Attachment not available in this chat" } };
  }
  // Group history references bytes originally posted, never subsequent private
  // edits to the same object key. Older unverified references require a resend.
  const group = meta.isGroup !== false;
  const bytes = group && !ref.contentHash ? null : await input.storage.read(ref.storageKey).catch(() => null);
  if (!bytes || (group && ref.contentHash !== sha256Hex(bytes))) {
    return {
      ok: false,
      error: { code: "attachment_unavailable", message: "Attachment unavailable or changed. Please send it again." },
    };
  }
  const base = {
    ok: true as const,
    messageId: target.id,
    attachmentIndex: index,
    kind: (ref.type === "image-ref" ? "image" : "file") as "image" | "file",
    filename: ref.filename,
    mimeType: ref.mimeType,
    sizeBytes: ref.sizeBytes ?? bytes.byteLength,
    ...(!group && { storageKey: ref.storageKey }),
  };
  if (ref.mimeType.startsWith("image/")) {
    return base;
  }
  const slice = bytes.subarray(0, MAX_TEXT_PREVIEW_BYTES);
  return {
    ...base,
    content: slice.toString("utf8"),
    truncated: bytes.byteLength > MAX_TEXT_PREVIEW_BYTES,
  };
}

export const READ_CHANNEL_ATTACHMENT_TOOL = {
  name: "read_channel_attachment",
  description:
    "Read a read-only attachment from a channel mirror conversation. Provide conversation_id (or rely on current conversation), optional message_id, and attachment_index (0-based).",
  inputSchema: {
    type: "object",
    properties: {
      conversation_id: { type: "string" },
      message_id: { type: "string" },
      attachment_index: { type: "number" },
    },
    additionalProperties: false,
  },
} as const;
