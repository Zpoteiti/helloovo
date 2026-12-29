import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  user: { id: "user-1", email: "alice@example.com", name: "Alice" },
  devices: [] as Array<{ id: string; name: string; revokedAt: Date | null }>,
  workspaces: [] as Array<{ id: string; name: string; storagePrefix: string }>,
  deletedUsers: 0,
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...original,
    requireUser: vi.fn(async () => state.user),
  };
});

vi.mock("../src/agent/runtime.js", () => ({
  cancelRun: vi.fn(async () => true),
}));
vi.mock("../src/agent/sandbox-registry.js", () => ({
  evictSandboxesForUser: vi.fn(async () => undefined),
}));
vi.mock("../src/channels/manager.js", () => ({
  channelManager: { stopConnection: vi.fn(async () => undefined) },
}));
vi.mock("../src/mcp/device-gateway.js", () => ({
  closeDeviceConnection: vi.fn(),
}));
vi.mock("../src/agent/workspace-archive-cache.js", () => ({
  deleteWorkspaceArchiveCache: vi.fn(async () => undefined),
}));
vi.mock("../src/storage/index.js", () => ({
  workspaceStorage: {
    list: vi.fn(async () => []),
    delete: vi.fn(async () => undefined),
  },
}));

vi.mock("../src/db/index.js", async () => {
  const schema = await import("../src/db/schema.js");
  const rowsFor = (table: unknown) => {
    if (table === schema.users) return [state.user];
    if (table === schema.members) return [];
    if (table === schema.devices) return state.devices;
    if (table === schema.workspaces) return state.workspaces;
    return [];
  };
  return {
    db: {
      select: () => ({
        from: (table: unknown) => {
          const chain = {
            innerJoin: () => chain,
            where: () => chain,
            groupBy: async () => [],
            limit: async (n: number) => rowsFor(table).slice(0, n),
            then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
              Promise.resolve(rowsFor(table)).then(resolve, reject),
          };
          return chain;
        },
      }),
      delete: (table: unknown) => ({
        where: async () => {
          if (table === schema.users) state.deletedUsers += 1;
        },
      }),
    },
  };
});

import { meRoutes } from "../src/routes/me.js";

async function deleteMe() {
  return meRoutes.request("/api/me", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ confirmEmail: "alice@example.com" }),
  });
}

describe("DELETE /api/me ownership blocker", () => {
  beforeEach(() => {
    state.devices = [];
    state.workspaces = [];
    state.deletedUsers = 0;
  });

  it("blocks deletion with 409 when user owns an active device", async () => {
    state.devices = [
      { id: "d1", name: "MacBook Pro", revokedAt: null },
      { id: "d2", name: "Old Phone", revokedAt: new Date("2026-12-01T00:00:00Z") },
    ];
    state.workspaces = [
      { id: "w-def", name: "Default", storagePrefix: "users/user-1/workspace" },
    ];
    const res = await deleteMe();
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: { devices: unknown[]; workspaces: unknown[] } };
    };
    expect(body.error.code).toBe("conflict");
    expect(body.error.message).toContain("MacBook Pro");
    expect(body.error.message).not.toContain("Old Phone");
    expect(body.error.details).toEqual({
      devices: [{ id: "d1", name: "MacBook Pro" }],
      workspaces: [],
    });
    expect(state.deletedUsers).toBe(0);
  });

  it("blocks deletion with 409 when user owns a non-default workspace", async () => {
    state.workspaces = [
      { id: "w-def", name: "Default", storagePrefix: "users/user-1/workspace" },
      { id: "w-team", name: "Team Docs", storagePrefix: "workspaces/w-team" },
    ];
    const res = await deleteMe();
    expect(res.status).toBe(409);
    const body = (await res.json()) as {
      error: { code: string; message: string; details: { devices: unknown[]; workspaces: unknown[] } };
    };
    expect(body.error.code).toBe("conflict");
    expect(body.error.message).toContain("Team Docs");
    expect(body.error.message).not.toContain("Default");
    expect(body.error.details).toEqual({
      devices: [],
      workspaces: [{ id: "w-team", name: "Team Docs" }],
    });
    expect(state.deletedUsers).toBe(0);
  });

  it("allows deletion when user has only revoked devices and the Default workspace", async () => {
    state.devices = [
      { id: "d-old", name: "Retired Laptop", revokedAt: new Date("2026-12-01T00:00:00Z") },
    ];
    state.workspaces = [
      { id: "w-def", name: "Default", storagePrefix: "users/user-1/workspace" },
    ];
    const res = await deleteMe();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(state.deletedUsers).toBe(1);
  });
});
