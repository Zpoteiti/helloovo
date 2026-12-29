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
  const { createPgMockDb } = await import("./helpers/mock-db.js");
  mockState.tableRef.members = schema.members;
  mockState.tableRef.users = schema.users;
  mockState.tableRef.devices = schema.devices;
  mockState.tableRef.resourceShares = schema.resourceShares;

  const db = createPgMockDb({
    rowsForTable: (table) => {
      if (table === schema.members) return mockState.memberships as unknown as Array<Record<string, unknown>>;
      if (table === schema.users) return mockState.users as unknown as Array<Record<string, unknown>>;
      if (table === schema.devices) return mockState.devices;
      if (table === schema.resourceShares) return mockState.shares;
      return [];
    },
    joinRows: (table, joined) =>
      table === schema.members && joined.includes(schema.users)
        ? mockState.memberships.flatMap((m) => {
            const u = mockState.users.find((x) => x.id === m.userId);
            return u ? [{ ...m, id: u.id, name: u.name, email: u.email }] : [];
          })
        : null,
    onBeforeUpdate: (table) => {
      if (table === schema.devices && mockState.throwUniqueOnUpdate) {
        throw Object.assign(new Error("duplicate key"), { code: "23505" });
      }
      return null;
    },
  });
  return { db };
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
