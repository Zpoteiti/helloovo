import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { WorkspaceStorage } from "../src/storage/index.js";

const state = vi.hoisted(() => {
  const store = new Map<string, { data: Buffer; etag: string }>();
  let seq = 0;
  let onAfterRead: (() => void) | undefined;
  const toBuf = (d: Uint8Array | Buffer | string) =>
    typeof d === "string" ? Buffer.from(d, "utf8") : Buffer.from(d);
  const put = (key: string, content: string | Buffer): string => {
    const etag = `etag-v${++seq}`;
    store.set(key, { data: toBuf(content), etag });
    return etag;
  };
  const read = vi.fn(async (key: string) => {
    const entry = store.get(key);
    return entry ? Buffer.from(entry.data) : null;
  });
  const readWithMeta = vi.fn(async (key: string) => {
    const entry = store.get(key);
    onAfterRead?.();
    return entry ? { data: Buffer.from(entry.data), etag: entry.etag } : null;
  });
  const write = vi.fn(async (key: string, data: Uint8Array | Buffer | string) => {
    store.set(key, { data: toBuf(data), etag: `etag-v${++seq}` });
  });
  const writeWithMeta = vi.fn(
    async (key: string, data: Uint8Array | Buffer | string, _ct?: string, expected?: string | null) => {
      const current = store.get(key);
      if ((expected === null && current) || (typeof expected === "string" && current?.etag !== expected)) {
        const err = new Error("PreconditionFailed") as Error & { $metadata?: { httpStatusCode: number } };
        err.$metadata = { httpStatusCode: 412 };
        throw err;
      }
      const etag = `etag-v${++seq}`;
      store.set(key, { data: toBuf(data), etag });
      return { etag };
    },
  );
  const del = vi.fn(async (key: string) => {
    store.delete(key);
  });
  const list = vi.fn(async (prefix: string) => {
    const p = prefix.endsWith("/") ? prefix : `${prefix}/`;
    return [...store.entries()]
      .filter(([k]) => k.startsWith(p))
      .map(([key, entry]) => ({ key, size: entry.data.byteLength, etag: entry.etag }));
  });
  const workspaceStorage: WorkspaceStorage = {
    kind: "s3",
    list,
    read,
    readWithMeta,
    write,
    writeWithMeta,
    delete: del,
    exists: async (key: string) => store.has(key),
    head: async (key: string) => {
      const entry = store.get(key);
      return entry ? { size: entry.data.byteLength, etag: entry.etag } : null;
    },
  };
  return {
    store,
    put,
    readWithMeta,
    writeWithMeta,
    workspaceStorage,
    setOnAfterRead: (fn?: () => void) => {
      onAfterRead = fn;
    },
    reset: () => {
      store.clear();
      seq = 0;
      onAfterRead = undefined;
      readWithMeta.mockClear();
      writeWithMeta.mockClear();
      del.mockClear();
    },
  };
});

vi.mock("../src/storage/index.js", async (orig) => ({
  ...(await orig<typeof import("../src/storage/index.js")>()),
  workspaceStorage: state.workspaceStorage,
}));
vi.mock("../src/workspaces/default.js", () => ({
  defaultWorkspacePrefix: (id: string) => `users/${id}/workspace`,
  getOrCreateDefaultWorkspace: vi.fn(async () => ({
    id: "ws-1",
    ownerUserId: "u1",
    storagePrefix: "users/u1/workspace",
  })),
}));
vi.mock("../src/workspaces/folder-access.js", () => ({
  assertFolderWrite: vi.fn(async () => undefined),
}));
vi.mock("../src/storage/quota.js", async (orig) => ({
  ...(await orig<typeof import("../src/storage/quota.js")>()),
  assertWorkspaceQuota: vi.fn(async () => undefined),
  withWorkspaceMutation: vi.fn(async (_owner: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock("../src/agent/workspace-archive-cache.js", () => ({
  getWorkspaceArchiveGen: vi.fn(async () => 0),
  invalidateWorkspaceArchive: vi.fn(async () => undefined),
}));
vi.mock("../src/routes/helpers.js", async (orig) => ({
  ...(await orig<typeof import("../src/routes/helpers.js")>()),
  requireUser: vi.fn(async () => ({ id: "u1", email: "u1@example.com" })),
}));

import { skillRoutes } from "../src/routes/skills.js";
import { handleRouteError } from "../src/routes/helpers.js";

function makeApp() {
  const app = new Hono();
  app.onError((err, c) => handleRouteError(c, err));
  app.route("/", skillRoutes);
  return app;
}

const PREFIX = "users/u1/workspace/.ovo/skills";

beforeEach(() => {
  state.reset();
});

describe("skill routes Unicode IDs, frontmatter preservation, and ETag concurrency", () => {
  it("supports Unicode/Chinese skill IDs end-to-end and rejects traversal or invalid explicit IDs", async () => {
    const app = makeApp();
    const createRes = await app.request("http://test/api/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "每周报告",
        description: "第一行\n第二行",
        category: "Ops",
        content: "# 每周报告\n步骤一\n",
      }),
    });
    expect(createRes.status).toBe(201);
    const createdEtag = createRes.headers.get("etag");
    expect(createdEtag).toMatch(/^"etag-v\d+"$/);
    const created = (await createRes.json()) as { id: string; etag: string; path: string };
    expect(created.id).toBe("每周报告");
    expect(created.path).toBe(".ovo/skills/每周报告/SKILL.md");
    expect(createdEtag).toBe(`"${created.etag}"`);

    // Duplicate NFD slug collides with NFC directory.
    const dupRes = await app.request("http://test/api/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "cafe\u0301", name: "Cafe" }),
    });
    expect(dupRes.status).toBe(201);
    const dupRes2 = await app.request("http://test/api/skills", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ id: "café", name: "Cafe NFC" }),
    });
    expect(dupRes2.status).toBe(409);

    const encodedId = encodeURIComponent("每周报告");
    const getRes = await app.request(`http://test/api/skills/${encodedId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("cache-control")).toBe("private, no-store");
    expect(getRes.headers.get("etag")).toBe(`"${created.etag}"`);
    const detail = (await getRes.json()) as { description: string; etag: string; body: string };
    expect(detail.description).toBe("第一行\n第二行");
    expect(detail.body).toBe("# 每周报告\n步骤一\n");

    const delRes = await app.request(`http://test/api/skills/${encodedId}`, { method: "DELETE" });
    expect(delRes.status).toBe(200);

    for (const badId of ["a%2Fb", "a%5Cb", ".hidden", "foo%00bar", "..%2Fetc"]) {
      const res = await app.request(`http://test/api/skills/${badId}`);
      expect(res.status).toBe(400);
    }
    for (const badCreateId of ["../escape", "a/b", "a\\b", ".hidden", "a..b", "---"]) {
      const res = await app.request("http://test/api/skills", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ id: badCreateId, name: "Bad" }),
      });
      expect(res.status).toBe(400);
    }
  });

  it("enforces If-Match ETag concurrency, detects mid-flight races, and preserves YAML/CRLF/BOM", async () => {
    const app = makeApp();
    const key = `${PREFIX}/预算/SKILL.md`;
    const original = [
      "\uFEFF---",
      "# header comment",
      'name: "预算助手"',
      "license: MIT",
      "metadata:",
      "  owner: fin # keep",
      "description: |",
      "  汇总月度预算",
      "  输出风险提示",
      "---",
      "",
      "# 正文",
      "保留 CRLF",
      "",
    ].join("\r\n");
    const v1 = state.put(key, original);

    const encoded = encodeURIComponent("预算");
    const getRes = await app.request(`http://test/api/skills/${encoded}`);
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get("etag")).toBe(`"${v1}"`);

    // Toggle disabled with matching If-Match.
    const patchRes = await app.request(`http://test/api/skills/${encoded}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-match": `"${v1}"` },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchRes.status).toBe(200);
    const v2 = patchRes.headers.get("etag")?.replace(/^"|"$/g, "");
    expect(v2).toBeTruthy();
    expect(v2).not.toBe(v1);
    const updated = state.store.get(key)!.data.toString("utf8");
    expect(updated.startsWith("\uFEFF---\r\n")).toBe(true);
    expect(updated).toContain("# header comment\r\n");
    expect(updated).toContain("license: MIT\r\n");
    expect(updated).toContain("owner: fin # keep\r\n");
    expect(updated).toContain("description: |\r\n  汇总月度预算\r\n  输出风险提示\r\n");
    expect(updated).toContain("disabled: true\r\n");
    expect(updated.endsWith("\r\n---\r\n\r\n# 正文\r\n保留 CRLF\r\n")).toBe(true);

    // Stale If-Match returns 412 and leaves stored file untouched.
    const staleRes = await app.request(`http://test/api/skills/${encoded}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-match": `"${v1}"` },
      body: JSON.stringify({ name: "Lost Update" }),
    });
    expect(staleRes.status).toBe(412);
    expect(state.store.get(key)!.data.toString("utf8")).toBe(updated);

    // Simulated concurrent write between readWithMeta and writeWithMeta returns 412.
    state.setOnAfterRead(() => {
      state.setOnAfterRead(undefined);
      state.put(key, updated.replace("预算助手", "外部修改"));
    });
    const raceRes = await app.request(`http://test/api/skills/${encoded}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-match": `"${v2}"` },
      body: JSON.stringify({ name: "Should Conflict" }),
    });
    expect(raceRes.status).toBe(412);
    expect(state.store.get(key)!.data.toString("utf8")).toContain("外部修改");

    // Weak ETag and If-None-Match: * are rejected on PATCH.
    const weakRes = await app.request(`http://test/api/skills/${encoded}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-match": `W/"${v2}"` },
      body: JSON.stringify({ enabled: true }),
    });
    expect(weakRes.status).toBe(400);
    const noneMatchRes = await app.request(`http://test/api/skills/${encoded}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-none-match": "*" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(noneMatchRes.status).toBe(400);
  });

  it("refuses to destroy invalid UTF-8 or malformed YAML metadata on GET/PATCH", async () => {
    const app = makeApp();
    const badUtf8Key = `${PREFIX}/bad-utf8/SKILL.md`;
    const badBytes = Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a, 0x2d, 0x2d, 0x2d, 0x0a]);
    const vUtf8 = state.put(badUtf8Key, badBytes);

    const getUtf8 = await app.request("http://test/api/skills/bad-utf8");
    expect(getUtf8.status).toBe(422);
    const patchUtf8 = await app.request("http://test/api/skills/bad-utf8", {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-match": `"${vUtf8}"` },
      body: JSON.stringify({ name: "Overwrite" }),
    });
    expect(patchUtf8.status).toBe(422);
    expect(state.store.get(badUtf8Key)!.data.equals(badBytes)).toBe(true);

    const badYamlKey = `${PREFIX}/bad-yaml/SKILL.md`;
    const badYaml = "---\nname: [unclosed\nlicense: Apache-2.0\n---\n\nBody\n";
    const vYaml = state.put(badYamlKey, badYaml);

    const getYaml = await app.request("http://test/api/skills/bad-yaml");
    expect(getYaml.status).toBe(200);
    const yamlDetail = (await getYaml.json()) as { frontmatterError?: string; etag?: string; content: string };
    expect(yamlDetail.frontmatterError).toBeTruthy();
    expect(yamlDetail.etag).toBe(vYaml);
    expect(yamlDetail.content).toBe(badYaml);

    const patchYaml = await app.request("http://test/api/skills/bad-yaml", {
      method: "PATCH",
      headers: { "content-type": "application/json", "if-match": `"${vYaml}"` },
      body: JSON.stringify({ enabled: false }),
    });
    expect(patchYaml.status).toBe(422);
    expect(state.store.get(badYamlKey)!.data.toString("utf8")).toBe(badYaml);
  });
});
