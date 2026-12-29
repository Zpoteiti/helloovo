import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";

const mockState = vi.hoisted(() => ({
  caller: { id: "u-alice", name: "Alice", email: "alice@example.com" },
  memberships: [] as Array<{ userId: string; organizationId: string }>,
  users: [] as Array<{ id: string; name: string; email: string }>,
  devices: [] as Array<Record<string, unknown>>,
  shares: [] as Array<Record<string, unknown>>,
  throwUniqueOnUpdate: false,
  tableRef: {
    members: null as unknown,
    users: null as unknown,
    devices: null as unknown,
    resourceShares: null as unknown,
  },
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...actual,
    requireUser: vi.fn(async () => mockState.caller),
  };
});

vi.mock("../src/mcp/device-gateway.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/mcp/device-gateway.js")>();
  return {
    ...actual,
    isDeviceOnline: vi.fn(() => true),
    updateLiveDeviceOwner: vi.fn(),
  };
});

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  mockState.tableRef.members = schema.members;
  mockState.tableRef.users = schema.users;
  mockState.tableRef.devices = schema.devices;
  mockState.tableRef.resourceShares = schema.resourceShares;

  const camelOf = (col: string) =>
    col.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());

  const evalAtom = (row: Record<string, unknown>, raw: string, params: unknown[]): boolean => {
    const atom = raw.trim().replace(/^\(+|\)+$/g, "").trim();
    const isNullMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+is\s+null$/i.exec(atom);
    if (isNullMatch) {
      const val = row[camelOf(isNullMatch[1]!)];
      return val === null || val === undefined;
    }
    const lowerEqMatch = /^lower\((?:"[^"]+"\.)?"([^"]+)"\)\s*=\s*\$(\d+)$/i.exec(atom);
    if (lowerEqMatch) {
      const val = row[camelOf(lowerEqMatch[1]!)];
      const expected = params[Number(lowerEqMatch[2]) - 1];
      return String(val ?? "").toLowerCase() === String(expected ?? "").toLowerCase();
    }
    const inMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s*\(([^)]+)\)?$/i.exec(atom);
    if (inMatch) {
      const val = row[camelOf(inMatch[1]!)];
      const placeholders = [...inMatch[2]!.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
      return placeholders.includes(val);
    }
    const inSingleMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s+\$(\d+)$/i.exec(atom);
    if (inSingleMatch) {
      const val = row[camelOf(inSingleMatch[1]!)];
      const expected = params[Number(inSingleMatch[2]) - 1];
      return Array.isArray(expected) ? expected.includes(val) : val === expected;
    }
    const neMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s*<>\s*\$(\d+)$/i.exec(atom);
    if (neMatch) {
      return row[camelOf(neMatch[1]!)] !== params[Number(neMatch[2]) - 1];
    }
    const eqMatch = /^(?:"[^"]+"\.)?"([^"]+)"\s*=\s*\$(\d+)$/i.exec(atom);
    if (eqMatch) {
      return row[camelOf(eqMatch[1]!)] === params[Number(eqMatch[2]) - 1];
    }
    throw new Error(`Unhandled SQL atom in mock: ${atom} (params=${JSON.stringify(params)})`);
  };

  const evalCond = (row: Record<string, unknown>, cond: unknown): boolean => {
    if (!cond) return true;
    const { sql, params } = dialect.sqlToQuery(cond as never);
    return sql.split(/\s+and\s+/i).every((part) => evalAtom(row, part, params));
  };

  const rowsForTable = (table: unknown): Array<Record<string, unknown>> => {
    if (table === schema.members) return mockState.memberships as unknown as Array<Record<string, unknown>>;
    if (table === schema.users) return mockState.users as unknown as Array<Record<string, unknown>>;
    if (table === schema.devices) return mockState.devices;
    if (table === schema.resourceShares) return mockState.shares;
    return [];
  };

  const makeSelect = (projection?: Record<string, unknown>) => {
    let table: unknown = null;
    let joinedUsers = false;
    let whereCond: unknown = null;
    let maxRows: number | undefined;
    const chain: Record<string, unknown> = {
      from: (t: unknown) => {
        table = t;
        return chain;
      },
      innerJoin: (t: unknown) => {
        if (t === schema.users) joinedUsers = true;
        return chain;
      },
      leftJoin: () => chain,
      where: (c: unknown) => {
        whereCond = c;
        return chain;
      },
      limit: (n: number) => {
        maxRows = n;
        return chain;
      },
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        let rows = rowsForTable(table);
        if (table === schema.members && joinedUsers) {
          rows = mockState.memberships.flatMap((m) => {
            const u = mockState.users.find((x) => x.id === m.userId);
            return u ? [{ ...m, id: u.id, name: u.name, email: u.email }] : [];
          });
        }
        const filtered = rows.filter((r) => evalCond(r, whereCond));
        const limited = maxRows !== undefined ? filtered.slice(0, maxRows) : filtered;
        const out = projection
          ? limited.map((row) => {
              const projected: Record<string, unknown> = {};
              for (const [alias, col] of Object.entries(projection)) {
                const name = (col as { name?: string })?.name;
                projected[alias] = name ? row[camelOf(name)] : undefined;
              }
              return projected;
            })
          : limited;
        return Promise.resolve(out).then(resolve, reject);
      },
    };
    return chain;
  };

  const fakeDb = {
    select: (projection?: Record<string, unknown>) => makeSelect(projection),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          const apply = () => {
            if (table === schema.devices && mockState.throwUniqueOnUpdate) {
              throw Object.assign(new Error("duplicate key"), { code: "23505" });
            }
            const target = rowsForTable(table);
            const matched: Array<Record<string, unknown>> = [];
            for (const row of target) {
              if (evalCond(row, cond)) {
                Object.assign(row, patch);
                matched.push({ ...row });
              }
            }
            return matched;
          };
          return {
            returning: async () => apply(),
            then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
              Promise.resolve(apply()).then(resolve, reject),
          };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: async (cond: unknown) => {
        const target = rowsForTable(table);
        for (let i = target.length - 1; i >= 0; i -= 1) {
          if (evalCond(target[i]!, cond)) target.splice(i, 1);
        }
      },
    }),
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(fakeDb),
  };
  return { db: fakeDb };
});

import {
  resolveOrgPeerTransferTarget,
  transferResourceSharesOwnerInTx,
} from "../src/security/ownership-transfer.js";
import { AccessDeniedError } from "../src/security/access.js";
import { updateLiveDeviceOwner } from "../src/mcp/device-gateway.js";
import { deviceRoutes } from "../src/routes/devices.js";
import { handleRouteError } from "../src/routes/helpers.js";

function makeApp() {
  const app = new Hono();
  app.onError((err, c) => handleRouteError(c, err));
  app.route("/", deviceRoutes);
  return app;
}

describe("device ownership transfer & shared helpers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.throwUniqueOnUpdate = false;
    mockState.caller = { id: "u-alice", name: "Alice", email: "alice@example.com" };
    mockState.users = [
      { id: "u-alice", name: "Alice", email: "alice@example.com" },
      { id: "u-bob", name: "Bob", email: "bob@example.com" },
      { id: "u-outsider", name: "Eve", email: "eve@example.com" },
    ];
    mockState.memberships = [
      { userId: "u-alice", organizationId: "org-1" },
      { userId: "u-bob", organizationId: "org-1" },
      { userId: "u-outsider", organizationId: "org-2" },
    ];
    const now = new Date("2026-12-29T00:00:00Z");
    mockState.devices = [
      {
        id: "dev-1",
        ownerUserId: "u-alice",
        name: "MacBook",
        platform: "darwin",
        capabilitiesJson: [],
        appVersion: "1.0.0",
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
        revokedAt: null,
      },
      {
        id: "dev-revoked",
        ownerUserId: "u-alice",
        name: "OldBox",
        platform: "linux",
        capabilitiesJson: [],
        appVersion: "1.0.0",
        lastSeenAt: now,
        createdAt: now,
        updatedAt: now,
        revokedAt: now,
      },
    ];
    mockState.shares = [
      {
        id: "sh-bob-direct",
        resourceType: "device",
        resourceId: "dev-1",
        ownerUserId: "u-alice",
        targetType: "user",
        targetId: "u-bob",
        role: "operator",
      },
      {
        id: "sh-org",
        resourceType: "device",
        resourceId: "dev-1",
        ownerUserId: "u-alice",
        targetType: "org",
        targetId: "org-1",
        role: "viewer",
      },
      {
        id: "sh-other-user",
        resourceType: "device",
        resourceId: "dev-1",
        ownerUserId: "u-alice",
        targetType: "user",
        targetId: "u-carol",
        role: "viewer",
      },
      {
        id: "sh-ws-untouched",
        resourceType: "workspace",
        resourceId: "ws-1",
        ownerUserId: "u-alice",
        targetType: "user",
        targetId: "u-bob",
        role: "editor",
      },
    ];
  });

  it("validates org-peer recipients strictly (rejects self and non-peers)", async () => {
    await expect(resolveOrgPeerTransferTarget("u-alice", "u-alice")).rejects.toThrow(
      AccessDeniedError,
    );
    await expect(resolveOrgPeerTransferTarget("u-alice", "u-outsider")).rejects.toThrow(
      AccessDeniedError,
    );
    await expect(resolveOrgPeerTransferTarget("u-alice", "u-missing")).rejects.toThrow(
      AccessDeniedError,
    );
    const peer = await resolveOrgPeerTransferTarget("u-alice", "u-bob");
    expect(peer).toMatchObject({ id: "u-bob", name: "Bob", email: "bob@example.com" });
  });

  it("transfers device ownership, re-keys shares, removes redundant direct share, and updates live gateway", async () => {
    const app = makeApp();
    const res = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-bob" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      id: "dev-1",
      name: "MacBook",
      ownerUserId: "u-bob",
      ownerName: "Bob",
      isShared: true,
    });
    expect(mockState.devices.find((d) => d.id === "dev-1")?.ownerUserId).toBe("u-bob");
    expect(updateLiveDeviceOwner).toHaveBeenCalledWith("dev-1", "u-bob", "Bob", "MacBook");

    // Redundant direct share to Bob removed; org & other user shares re-keyed to Bob; workspace share untouched.
    expect(mockState.shares.find((s) => s.id === "sh-bob-direct")).toBeUndefined();
    expect(mockState.shares.find((s) => s.id === "sh-org")?.ownerUserId).toBe("u-bob");
    expect(mockState.shares.find((s) => s.id === "sh-other-user")?.ownerUserId).toBe("u-bob");
    expect(mockState.shares.find((s) => s.id === "sh-ws-untouched")?.ownerUserId).toBe("u-alice");
  });

  it("returns 409 on active name collision for target, supports optional rename, and rejects reserved names", async () => {
    const now = new Date();
    mockState.devices.push({
      id: "dev-bob-mac",
      ownerUserId: "u-bob",
      name: "macbook",
      platform: "darwin",
      capabilitiesJson: [],
      appVersion: "1.0.0",
      lastSeenAt: now,
      createdAt: now,
      updatedAt: now,
      revokedAt: null,
    });
    const app = makeApp();

    const collision = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-bob" }),
    });
    expect(collision.status).toBe(409);
    expect(updateLiveDeviceOwner).not.toHaveBeenCalled();

    const reserved = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-bob", name: "server" }),
    });
    expect(reserved.status).toBe(422);

    const renamed = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-bob", name: "Alice-MacBook" }),
    });
    expect(renamed.status).toBe(200);
    const body = (await renamed.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ ownerUserId: "u-bob", name: "Alice-MacBook" });
    expect(updateLiveDeviceOwner).toHaveBeenCalledWith("dev-1", "u-bob", "Bob", "Alice-MacBook");
  });

  it("rejects self-transfer (400), non-peer (403), revoked devices (404), non-owner (404), and DB 23505 race (409)", async () => {
    const app = makeApp();

    const selfRes = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-alice" }),
    });
    expect(selfRes.status).toBe(400);

    const nonPeer = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-outsider" }),
    });
    expect(nonPeer.status).toBe(403);

    const revoked = await app.request("/api/devices/dev-revoked/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-bob" }),
    });
    expect(revoked.status).toBe(404);

    mockState.caller = { id: "u-bob", name: "Bob", email: "bob@example.com" };
    const notOwner = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-alice" }),
    });
    expect(notOwner.status).toBe(404);

    mockState.caller = { id: "u-alice", name: "Alice", email: "alice@example.com" };
    mockState.throwUniqueOnUpdate = true;
    const race = await app.request("/api/devices/dev-1/transfer", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ targetUserId: "u-bob" }),
    });
    expect(race.status).toBe(409);
    expect(updateLiveDeviceOwner).not.toHaveBeenCalled();

    // Direct helper smoke check for workspace shares.
    const { db } = await import("../src/db/index.js");
    await transferResourceSharesOwnerInTx(db, "workspace", "ws-1", "u-bob");
    expect(mockState.shares.find((s) => s.id === "sh-ws-untouched")).toBeUndefined();
  });
});
