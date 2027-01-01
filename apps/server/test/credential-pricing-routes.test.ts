import { beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import {
  members,
  modelEndpoints,
  modelPricingOverrides,
  orgGroupMembers,
  orgGroups,
  organizations,
  providerCredentials,
  resourceShares,
} from "../src/db/schema.js";

const state = vi.hoisted(() => {
  let seq = 0;
  return {
    userId: "alice",
    creds: [] as Array<Record<string, unknown>>,
    endpoints: [] as Array<Record<string, unknown>>,
    overrides: [] as Array<Record<string, unknown>>,
    orgs: [] as Array<Record<string, unknown>>,
    memberships: [] as Array<Record<string, unknown>>,
    shares: [] as Array<Record<string, unknown>>,
    nextId: (prefix: string) => `${prefix}-${++seq}`,
    resetSeq: () => { seq = 0; },
  };
});

vi.mock("../src/auth/context.js", () => ({
  resolveRequestUser: async () => ({
    id: state.userId,
    email: `${state.userId}@example.com`,
    name: state.userId,
    image: null,
  }),
}));

vi.mock("../src/lib/crypto.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/crypto.js")>();
  return { ...actual, encryptAtRest: (v: string) => `enc:${v}` };
});

vi.mock("../src/lib/safe-fetch.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/lib/safe-fetch.js")>();
  return {
    ...actual,
    assertSafeOutboundUrl: () => undefined,
    safeFetch: vi.fn(),
  };
});

vi.mock("../src/db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/db/index.js")>();
  const { PgDialect } = await import("drizzle-orm/pg-core");
  const dialect = new PgDialect();
  const camel = (s: string) => s.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase());
  const rowsFor = (table: unknown) => {
    if (table === providerCredentials) return state.creds;
    if (table === modelEndpoints) return state.endpoints;
    if (table === modelPricingOverrides) return state.overrides;
    if (table === organizations) return state.orgs;
    if (table === members) return state.memberships;
    if (table === resourceShares) return state.shares;
    if (table === orgGroups || table === orgGroupMembers) return [];
    throw new Error("Unexpected table");
  };
  const evalAtom = (row: Record<string, unknown>, raw: string, params: unknown[]): boolean => {
    const atom = raw.trim().replace(/^\(+|\)+$/g, "").trim();
    const isNullM = /^(?:"[^"]+"\.)?"([^"]+)"\s+is\s+null$/i.exec(atom);
    if (isNullM) return row[camel(isNullM[1]!)] == null;
    const inM = /^(?:"[^"]+"\.)?"([^"]+)"\s+in\s*\(([^)]+)\)?$/i.exec(atom);
    if (inM) {
      const vals = [...inM[2]!.matchAll(/\$(\d+)/g)].map((m) => params[Number(m[1]) - 1]);
      return vals.includes(row[camel(inM[1]!)]);
    }
    const eqM = /^(?:"[^"]+"\.)?"([^"]+)"\s*=\s*\$(\d+)$/i.exec(atom);
    if (eqM) return row[camel(eqM[1]!)] === params[Number(eqM[2]) - 1];
    throw new Error(`Unhandled SQL: ${atom}`);
  };
  const evalCond = (row: Record<string, unknown>, cond: unknown) => {
    if (!cond) return true;
    const { sql, params } = dialect.sqlToQuery(cond as never);
    // Tokenize parenthesized SQL booleans cleanly without regex-splitting nested groups.
    const tokens = sql.match(/\(|\)|\band\b|\bor\b|"[^"]+"(?:\."[^"]+")?\s+(?:is\s+null|in\s*\([^)]+\)|=\s*\$\d+)/gi) ?? [];
    let i = 0;
    const parseOr = (): boolean => {
      let acc = parseAnd();
      while (tokens[i]?.toLowerCase() === "or") { i += 1; const rhs = parseAnd(); acc = acc || rhs; }
      return acc;
    };
    const parseAnd = (): boolean => {
      let acc = parsePrimary();
      while (tokens[i]?.toLowerCase() === "and") { i += 1; const rhs = parsePrimary(); acc = acc && rhs; }
      return acc;
    };
    const parsePrimary = (): boolean => {
      const tok = tokens[i++];
      if (!tok) return true;
      if (tok === "(") { const v = parseOr(); i += 1; return v; }
      return evalAtom(row, tok, params);
    };
    return parseOr();
  };
  const db = {
    select: (proj?: Record<string, unknown>) => {
      let table: unknown;
      let joined = false;
      let cond: unknown;
      let lim: number | undefined;
      const chain: Record<string, unknown> = {
        from: (t: unknown) => { table = t; return chain; },
        innerJoin: () => { joined = true; return chain; },
        where: (c: unknown) => { cond = c; return chain; },
        orderBy: () => chain,
        limit: (n: number) => { lim = n; return chain; },
        then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
          const base = joined && table === members
            ? state.memberships.flatMap((m) => {
                const org = state.orgs.find((o) => o.id === m.organizationId);
                return org ? [{ ...m, id: org.id, name: org.name, role: m.role }] : [];
              })
            : rowsFor(table);
          const filtered = base.filter((r) => evalCond(r, cond));
          const limited = lim !== undefined ? filtered.slice(0, lim) : filtered;
          const out = proj
            ? limited.map((row) => Object.fromEntries(
                Object.entries(proj).map(([k, col]) => {
                  const name = (col as { name?: string })?.name;
                  return [k, name && name in row ? row[name] : name ? row[camel(name)] : row[k]];
                }),
              ))
            : limited;
          return Promise.resolve(out).then(res, rej);
        },
      };
      return chain;
    },
    insert: (table: unknown) => ({
      values: (val: Record<string, unknown>) => {
        const now = new Date();
        const insertRow = () => {
          const row = { id: state.nextId("row"), createdAt: now, updatedAt: now, ...val };
          rowsFor(table).push(row);
          return row;
        };
        return {
          returning: async () => [insertRow()],
          onConflictDoNothing: async () => {
            const rows = rowsFor(table);
            if (!rows.some((r) => r.credentialId === val.credentialId && r.modelId === val.modelId)) insertRow();
          },
          onConflictDoUpdate: async (cfg: { set: Record<string, unknown> }) => {
            const rows = rowsFor(table);
            const hit = rows.find((r) => r.credentialId === val.credentialId && r.modelId === val.modelId);
            if (hit) Object.assign(hit, cfg.set);
            else insertRow();
          },
        };
      },
    }),
    update: (table: unknown) => ({
      set: (patch: Record<string, unknown>) => ({
        where: (cond: unknown) => {
          const apply = () => {
            const matched: Array<Record<string, unknown>> = [];
            for (const row of rowsFor(table)) {
              if (evalCond(row, cond)) { Object.assign(row, patch); matched.push({ ...row }); }
            }
            return matched;
          };
          return {
            returning: async () => apply(),
            then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(apply()).then(res, rej),
          };
        },
      }),
    }),
    delete: (table: unknown) => ({
      where: (cond: unknown) => {
        const rows = rowsFor(table);
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (evalCond(rows[i]!, cond)) rows.splice(i, 1);
        }
        return Promise.resolve();
      },
    }),
  };
  return { ...actual, db: { ...actual.db, ...db } };
});

import { handleRouteError } from "../src/routes/helpers.js";
import { modelRoutes } from "../src/routes/models.js";

const app = new Hono();
app.onError((err, c) => handleRouteError(c, err));
app.route("/", modelRoutes);

const req = (path: string, method = "GET", body?: unknown) =>
  app.request(path, {
    method,
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
  });

describe("credential-scoped custom pricing routes", () => {
  beforeEach(() => {
    state.userId = "alice";
    state.creds = [];
    state.endpoints = [];
    state.overrides = [];
    state.shares = [];
    state.orgs = [{ id: "org-1", name: "Acme" }];
    state.memberships = [
      { userId: "alice", organizationId: "org-1", role: "admin" },
      { userId: "bob", organizationId: "org-1", role: "member" },
    ];
    state.resetSeq();
  });

  it("isolates pricing for two custom credentials with the same label and model, preserves on omitted, and clears explicitly", async () => {
    const create = (baseUrl: string, input: number, output: number) =>
      req("/api/models/credentials", "POST", {
        label: "Relay", provider: "openai_compatible", baseUrl, apiKey: "sk-test", capability: "chat",
        modelIds: ["gpt-4.1"],
        endpoints: [{
          modelId: "gpt-4.1", supportsVision: false, contextWindow: 64000, reasoningLevels: null,
          inputCostPerMillion: input, outputCostPerMillion: output, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null,
        }],
      });
    const resA = await create("https://a.example/v1", 2, 8);
    const resB = await create("https://b.example/v1", 0, 5);
    expect(resA.status).toBe(201);
    expect(resB.status).toBe(201);
    const credA = await resA.json() as { id: string; endpoints: Array<Record<string, unknown>> };
    const credB = await resB.json() as { id: string; endpoints: Array<Record<string, unknown>> };
    expect(credA.endpoints[0]).toMatchObject({ inputCostPerMillion: 2, outputCostPerMillion: 8 });
    expect(credA.endpoints[0]!.customPricingUpdatedAt).toBeTruthy();
    expect(credB.endpoints[0]).toMatchObject({ inputCostPerMillion: 0, outputCostPerMillion: 5 });
    expect(state.overrides).toEqual([]);

    // Metadata-only PATCH (cost fields omitted) preserves stored custom pricing
    const metaPatch = await req(`/api/models/credentials/${credA.id}`, "PATCH", {
      endpoints: [{ modelId: "gpt-4.1", supportsVision: true, contextWindow: 128000, reasoningLevels: null }],
    });
    expect(metaPatch.status).toBe(200);
    expect((await metaPatch.json() as { endpoints: Array<Record<string, unknown>> }).endpoints[0]).toMatchObject({
      supportsVision: true, inputCostPerMillion: 2, outputCostPerMillion: 8,
    });

    // Explicit clear writes nulls and retains customPricingUpdatedAt without affecting credB
    const clearPatch = await req(`/api/models/credentials/${credA.id}`, "PATCH", {
      endpoints: [{
        modelId: "gpt-4.1", supportsVision: true, contextWindow: 128000, reasoningLevels: null,
        inputCostPerMillion: null, outputCostPerMillion: null, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null,
      }],
    });
    expect(clearPatch.status).toBe(200);
    const clearedEp = (await clearPatch.json() as { endpoints: Array<Record<string, unknown>> }).endpoints[0]!;
    expect(clearedEp).toMatchObject({
      inputCostPerMillion: null, outputCostPerMillion: null, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null,
    });
    expect(clearedEp.customPricingUpdatedAt).toBeTruthy();

    const list = await (await req("/api/models/credentials")).json() as { personal: Array<{ id: string; endpoints: Array<Record<string, unknown>> }> };
    expect(list.personal.find((c) => c.id === credB.id)!.endpoints[0]).toMatchObject({ inputCostPerMillion: 0, outputCostPerMillion: 5 });

    // Rejects negative cost values
    expect((await create("https://c.example/v1", -1, 5)).status).toBe(400);
  });

  it("enforces owner/org-admin auth and org membership without writing to personal overrides", async () => {
    // Org admin creates custom org credential with pricing
    const resOrg = await req("/api/models/credentials", "POST", {
      orgId: "org-1", label: "Org Relay", provider: "openai_compatible", baseUrl: "https://org.example/v1",
      apiKey: "sk-org", capability: "chat", modelIds: ["gpt-4.1"],
      endpoints: [{
        modelId: "gpt-4.1", supportsVision: false, contextWindow: null, reasoningLevels: null,
        inputCostPerMillion: 3, outputCostPerMillion: 9, cacheReadCostPerMillion: null, cacheWriteCostPerMillion: null,
      }],
    });
    expect(resOrg.status).toBe(201);
    const orgCred = await resOrg.json() as { id: string; orgId: string; endpoints: Array<Record<string, unknown>> };
    expect(orgCred.orgId).toBe("org-1");
    expect(orgCred.endpoints[0]).toMatchObject({ inputCostPerMillion: 3, outputCostPerMillion: 9 });
    expect(state.overrides).toEqual([]);

    // Non-admin org member can read org credential pricing, cannot create or edit
    state.userId = "bob";
    const bobList = await (await req("/api/models/credentials")).json() as { orgs: Array<{ credentials: Array<{ id: string; endpoints: Array<Record<string, unknown>> }> }> };
    expect(bobList.orgs[0]!.credentials[0]!.endpoints[0]).toMatchObject({ inputCostPerMillion: 3, outputCostPerMillion: 9 });
    expect((await req(`/api/models/credentials/${orgCred.id}`, "PATCH", { endpoints: [{ modelId: "gpt-4.1", inputCostPerMillion: 1 }] })).status).toBe(403);
    expect((await req("/api/models/credentials", "POST", {
      orgId: "org-1", label: "Nope", provider: "openai_compatible", baseUrl: "https://x.example/v1", apiKey: "sk-x", capability: "chat",
    })).status).toBe(403);

    // Non-member cannot see org credential or edit it
    state.userId = "mallory";
    const malloryList = await (await req("/api/models/credentials")).json() as { orgs: unknown[] };
    expect(malloryList.orgs).toEqual([]);
    expect((await req(`/api/models/credentials/${orgCred.id}`, "PATCH", { label: "Hijack" })).status).toBe(403);

    // Official credential does not expose copied catalog snapshot prices as custom pricing
    state.userId = "alice";
    const resOfficial = await req("/api/models/credentials", "POST", {
      label: "OpenAI", provider: "openai", baseUrl: null, apiKey: "sk-oa", capability: "chat", modelIds: ["gpt-4.1"],
    });
    expect(resOfficial.status).toBe(201);
    const officialCred = await resOfficial.json() as { id: string; endpoints: Array<Record<string, unknown>> };
    expect(officialCred.endpoints[0]).not.toHaveProperty("inputCostPerMillion");

    // Switching official -> custom wipes copied catalog estimates and sets customPricingUpdatedAt
    const switched = await req(`/api/models/credentials/${officialCred.id}`, "PATCH", {
      provider: "openai_compatible", baseUrl: "https://relay.example/v1",
    });
    expect(switched.status).toBe(200);
    const switchedEp = (await switched.json() as { endpoints: Array<Record<string, unknown>> }).endpoints[0]!;
    expect(switchedEp).toMatchObject({ inputCostPerMillion: null, outputCostPerMillion: null });
    expect(switchedEp.customPricingUpdatedAt).toBeTruthy();

    // Non-owner cannot PATCH another user's personal credential even if shared
    state.shares.push({
      resourceType: "provider_credential", resourceId: officialCred.id, targetType: "user", targetId: "bob", role: "editor",
    });
    state.userId = "bob";
    expect((await req(`/api/models/credentials/${officialCred.id}`, "PATCH", { label: "Nope" })).status).toBe(403);
  });
});
