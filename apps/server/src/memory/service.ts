import { and, asc, desc, eq, ilike, or, sql, type SQL } from "drizzle-orm";
import { db, type Database } from "../db/index.js";
import {
  memoryChunks,
  memoryDocumentVersions,
  memoryDocuments,
} from "../db/schema.js";

export type MemoryDocKey = "SOUL.md" | "MEMORY.md";

export const MEMORY_SOFT_MAX_LINES = 200;
export const MEMORY_SOFT_MAX_BYTES = 25 * 1024;

export const DEFAULT_MEMORY_SEED = [
  "# OvO Onboarding Notes",
  "- I have my own cloud workspace and optional sandbox, so I can keep helping even when the user's computer is offline.",
  "- With the user's explicit permission, I can connect to and operate their paired devices (files, commands, co-browser).",
  "- I can integrate Gmail, Google Calendar, Notion, GitHub, and other apps through Composio or MCP servers.",
  "- Once a useful integration is connected, I can offer to set up a Heartbeat or Cron task to check in proactively.",
].join("\n");

export interface MemoryChunkSlice {
  chunkIndex: number;
  heading: string | null;
  content: string;
}

/**
 * Split a structured memory document into compact, heading-aware chunks so
 * keyword search can retrieve targeted sections without needing embeddings.
 */
export function splitMemoryIntoChunks(content: string, maxChars = 1200): MemoryChunkSlice[] {
  const trimmed = content.trim();
  if (!trimmed) return [];
  const lines = trimmed.split(/\r?\n/);
  const sections: Array<{ heading: string | null; lines: string[] }> = [];
  let currentHeading: string | null = null;
  let bucket: string[] = [];

  const flushSection = () => {
    const text = bucket.join("\n").trim();
    if (text) sections.push({ heading: currentHeading, lines: bucket });
    bucket = [];
  };

  for (const line of lines) {
    const headingMatch = line.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      flushSection();
      currentHeading = headingMatch[2]!.trim();
      bucket.push(line);
      continue;
    }
    bucket.push(line);
  }
  flushSection();

  const chunks: MemoryChunkSlice[] = [];
  for (const section of sections) {
    const full = section.lines.join("\n").trim();
    if (full.length <= maxChars) {
      chunks.push({
        chunkIndex: chunks.length,
        heading: section.heading,
        content: full,
      });
      continue;
    }
    const paragraphs = full.split(/\n{2,}/);
    let current = "";
    for (const para of paragraphs) {
      const candidate = current ? `${current}\n\n${para}` : para;
      if (candidate.length <= maxChars) {
        current = candidate;
      } else {
        if (current) {
          chunks.push({
            chunkIndex: chunks.length,
            heading: section.heading,
            content: current.trim(),
          });
        }
        if (para.length <= maxChars) {
          current = para;
        } else {
          for (let i = 0; i < para.length; i += maxChars) {
            chunks.push({
              chunkIndex: chunks.length,
              heading: section.heading,
              content: para.slice(i, i + maxChars).trim(),
            });
          }
          current = "";
        }
      }
    }
    if (current.trim()) {
      chunks.push({
        chunkIndex: chunks.length,
        heading: section.heading,
        content: current.trim(),
      });
    }
  }
  return chunks;
}

export function extractSearchTerms(query: string): string[] {
  const cleaned = query.trim().toLowerCase();
  if (!cleaned) return [];
  const terms = new Set<string>();
  for (const token of cleaned.split(/[\s,.;:!?，。；：！？/\\|()[\]{}'"`]+/)) {
    const t = token.trim();
    if (!t) continue;
    terms.add(t);
    // Add 2-char CJK bigrams for Chinese phrases longer than 2 chars.
    if (/[\u4e00-\u9fff]{3,}/.test(t)) {
      const cjk = t.match(/[\u4e00-\u9fff]+/g) ?? [];
      for (const run of cjk) {
        for (let i = 0; i < run.length - 1; i += 1) {
          terms.add(run.slice(i, i + 2));
        }
      }
    }
  }
  return [...terms].slice(0, 12);
}

export function scoreMemoryChunk(
  chunk: { content: string; heading?: string | null },
  terms: string[],
): number {
  const body = chunk.content.toLowerCase();
  const heading = (chunk.heading ?? "").toLowerCase();
  let score = 0;
  for (const term of terms) {
    if (heading && heading.includes(term)) score += 3;
    if (body.includes(term)) score += 1;
  }
  return score;
}

export function getMemorySoftLimitWarning(content: string): string | null {
  const lineCount = content ? content.split(/\r?\n/).length : 0;
  const byteSize = Buffer.byteLength(content, "utf8");
  if (lineCount > MEMORY_SOFT_MAX_LINES || byteSize > MEMORY_SOFT_MAX_BYTES) {
    return `Long-term memory is ${lineCount} lines / ${Math.round(byteSize / 1024)} KB (recommended soft limit: ${MEMORY_SOFT_MAX_LINES} lines / ${Math.round(MEMORY_SOFT_MAX_BYTES / 1024)} KB). Keep the main memory concise and structured so it stays fast and cache-friendly.`;
  }
  return null;
}

export async function getMemoryDocuments(
  userId: string,
  database: Database = db,
) {
  const read = () => database.select().from(memoryDocuments).where(eq(memoryDocuments.userId, userId));
  let docs = await read();
  const keys = ["SOUL.md", "MEMORY.md"] as const;
  const missing = keys.filter((key) => !docs.some((doc) => doc.docKey === key));
  if (missing.length) {
    for (const docKey of missing) {
      const [inserted] = await database
        .insert(memoryDocuments)
        .values({
          userId,
          docKey,
          content: docKey === "MEMORY.md" ? DEFAULT_MEMORY_SEED : "",
          version: 1,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted && docKey === "MEMORY.md" && inserted.content.trim()) {
        const slices = splitMemoryIntoChunks(inserted.content);
        if (slices.length > 0) {
          await database.insert(memoryChunks).values(
            slices.map((slice) => ({
              documentId: inserted.id,
              userId,
              chunkIndex: slice.chunkIndex,
              content: slice.content,
              metadataJson: {
                docKey,
                ...(slice.heading ? { heading: slice.heading } : {}),
              },
            })),
          );
        }
      }
    }
    // A concurrent initializer can win the insert.
    docs = await read();
  }
  const soul = docs.find((doc) => doc.docKey === "SOUL.md");
  const memory = docs.find((doc) => doc.docKey === "MEMORY.md");
  if (!soul || !memory) throw new Error("Memory document missing after initialization");
  return { soul, memory };
}

export async function listMemoryVersions(userId: string, database: Database = db) {
  return database
    .select({
      id: memoryDocumentVersions.id,
      docKey: memoryDocumentVersions.docKey,
      version: memoryDocumentVersions.version,
      createdBy: memoryDocumentVersions.createdBy,
      preview: sql<string>`left(${memoryDocumentVersions.content}, 180)`,
      createdAt: memoryDocumentVersions.createdAt,
    })
    .from(memoryDocumentVersions)
    .where(and(eq(memoryDocumentVersions.userId, userId), eq(memoryDocumentVersions.docKey, "MEMORY.md")))
    .orderBy(desc(memoryDocumentVersions.createdAt))
    .limit(50);
}

export async function updateMemoryDocument(input: {
  userId: string;
  docKey: MemoryDocKey;
  content: string;
  createdBy: "user" | "agent";
}, database: Database = db) {
  await getMemoryDocuments(input.userId, database);
  return database.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(memoryDocuments)
      .where(
        and(
          eq(memoryDocuments.userId, input.userId),
          eq(memoryDocuments.docKey, input.docKey),
        ),
      )
      .limit(1).for("update");
    if (!current) throw new Error("Memory document missing after ensure");
    const nextVersion = current.version + 1;
    const now = new Date();
    const [updated] = await tx
      .update(memoryDocuments)
      .set({ content: input.content, version: nextVersion, updatedAt: now })
      .where(eq(memoryDocuments.id, current.id))
      .returning();
    if (input.docKey === "MEMORY.md") {
      const item = { documentId: current.id, userId: input.userId, docKey: input.docKey };
      await tx.insert(memoryDocumentVersions).values([
        { ...item, version: current.version, content: current.content, createdBy: "user", createdAt: current.updatedAt },
        { ...item, version: nextVersion, content: input.content, createdBy: input.createdBy },
      ]).onConflictDoNothing();
    }
    // Sync heading/paragraph chunks inside the same transaction so search stays accurate.
    await tx.delete(memoryChunks).where(eq(memoryChunks.documentId, current.id));
    if (input.docKey === "MEMORY.md") {
      const slices = splitMemoryIntoChunks(input.content);
      if (slices.length > 0) {
        await tx.insert(memoryChunks).values(
          slices.map((slice) => ({
            documentId: current.id,
            userId: input.userId,
            chunkIndex: slice.chunkIndex,
            content: slice.content,
            metadataJson: {
              docKey: input.docKey,
              ...(slice.heading ? { heading: slice.heading } : {}),
            },
          })),
        );
      }
    }
    return updated!;
  });
}

export async function rollbackMemoryDocument(input: {
  docKey?: MemoryDocKey;
  userId: string;
  version: number;
}, database: Database = db) {
  if (input.docKey !== undefined && input.docKey !== "MEMORY.md") return null;
  const [target] = await database
    .select({
      content: memoryDocumentVersions.content,
    })
    .from(memoryDocumentVersions)
    .where(
      and(
        eq(memoryDocumentVersions.userId, input.userId),
        eq(memoryDocumentVersions.docKey, "MEMORY.md"),
        eq(memoryDocumentVersions.version, input.version),
      ),
    )
    .limit(1);
  if (!target) return null;
  return updateMemoryDocument({
    userId: input.userId,
    docKey: "MEMORY.md",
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
  const { memory } = await getMemoryDocuments(userId, database);
  const existing = memory.content;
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
  const terms = extractSearchTerms(query);
  if (terms.length === 0) return [];
  const patterns: SQL[] = terms.map((term) => {
    const escaped = term.replace(/[\\%_]/g, "\\$&");
    return ilike(memoryChunks.content, `%${escaped}%`);
  });
  const rows = await database
    .select()
    .from(memoryChunks)
    .where(and(eq(memoryChunks.userId, userId), or(...patterns)))
    .orderBy(desc(memoryChunks.createdAt), asc(memoryChunks.chunkIndex))
    .limit(200);

  return rows
    .map((row) => {
      const meta = (row.metadataJson ?? {}) as { heading?: string | null };
      return {
        row,
        score: scoreMemoryChunk({ content: row.content, heading: meta.heading }, terms),
      };
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.row.chunkIndex - b.row.chunkIndex)
    .slice(0, limit)
    .map(({ row, score }) => ({
      chunkId: row.id,
      documentId: row.documentId,
      content: row.content,
      metadata: row.metadataJson,
      score,
    }));
}
