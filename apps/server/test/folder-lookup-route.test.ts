import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { FolderLookupResultSchema } from "@helloovo/shared";

const mockState = vi.hoisted(() => ({
  caller: { id: "u-alice", name: "Alice", email: "alice@example.com" },
  workspaces: [] as Array<Record<string, unknown>>,
  folders: [] as Array<Record<string, unknown>>,
  writeAttempts: 0,
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return { ...actual, requireUser: vi.fn(async () => mockState.caller) };
});

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  const db = createPgMockDb({
    rowsForTable: (table) => {
      if (table === schema.workspaces) return mockState.workspaces;
      if (table === schema.sharedFolders) return mockState.folders;
      throw new Error("Unexpected table in mock db");
    },
    onBeforeInsert: () => {
      mockState.writeAttempts += 1;
      throw new Error("Unexpected insert during read-only folder lookup");
    },
    onBeforeUpdate: () => {
      mockState.writeAttempts += 1;
      throw new Error("Unexpected update during read-only folder lookup");
    },
    onBeforeDelete: () => {
      mockState.writeAttempts += 1;
      throw new Error("Unexpected delete during read-only folder lookup");
    },
  });
  return { db };
});

import { workspaceRoutes } from "../src/routes/workspaces.js";

describe("GET /api/workspaces/:id/folders", () => {
  const app = new Hono();
  app.route("/", workspaceRoutes);

  beforeEach(() => {
    mockState.caller = { id: "u-alice", name: "Alice", email: "alice@example.com" };
    mockState.writeAttempts = 0;
    mockState.workspaces = [
      { id: "ws-default", ownerUserId: "u-alice", name: "Default", storagePrefix: "users/u-alice/workspace" },
      { id: "ws-proj", ownerUserId: "u-alice", name: "Project", storagePrefix: "workspaces/ws-proj" },
      { id: "ws-bob", ownerUserId: "u-bob", name: "Bob", storagePrefix: "workspaces/ws-bob" },
    ];
    mockState.folders = [
      { id: "fld_docs", workspaceId: "ws-default", path: "Docs/Budget" },
      { id: "fld_proj", workspaceId: "ws-proj", path: "Assets" },
    ];
  });

  const lookup = (id: string, path?: string) =>
    app.request(`/api/workspaces/${encodeURIComponent(id)}/folders${path === undefined ? "" : `?path=${encodeURIComponent(path)}`}`);

  it("returns { folder: null } with no DB writes when no folder identity exists", async () => {
    const res = await lookup("ws-default", "Docs");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const parsed = FolderLookupResultSchema.parse(await res.json());
    expect(parsed).toEqual({ folder: null });
    expect(mockState.folders).toHaveLength(2);
    expect(mockState.writeAttempts).toBe(0);
  });

  it("returns the matching owned FolderInfo without matching parent/child prefixes", async () => {
    const res = await lookup("ws-default", "Docs/Budget");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(FolderLookupResultSchema.parse(await res.json())).toEqual({
      folder: { id: "fld_docs", workspaceId: "ws-default", path: "Docs/Budget", name: "Budget" },
    });
    expect(FolderLookupResultSchema.parse(await (await lookup("ws-default", "Docs/Budget/Q1")).json())).toEqual({ folder: null });
    expect(FolderLookupResultSchema.parse(await (await lookup("ws-proj", "Assets")).json())).toEqual({
      folder: { id: "fld_proj", workspaceId: "ws-proj", path: "Assets", name: "Assets" },
    });
    expect(mockState.writeAttempts).toBe(0);
  });

  it("rejects missing, invalid, or reserved paths with 400", async () => {
    for (const [id, path] of [
      ["ws-default", undefined],
      ["ws-default", ""],
      ["ws-default", "../escape"],
      ["ws-default", ".offload"],
      ["ws-default", ".ovo/settings.json"],
      ["ws-default", ".config"],
    ] as const) {
      const res = await lookup(id, path);
      expect(res.status, `${id}:${String(path)}`).toBe(400);
    }
    expect(mockState.writeAttempts).toBe(0);
  });

  it("rejects non-owned, missing, or virtual fld_ roots with 403", async () => {
    for (const id of ["ws-bob", "ws-missing", "fld_docs"]) {
      const res = await lookup(id, "Docs");
      expect(res.status, id).toBe(403);
    }
    expect(mockState.writeAttempts).toBe(0);
  });
});
