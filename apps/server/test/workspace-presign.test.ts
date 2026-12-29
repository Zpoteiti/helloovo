import { Hono } from "hono";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  user: {
    id: "user-1",
    email: "test@example.com",
    name: "Test User",
    image: null,
  } as { id: string; email: string; name: string; image: string | null } | null,
  workspace: {
    id: "ws-1",
    ownerUserId: "user-1",
    orgId: null,
    name: "Docs",
    storagePrefix: "workspaces/ws-1",
  },
  accessError: null as Error | null,
  exists: true,
  presignGet: vi.fn(async (key: string, ttl?: number) => {
    return `https://storage.example/${key}?X-Amz-Expires=${ttl ?? 0}`;
  }),
}));

vi.mock("../src/auth/context.js", () => ({
  resolveRequestUser: async () => state.user,
}));

vi.mock("../src/db/index.js", () => ({
  db: {
    select: () => ({
      from: () => ({
        where: () => ({
          limit: async () => (state.workspace ? [state.workspace] : []),
        }),
      }),
    }),
  },
}));

vi.mock("../src/security/access.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/security/access.js")>();
  return {
    ...actual,
    assertResourceAccess: async (_userId: string, _type: string, resourceId: string) => {
      if (state.accessError) throw state.accessError;
      if (!state.workspace || resourceId !== state.workspace.id) {
        throw new actual.ResourceNotFoundError();
      }
      return "viewer";
    },
  };
});

vi.mock("../src/storage/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/storage/index.js")>();
  return {
    ...actual,
    workspaceStorage: {
      kind: "s3",
      exists: async () => state.exists,
      presignGet: (key: string, ttl?: number) => state.presignGet(key, ttl),
    },
  };
});

let app: Hono;
let workspaceRoutesModule: typeof import("../src/routes/workspaces.js");
let workspaceStorageModule: typeof import("../src/storage/index.js");
let accessModule: typeof import("../src/security/access.js");

beforeAll(async () => {
  workspaceRoutesModule = await import("../src/routes/workspaces.js");
  workspaceStorageModule = await import("../src/storage/index.js");
  accessModule = await import("../src/security/access.js");
  app = new Hono();
  app.route("/", workspaceRoutesModule.workspaceRoutes);
});

beforeEach(() => {
  state.user = {
    id: "user-1",
    email: "test@example.com",
    name: "Test User",
    image: null,
  };
  state.workspace = {
    id: "ws-1",
    ownerUserId: "user-1",
    orgId: null,
    name: "Docs",
    storagePrefix: "workspaces/ws-1",
  };
  state.accessError = null;
  state.exists = true;
  state.presignGet.mockClear();
  (workspaceStorageModule.workspaceStorage as { presignGet?: unknown }).presignGet =
    (key: string, ttl?: number) => state.presignGet(key, ttl);
});

async function requestPresign(body: unknown, id = "ws-1") {
  return await app.request(`/api/workspaces/${id}/files/presign`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

describe("workspace presign key containment helper", () => {
  it("resolves nested paths inside the workspace prefix", () => {
    expect(
      workspaceRoutesModule.resolveWorkspacePresignKey(
        "workspaces/ws-1",
        "reports/q4.pdf",
      ),
    ).toEqual({
      key: "workspaces/ws-1/reports/q4.pdf",
      relativePath: "reports/q4.pdf",
    });
  });

  it("rejects path traversal, backslash traversal, and empty paths", () => {
    for (const bad of [
      "../ws-2/secret.txt",
      "reports/../../ws-2/secret.txt",
      "..\\ws-2\\secret.txt",
      "",
      "   ",
    ]) {
      expect(() =>
        workspaceRoutesModule.resolveWorkspacePresignKey("workspaces/ws-1", bad),
      ).toThrow();
    }
  });
});

describe("POST /api/workspaces/:id/files/presign", () => {
  it("requires authentication", async () => {
    state.user = null;
    const response = await requestPresign({ path: "a.txt", confirmed: true });
    expect(response.status).toBe(401);
    expect(state.presignGet).not.toHaveBeenCalled();
  });

  it("requires explicit user confirmation confirmed: true", async () => {
    for (const body of [
      { path: "reports/q4.pdf" },
      { path: "reports/q4.pdf", confirmed: false },
    ]) {
      const response = await requestPresign(body);
      expect(response.status).toBe(403);
      const payload = (await response.json()) as { error: { code: string } };
      expect(payload.error.code).toBe("confirmation_required");
    }
    const invalid = await requestPresign({
      path: "reports/q4.pdf",
      confirmed: "yes",
    });
    expect(invalid.status).toBe(400);
    expect(state.presignGet).not.toHaveBeenCalled();
  });

  it("enforces workspace access checks", async () => {
    state.accessError = new accessModule.AccessDeniedError("nope");
    const response = await requestPresign({ path: "a.txt", confirmed: true });
    expect(response.status).toBe(403);
    expect(state.presignGet).not.toHaveBeenCalled();
  });

  it("blocks path traversal and prefix escapes (IDOR protection)", async () => {
    for (const bad of [
      "../ws-2/secret.txt",
      "reports/../../ws-2/secret.txt",
      "..\\ws-2\\secret.txt",
    ]) {
      const response = await requestPresign({ path: bad, confirmed: true });
      expect(response.status, bad).toBe(400);
      expect(state.presignGet).not.toHaveBeenCalled();
    }
  });

  it("returns a 300-second presigned GET URL inside the workspace prefix", async () => {
    const response = await requestPresign({
      path: "reports/q4.pdf",
      confirmed: true,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      url: string;
      path: string;
      storageKey: string;
      expiresInSeconds: number;
      expiresAt: string;
    };
    expect(body).toMatchObject({
      url: "https://storage.example/workspaces/ws-1/reports/q4.pdf?X-Amz-Expires=300",
      path: "reports/q4.pdf",
      storageKey: "workspaces/ws-1/reports/q4.pdf",
      expiresInSeconds: 300,
    });
    expect(Date.parse(body.expiresAt)).toBeGreaterThan(Date.now());
    expect(state.presignGet).toHaveBeenCalledTimes(1);
    expect(state.presignGet).toHaveBeenCalledWith(
      "workspaces/ws-1/reports/q4.pdf",
      300,
    );
  });

  it("returns 404 when the file does not exist", async () => {
    state.exists = false;
    const response = await requestPresign({ path: "missing.pdf", confirmed: true });
    expect(response.status).toBe(404);
    expect(state.presignGet).not.toHaveBeenCalled();
  });

  it("returns 501 when the storage backend cannot presign", async () => {
    delete (workspaceStorageModule.workspaceStorage as { presignGet?: unknown })
      .presignGet;
    const response = await requestPresign({ path: "a.txt", confirmed: true });
    expect(response.status).toBe(501);
    const body = (await response.json()) as { error: { code: string } };
    expect(body.error.code).toBe("presign_not_supported");
  });
});

describe("workspace route traversal guards & purgeStoragePrefix", () => {
  it("rejects orgId on POST /api/workspaces under owner-only workspaces", async () => {
    const res = await app.request("/api/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Team", orgId: "org-1" }),
    });
    expect(res.status).toBe(400);
  });

  it("rejects traversal paths consistently across list, raw, content, PUT, and DELETE routes", async () => {
    for (const [method, url] of [
      ["GET", "/api/workspaces/ws-1/files?path=../ws-2"],
      ["GET", "/api/workspaces/ws-1/files/raw?path=..\\ws-2\\secret.txt"],
      ["GET", "/api/workspaces/ws-1/files/content?path=../ws-2/secret.txt"],
      ["PUT", "/api/workspaces/ws-1/files/content?path=../ws-2/evil.txt"],
      ["DELETE", "/api/workspaces/ws-1/files?path=../ws-2/secret.txt"],
    ] as const) {
      const res = await app.request(url, {
        method,
        ...(method === "PUT" ? { body: "x" } : {}),
      });
      expect(res.status, `${method} ${url}`).toBe(400);
    }
  });

  it("stops looping on a 1,000-object page when deletes persistently fail", async () => {
    const { purgeStoragePrefix } = await import("../src/workspaces/service.js");
    const keys = new Set(Array.from({ length: 1000 }, (_, i) => `workspaces/ws-1/f-${i}.txt`));
    let listCalls = 0;
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fakeStorage = {
      list: vi.fn(async () => {
        listCalls += 1;
        return [...keys].slice(0, 1000).map((key) => ({
          key,
          size: 1,
          lastModified: new Date(),
        }));
      }),
      delete: vi.fn(async (key: string) => {
        if (key === "workspaces/ws-1/f-0.txt") throw new Error("boom");
        keys.delete(key);
      }),
    };
    const result = await purgeStoragePrefix("workspaces/ws-1", fakeStorage as never);
    expect(result).toEqual({ deleted: 999, failed: 1 });
    expect(listCalls).toBe(2);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    warnSpy.mockRestore();
  });
});
