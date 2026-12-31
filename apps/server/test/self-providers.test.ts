import { getTableColumns } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { callSelfConfigTool } from "../src/agent/self-tools.js";
import { providerCredentials } from "../src/db/schema.js";

const query = vi.hoisted(() => vi.fn<(sql: string, params: unknown[]) => { rows: unknown[][] }>());
vi.mock("../src/db/index.js", async () => {
  const { drizzle } = await import("drizzle-orm/pg-proxy");
  return { db: drizzle(async (sql, args) => query(sql, args)) };
});
vi.mock("../src/config.js", async (original) => {
  const { config } = await original<typeof import("../src/config.js")>();
  return { config: { ...config, encryptionKey: "ab".repeat(32) } };
});

function credential(id: string, userId: string | null, orgId: string | null) {
  const fields: Record<string, unknown> = {
    id, userId, orgId, label: "Same name", provider: "google", capability: "chat",
    modelIdsJson: ["example"], encryptedApiKey: "hidden-encrypted-value", createdByUserId: "user",
  };
  return Object.keys(getTableColumns(providerCredentials)).map((key) => fields[key] ?? null);
}

describe("personal and organization provider settings", () => {
  beforeEach(() => { query.mockReset(); });

  it("preserves same-name providers and distinguishes use from management without returning secrets", async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('from "members"')) return { rows: [["a", "Design", "admin"], ["b", "Sales", "member"]] };
      if (sql.includes('from "resource_shares"')) return { rows: [["shared", "editor"], ["former", "viewer"]] };
      if (sql.includes('from "provider_credentials"')) return { rows: [
        credential("personal", "user", null),
        credential("design", null, "a"),
        credential("sales", null, "b"),
        credential("shared", "other", null),
        credential("former", null, "former-org"),
      ] };
      return { rows: [] };
    });
    const result = await callSelfConfigTool("user", "ovo_models_list", {});
    expect(result).toMatchObject({
      ok: true,
      credentials: [
        { id: "personal", scope: "personal", orgId: null, canManage: true },
        { id: "design", scope: "organization", orgId: "a", orgName: "Design", canManage: true },
        { id: "sales", scope: "organization", orgId: "b", orgName: "Sales", canManage: false },
        { id: "shared", scope: "shared", canManage: false },
      ],
    });
    expect(JSON.stringify(result)).not.toMatch(/hidden-encrypted-value|encryptedApiKey|former-org/);
  });

  it.each(["admin", "owner"])("records the creator while assigning the provider to the organization for %s", async (role) => {
    query.mockImplementation((sql) => {
      if (sql.includes('from "members"')) return { rows: [[role]] };
      if (sql.startsWith('insert into "provider_credentials"')) return { rows: [credential("new", null, "org")] };
      throw new Error("Unexpected query");
    });
    const result = await callSelfConfigTool("user", "ovo_model_add_credential", {
      label: "Example", provider: "google", orgId: "org",
    }, { apiKey: "mock-secret-key" });
    expect(result).toMatchObject({ ok: true, credential: { id: "new", orgId: "org" } });
    const write = query.mock.calls.find(([sql]) => sql.startsWith("insert"))!;
    expect(write[1]).toEqual(expect.arrayContaining([null, "org", "user"]));
    expect(write[1].filter((v) => v === "user")).toHaveLength(1);
    expect(JSON.stringify([write, result])).not.toContain("mock-secret-key");
  });

  it("rechecks current membership for both creation and removal, even for the previous creator", async () => {
    query.mockImplementation((sql) => {
      if (sql.includes('from "members"')) return { rows: [["member"]] };
      if (sql.includes('from "provider_credentials"')) return { rows: [credential("id", null, "org")] };
      throw new Error("Unexpected query");
    });
    const denied = { ok: false, error: { code: "forbidden" } };
    expect(await callSelfConfigTool("user", "ovo_model_add_credential", {
      label: "Example", provider: "google", orgId: "org",
    }, { apiKey: "mock-secret-key" })).toMatchObject(denied);
    expect(await callSelfConfigTool("user", "ovo_model_delete_credential", { credentialId: "id" })).toMatchObject(denied);
    expect(query.mock.calls.every(([sql]) => sql.startsWith("select"))).toBe(true);
  });
});
