import { and, asc, eq, inArray } from "drizzle-orm";
import type { SendMessageInput } from "@helloovo/shared";
import { db } from "../db/index.js";
import { agentRuns, conversations, pendingMessages } from "../db/schema.js";
import { appendMessagesInTx } from "../db/conversation-repo.js";
import { REPLICA_ID } from "../infra/redis.js";
import { listAccessibleWorkspacesForUser } from "../security/access.js";
import { attachmentWorkspacePath } from "./message-mapping.js";

export interface PendingMessageItem {
  id: string;
  content: string;
  attachments: SendMessageInput["attachments"];
  steer: boolean;
  createdAt: string;
}

export function sortPendingMessageRows<T extends { createdAt: Date; id: string }>(
  rows: T[],
): T[] {
  return [...rows].sort(
    (a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id),
  );
}

export function toPendingMessageItem(
  row: typeof pendingMessages.$inferSelect,
): PendingMessageItem {
  return {
    id: row.id,
    content: row.content,
    attachments: Array.isArray(row.attachmentsJson) ? row.attachmentsJson : [],
    steer: row.steer,
    createdAt: row.createdAt.toISOString(),
  };
}

function buildUserMessagePartsWithPrefixes(
  content: string,
  attachments: SendMessageInput["attachments"],
  allowedPrefixes: string[],
): unknown[] {
  const userParts: unknown[] = [];
  if (content.trim()) userParts.push({ type: "text", text: content });
  for (const attachment of attachments) {
    const wsPath = attachmentWorkspacePath(attachment.storageKey, attachment.filename);
    const image = attachment.mimeType.startsWith("image/");
    const detail = `${wsPath} (${attachment.mimeType}, ${attachment.sizeBytes} bytes)`;
    userParts.push({
      type: "text",
      text: image
        ? `[Image attachment: ${detail} — attached inline when vision is enabled; do not call read_file on it unless you need the file on disk.]`
        : `[File attachment: ${detail}]`,
    });
    if (allowedPrefixes.some((prefix) => attachment.storageKey.startsWith(`${prefix}/`))) {
      userParts.push({
        type: image ? "image-ref" : "file-ref",
        storageKey: attachment.storageKey,
        filename: attachment.filename,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      });
    }
  }
  return userParts;
}

export async function buildUserMessageParts(
  userId: string,
  content: string,
  attachments: SendMessageInput["attachments"] = [],
): Promise<unknown[]> {
  const allowedPrefixes =
    attachments.length > 0
      ? (await listAccessibleWorkspacesForUser(userId)).map((ws) => ws.storagePrefix)
      : [];
  return buildUserMessagePartsWithPrefixes(content, attachments, allowedPrefixes);
}

/**
 * Both delivery modes lock in the same order: conversation, active run
 * (if steering), pending rows by ID, then the message sequence lock. User
 * messages, any successor and delivered flags become visible together.
 */
export async function handoffPending(conversationId: string, activeRunId?: string) {
  const prefixes = new Map<string, string[]>();
  for (let attempt = 0; attempt < 3; attempt++) {
    const outcome = await db.transaction(async tx => {
      const [conversation] = await tx.select().from(conversations)
        .where(eq(conversations.id, conversationId)).limit(1).for("no key update");
      if (!conversation || conversation.kind === "channel_mirror") return null;
      const same = eq(agentRuns.conversationId, conversationId);
      if (activeRunId) {
        const [owned] = await tx.select({ id: agentRuns.id }).from(agentRuns)
          .where(and(eq(agentRuns.id, activeRunId), same, eq(agentRuns.status, "running"),
            eq(agentRuns.leaseOwner, REPLICA_ID), eq(agentRuns.cancelRequested, false)))
          .limit(1).for("no key update");
        if (!owned) return null;
      } else {
        const [active] = await tx.select({ id: agentRuns.id }).from(agentRuns)
          .where(and(same, inArray(agentRuns.status, ["queued", "running", "waiting_approval"]))).limit(1);
        if (active) return null;
      }
      const pending = and(eq(pendingMessages.conversationId, conversationId), eq(pendingMessages.status, "pending"),
        activeRunId ? eq(pendingMessages.steer, true) : undefined);
      const rows = sortPendingMessageRows(await tx.select().from(pendingMessages)
        .where(pending).orderBy(asc(pendingMessages.id)).for("update"));
      const first = rows[0];
      if (!first) return null;
      // Resolving attachments can use other database connections. Release the
      // row locks, resolve permissions, and check the batch again before saving.
      const missing = rows.filter(r => r.attachmentsJson?.length && !prefixes.has(r.userId));
      if (missing.length) return { lookup: new Set(missing.map(r => r.userId)) };

      const messages = await appendMessagesInTx(tx, conversationId, rows.map(r => ({
        role: "user", userId: r.userId, partsJson: buildUserMessagePartsWithPrefixes(
          r.content, r.attachmentsJson ?? [], prefixes.get(r.userId) ?? [],
        ),
      })));
      const runId = activeRunId ?? crypto.randomUUID();
      if (!activeRunId) await tx.insert(agentRuns).values({
        id: runId, status: "queued", conversationId, userId: first.userId,
        triggerSource: conversation.kind === "automation" ? "heartbeat" : "web",
        modelJson: rows.at(-1)!.modelJson ?? first.modelJson ?? conversation.lastUsedModelJson,
        permissionMode: conversation.permissionMode,
      });
      const updated = await tx.update(pendingMessages).set({ status: "delivered", updatedAt: new Date() })
        .where(and(pending, inArray(pendingMessages.id, rows.map(r => r.id))))
        .returning({ id: pendingMessages.id });
      if (updated.length !== rows.length || messages.length !== rows.length) throw new Error("Pending delivery count mismatch");
      return { messages, runId, rows };
    });
    if (!outcome) return null;
    if (!outcome.lookup) return outcome;
    for (const id of outcome.lookup) {
      const accessible = await listAccessibleWorkspacesForUser(id);
      prefixes.set(id, accessible.map(ws => ws.storagePrefix));
    }
  }
  // All transactions so far were read-only. The next sweep retries the batch.
  throw new Error("The attachment list changed during delivery.");
}
