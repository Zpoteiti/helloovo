import { and, asc, desc, eq } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import {
  memoryChunks,
  memoryDocumentVersions,
  memoryDocuments,
} from "../db/schema.js";

export type MemoryDocKey = "SOUL.md" | "MEMORY.md";

export const DEFAULT_MEMORY_SEED = [
  "# OvO Onboarding Notes",
  "- I have my own cloud workspace and optional sandbox, so I can keep helping even when the user's computer is offline.",
  "- With the user's explicit permission, I can connect to and operate their paired devices (files, commands, co-browser).",
  "- I can integrate Gmail, Google Calendar, Notion, GitHub, and other apps through Composio or MCP servers.",
  "- Once a useful integration is connected, I can offer to set up a Heartbeat or Cron task to check in proactively.",
].join("\n");

export function normalizeDocKey(docKey: string): MemoryDocKey | null {
  const lower = docKey.trim().toLowerCase();
  if (lower === "soul.md" || lower === "soul") return "SOUL.md";
  if (lower === "memory.md" || lower === "memory") return "MEMORY.md";
  return null;
}

export async function ensureMemoryDocuments(
  userId: string,
  database: Database = db,
) {
  for (const docKey of ["SOUL.md", "MEMORY.md"] as const) {
    const [existing] = await database
      .select()
      .from(memoryDocuments)
      .where(
        and(
          eq(memoryDocuments.userId, userId),
          eq(memoryDocuments.docKey, docKey),
        ),
      )
      .limit(1);
    if (!existing) {
      await database
        .insert(memoryDocuments)
        .values({
          userId,
          docKey,
          content: docKey === "MEMORY.md" ? DEFAULT_MEMORY_SEED : "",
          version: 1,
        })
        .onConflictDoNothing();
    }
  }
}

export async function getMemoryDocuments(
  userId: string,
  database: Database = db,
) {
  await ensureMemoryDocuments(userId, database);
  const docs = await database
    .select()
    .from(memoryDocuments)
    .where(eq(memoryDocuments.userId, userId));
  const soul = docs.find((doc) => doc.docKey === "SOUL.md");
  const memory = docs.find((doc) => doc.docKey === "MEMORY.md");
  const versions = await database
    .select()
    .from(memoryDocumentVersions)
    .where(eq(memoryDocumentVersions.userId, userId))
    .orderBy(desc(memoryDocumentVersions.createdAt))
    .limit(50);
  return { soul: soul!, memory: memory!, versions };
}

export async function updateMemoryDocument(input: {
  userId: string;
  docKey: MemoryDocKey;
  content: string;
  createdBy: "user" | "agent";
}, database: Database = db) {
  await ensureMemoryDocuments(input.userId, database);
  const [current] = await database
    .select()
    .from(memoryDocuments)
    .where(
      and(
        eq(memoryDocuments.userId, input.userId),
        eq(memoryDocuments.docKey, input.docKey),
      ),
    )
    .limit(1);
  if (!current) throw new Error("Memory document missing after ensure");
  const nextVersion = current.version + 1;
  const now = new Date();
  const [updated] = await database
    .update(memoryDocuments)
    .set({ content: input.content, version: nextVersion, updatedAt: now })
    .where(eq(memoryDocuments.id, current.id))
    .returning();
  await database.insert(memoryDocumentVersions).values({
    documentId: current.id,
    userId: input.userId,
    docKey: input.docKey,
    version: nextVersion,
    content: input.content,
    createdBy: input.createdBy,
  });
  return updated!;
}

export async function rollbackMemoryDocument(input: {
  userId: string;
  docKey: MemoryDocKey;
  version: number;
}, database: Database = db) {
  await ensureMemoryDocuments(input.userId, database);
  const [target] = await database
    .select({
      content: memoryDocumentVersions.content,
    })
    .from(memoryDocumentVersions)
    .where(
      and(
        eq(memoryDocumentVersions.userId, input.userId),
        eq(memoryDocumentVersions.docKey, input.docKey),
        eq(memoryDocumentVersions.version, input.version),
      ),
    )
    .limit(1);
  if (!target) return null;
  return updateMemoryDocument({
    userId: input.userId,
    docKey: input.docKey,
    content: target.content,
    createdBy: "user",
  }, database);
}

export async function appendToMemory(
  userId: string,
  addition: string,
  createdBy: "user" | "agent" = "agent",
  database: Database = db,
) {
  await ensureMemoryDocuments(userId, database);
  const [current] = await database
    .select()
    .from(memoryDocuments)
    .where(
      and(
        eq(memoryDocuments.userId, userId),
        eq(memoryDocuments.docKey, "MEMORY.md"),
      ),
    )
    .limit(1);
  const existing = current?.content ?? "";
  const separator = existing.trim() ? "\n\n" : "";
  return updateMemoryDocument({
    userId,
    docKey: "MEMORY.md",
    content: `${existing}${separator}${addition.trim()}`,
    createdBy,
  }, database);
}

export async function searchMemoryChunks(
  userId: string,
  query: string,
  limit = 5,
  database: Database = db,
) {
  const rows = await database
    .select()
    .from(memoryChunks)
    .where(eq(memoryChunks.userId, userId))
    .orderBy(asc(memoryChunks.chunkIndex));
  const needle = query.toLowerCase();
  return rows
    .filter((row) => row.content.toLowerCase().includes(needle))
    .slice(0, limit)
    .map((row) => ({
      chunkId: row.id,
      documentId: row.documentId,
      content: row.content,
      metadata: row.metadataJson,
    }));
}
