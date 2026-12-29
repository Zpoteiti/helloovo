import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const mockState = vi.hoisted(() => ({
  caller: { id: "u-alice", name: "Alice", email: "alice@example.com" },
  memberships: [] as Array<{ userId: string; organizationId: string }>,
  users: [] as Array<{ id: string; name: string; email: string }>,
  workspaces: [] as Array<Record<string, unknown>>,
  shares: [] as Array<Record<string, unknown>>,
  objectsByPrefix: new Map<string, Array<{ key: string; size: number; lastModified: Date }>>(),
  simulateRaceOnUpdate: false,
  quotaBytes: 1000,
  evictMock: vi.fn(async () => 0),
  tableRef: {
    members: null as unknown,
    users: null as unknown,
    workspaces: null as unknown,
    resourceShares: null as unknown,
  },
}));

vi.mock("../src/config.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/config.js")>();
  return {
    ...actual,
    config: new Proxy(actual.config, {
      get(target, prop) {
        if (prop === "workspaceQuotaBytes") return mockState.quotaBytes;
        return Reflect.get(target, prop);
      },
    }),
  };
});

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...actual,
    requireUser: vi.fn(async () => mockState.caller),
  };
});

vi.mock("../src/agent/sandbox-registry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent/sandbox-registry.js")>();
  return {
    ...actual,
    evictSandboxesForWorkspace: mockState.evictMock,
  };
});

vi.mock("../src/storage/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/index.js")>();
  return {
    ...actual,
    workspaceStorage: {
      ...actual.workspaceStorage,
      list: vi.fn(async (prefix: string) => mockState.objectsByPrefix.get(prefix) ?? []),
    },
  };
});

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  mockState.tableRef.members = schema.members;
  mockState.tableRef.users = schema.users;
  mockState.tableRef.workspaces = schema.workspaces;
  mockState.tableRef.resourceShares = schema.resourceShares;

  const camelOf = (col: string) =>
    col.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());

  const evalAtom = (row: Record<string, unknown>, raw: string, params: unknown[]): boolean => {
    const atom = raw.trim().replace(/^\(+|\)+$/g, "").trim();
    const inMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s*\(([^)]+)\)?$/i.exec(atom);
    if (inMatch) {
      const val = row[camelOf(inMatch[1]!)];
      const placeholders = [...inMatch[2]!.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
      return placeholders.includes(val);
    }
    const eqMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s*=\s*\$(\d+)$/i.exec(atom);
    if (eqMatch) {
      return row[camelOf(eqMatch[1]!)] === params[Number(eqMatch[2]) - 1];
    }
    throw new Error(`Unsupported SQL atom in workspace transfer mock: ${atom}`);
  };

  const matches = (row: Record<string, unknown>, where: unknown): boolean => {
    if (!where) return true;
    const { sql, params } = dialect.sqlToQuery(where as never);
    return sql
      .split(/\s+and\s+/i)
      .every((part) => evalAtom(row, part, params));
  };

  const rowsForTable = (table: unknown): Array<Record<string, unknown>> => {
    if (table === mockState.tableRef.members) return mockState.memberships as never;
    if (table === mockState.tableRef.users) return mockState.users as never;
    if (table === mockState.tableRef.workspaces) return mockState.workspaces;
    if (table === mockState.tableRef.resourceShares) return mockState.shares;
    throw new Error("Unexpected table in mock db");
  };

  const dbImpl = {
    select: (proj?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        const joinTables: Array<unknown> = [];
        const makeExec = (where: unknown, lim?: number) => {
          let rows: Array<Record<string, unknown>>;
          if (joinTables.length === 1 && table === mockState.tableRef.members) {
            rows = [];
            for (const m of mockState.memberships) {
              const u = mockState.users.find((x) => x.id === m.userId);
              if (u) rows.push({ ...u, ...m });
            }
          } else {
            rows = rowsForTable(table);
          }
          const filtered = rows.filter((r) => matches(r, where));
          const sliced = lim !== undefined ? filtered.slice(0, lim) : filtered;
          if (!proj) return sliced;
          return sliced.map((r) => {
            const out: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(proj)) {
              const colName = (v as { name?: string })?.name;
              out[k] = colName ? r[camelOf(colName)] : r[k];
            }
            return out;
          });
        };
        const builder = {
          innerJoin: (jt: unknown) => {
            joinTables.push(jt);
            return builder;
          },
          where: (w: unknown) => ({
            limit: (n: number) => Promise.resolve(makeExec(w, n)),
            then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              Promise.resolve(makeExec(w)).then(res, rej),
          }),
        };
        return builder;
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (w: unknown) => {
          const run = () => {
            if (table === mockState.tableRef.workspaces && mockState.simulateRaceOnUpdate) {
              return [];
            }
            const rows = rowsForTable(table);
            const updated: Array<Record<string, unknown>> = [];
            for (const r of rows) {
              if (matches(r, w)) {
                Object.assign(r, patch);
                updated.push({ ...r });
              }
            }
            return updated;
          };
          return {
            returning: () => Promise.resolve(run()),
            then: (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
              Promise.resolve(run()).then(res, rej),
          };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (w: unknown) => {
        const rows = rowsForTable(table);
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (matches(rows[i]!, w)) rows.splice(i, 1);
        }
        return Promise.resolve();
      },
    }),
    transaction: async <T>(fn: (tx: typeof dbImpl) => Promise<T>): Promise<T> => fn(dbImpl),
  };

  return { db: dbImpl };
});

import { workspaceRoutes } from "../src/routes/workspaces.js";

describe("POST /api/workspaces/:id/transfer", () => {
  const app = new Hono();
  app.route("/", workspaceRoutes);

  beforeEach(() => {
    mockState.caller = { id: "u-alice", name: "Alice", email: "alice@example.com" };
    mockState.memberships = [
      { userId: "u-alice", organizationId: "org-1" },
      { userId: "u-bob", organizationId: "org-1" },
      { userId: "u-eve", organizationId: "org-other" },
    ];
    mockState.users = [
      { id: "u-alice", name: "Alice", email: "alice@example.com" },
      { id: "u-bob", name: "Bob", email: "bob@example.com" },
      { id: "u-eve", name: "Eve", email: "eve@example.com" },
    ];
    mockState.workspaces = [
      {
        id: "ws-default",
        ownerUserId: "u-alice",
        orgId: null,
        name: "Default",
        storagePrefix: "users/u-alice/workspace",
      },
      {
        id: "ws-proj",
        ownerUserId: "u-alice",
        orgId: null,
        name: "Project",
        storagePrefix: "workspaces/ws-proj",
      },
      {
        id: "ws-bob-default",
        ownerUserId: "u-bob",
        orgId: null,
        name: "Default",
        storagePrefix: "users/u-bob/workspace",
      },
    ];
    mockState.shares = [
      {
        id: "sh-bob",
        resourceType: "workspace",
        resourceId: "ws-proj",
        ownerUserId: "u-alice",
        targetType: "user",
        targetId: "u-bob",
        role: "editor",
      },
      {
        id: "sh-org",
        resourceType: "workspace",
        resourceId: "ws-proj",
        ownerUserId: "u-alice",
        targetType: "org",
        targetId: "org-1",
        role: "viewer",
      },
      {
        id: "sh-eve",
        resourceType: "workspace",
        resourceId: "ws-proj",
        ownerUserId: "u-alice",
        targetType: "user",
        targetId: "u-eve",
        role: "viewer",
      },
    ];
    mockState.objectsByPrefix = new Map([
      ["workspaces/ws-proj", [{ key: "workspaces/ws-proj/a.txt", size: 400, lastModified: new Date() }]],
      ["users/u-bob/workspace", [{ key: "users/u-bob/workspace/b.txt", size: 300, lastModified: new Date() }]],
    ]);
    mockState.simulateRaceOnUpdate = false;
    mockState.quotaBytes = 1000;
    mockState.evictMock.mockClear();
  });

  const post = (id: string, body: unknown) =>
    app.request(`/api/workspaces/${id}/transfer`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  it("transfers ownership, re-keys shares, removes redundant direct share, and evicts sandboxes", async () => {
    const res = await post("ws-proj", { targetUserId: "u-bob" });
    expect(res.status).toBe(200);
    const json = (await res.json()) as Record<string, unknown>;
    expect(json.ownerUserId).toBe("u-bob");
    expect(json.ownerName).toBe("Bob");
    expect(json.isDefault).toBe(false);
    expect(json.shareable).toBe(true);

    expect(mockState.workspaces.find((w) => w.id === "ws-proj")?.ownerUserId).toBe("u-bob");
    expect(mockState.shares.map((s) => s.id).sort()).toEqual(["sh-eve", "sh-org"]);
    expect(mockState.shares.every((s) => s.ownerUserId === "u-bob")).toBe(true);
    expect(mockState.evictMock).toHaveBeenCalledWith("ws-proj");
  });

  it("rejects Default workspace, self, non-owner, and non-peer transfers", async () => {
    expect((await post("ws-default", { targetUserId: "u-bob" })).status).toBe(403);
    expect((await post("ws-proj", { targetUserId: "u-alice" })).status).toBe(400);
    expect((await post("ws-bob-default", { targetUserId: "u-alice" })).status).toBe(400);
    expect((await post("ws-bob-default", { targetUserId: "u-eve" })).status).toBe(404);
    expect((await post("ws-proj", { targetUserId: "u-eve" })).status).toBe(403);
    expect(mockState.evictMock).not.toHaveBeenCalled();
  });

  it("rejects transfer with 413 when recipient lacks quota", async () => {
    mockState.quotaBytes = 600; // Bob has 300 + ws-proj has 400 = 700 > 600
    const res = await post("ws-proj", { targetUserId: "u-bob" });
    expect(res.status).toBe(413);
    expect(mockState.workspaces.find((w) => w.id === "ws-proj")?.ownerUserId).toBe("u-alice");
    expect(mockState.evictMock).not.toHaveBeenCalled();
  });

  it("returns 409 when concurrent transfer wins the conditional update", async () => {
    mockState.simulateRaceOnUpdate = true;
    const res = await post("ws-proj", { targetUserId: "u-bob" });
    expect(res.status).toBe(409);
    expect(mockState.shares.every((s) => s.ownerUserId === "u-alice")).toBe(true);
    expect(mockState.evictMock).not.toHaveBeenCalled();
  });
});
