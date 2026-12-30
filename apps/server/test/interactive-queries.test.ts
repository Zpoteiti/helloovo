import { drizzle } from "drizzle-orm/pg-proxy";
import { expect, it } from "vitest";
import { listMessages } from "../src/db/conversation-repo.js";
import type { Database } from "../src/db/index.js";
import { memoryDocuments, resourceShares, workspaces } from "../src/db/schema.js";
import { getMemoryDocuments } from "../src/memory/service.js";
import { assertResourceAccess } from "../src/security/access.js";
import { createSimpleSelectDb } from "./helpers/mock-db.js";

it("bounds the ordered message query in Postgres, including an exclusive zero cursor", async () => {
  const calls: { sql: string; params: unknown[] }[] = [];
  const database = drizzle(async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [] };
  }) as unknown as Database;
  await listMessages("chat", { minSeq: 7, afterSeq: 0, limit: 2 }, database);
  await listMessages("chat", {}, database);
  expect(calls).toHaveLength(2);
  expect(calls[0]!.sql).toMatch(/"conversation_id" = \$1.*"seq" >= \$2.*"seq" > \$3.*order by .*"seq" asc limit \$4/);
  expect(calls[0]!.params).toEqual(["chat", 7, 0, 2]);
  expect(calls[1]!.params).toEqual(["chat"]);
  expect(calls[1]!.sql).not.toContain("limit");
});

it("reads only the two current documents when preparing model context", async () => {
  const reads: unknown[] = [];
  const documents = [{ docKey: "SOUL.md", content: "voice" }, { docKey: "MEMORY.md", content: "facts" }];
  const database = createSimpleSelectDb((table) => {
    reads.push(table);
    return table === memoryDocuments ? documents : [];
  }) as unknown as Database;
  const result = await getMemoryDocuments("owner", database);
  expect(result.soul.content).toBe("voice");
  expect(result.memory.content).toBe("facts");
  expect(reads).toHaveLength(1);
  expect(reads[0]).toBe(memoryDocuments);
});

it("checks ownership once, keeping missing, invisible and insufficient roles distinct", async () => {
  const reads: unknown[] = [];
  let owner: string | null = "self";
  let shared = false;
  const database = createSimpleSelectDb((table) => {
    reads.push(table);
    if (table === workspaces && owner) return [{ ownerUserId: owner }];
    if (table === resourceShares && shared) return [{ role: "viewer" }];
    return [];
  }) as unknown as Database;
  const check = () => assertResourceAccess("self", "workspace", "docs", "editor", database);
  await expect(check()).resolves.toBe("admin");
  expect(reads).toHaveLength(1);
  expect(reads[0]).toBe(workspaces);
  owner = null;
  await expect(check()).rejects.toMatchObject({ code: "not_found" });
  owner = "peer";
  await expect(check()).rejects.toMatchObject({ code: "not_found" });
  shared = true;
  await expect(check()).rejects.toMatchObject({ code: "forbidden" });
  expect(reads.filter(table => table === workspaces)).toHaveLength(4);
});
