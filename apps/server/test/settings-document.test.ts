import { describe, expect, it, vi, beforeEach } from "vitest";
import { SETTINGS_FILE, SettingsDocumentSchema } from "@helloovo/shared";
import { isSettingsFile, visibleToolInput } from "../src/settings/virtual-file.js";
import { parseSettings, settingsChanges, readSettings, saveSettings } from "../src/settings/service.js";
import { executeFrozenTool, type ToolContext } from "../src/agent/tools.js";

vi.mock("../src/settings/service.js", async (original) => ({
  ...await original<typeof import("../src/settings/service.js")>(),
  readSettings: vi.fn(), saveSettings: vi.fn(),
}));

const provider = { id: "p1", label: "Example", provider: "openai", capability: "chat", modelIds: [],
  apiKey: "{secret:p1}", scope: "personal", orgId: null, orgName: null, canManage: true, baseUrl: null };
const current = SettingsDocumentSchema.parse({
  revision: "v1", timezone: "UTC", language: "en", favorites: [], name: "Test", heartbeat: null, dream: null,
  defaultModel: null, subagentModel: null, providers: [provider], managedOrganizations: [{ id: "org", name: "Design" }],
});
const org = { orgId: "org", label: "Example", provider: "openai", apiKey: "{prompt}", baseUrl: "https://example.com/v1" };
const update = (providers: unknown[]) => parseSettings({ ...current, providers });
const file = { path: SETTINGS_FILE, ovo_target_device: "cloud" };

function context(extra: Partial<ToolContext> = {}): ToolContext {
  return {
    userId: "user", conversationId: "test", permissionMode: "unrestricted", triggerSource: "web", runId: "run",
    storage: { write: vi.fn().mockRejectedValue(new Error("Should not persist settings")) } as never,
    unattended: false, workspacePrefix: "private", emit: vi.fn(),
    requestApproval: vi.fn(async () => ({ approved: true, secretValues: { apiKey_1: "sample-input" } })),
    sandboxProvider: { enabled: false, kind: "disabled", create: vi.fn() }, getSandbox: vi.fn(),
    ...extra,
  };
}

beforeEach(() => {
  vi.mocked(readSettings).mockReset().mockResolvedValue(current);
  vi.mocked(saveSettings).mockReset().mockImplementation(async (_, next) => ({ ...next, revision: "v2" }));
});

describe("settings document", () => {
  it("checks revision and only lists actual changes", () => {
    expect(settingsChanges(current, { ...current, name: "Next" })).toMatchObject({ changed: ["name"], sensitive: false });
    expect(() => settingsChanges(current, { ...current, revision: "old" })).toThrow(/changed/);
    expect(() => parseSettings({ ...current, timezone: "Unknown/Zone" })).toThrow(/timezone/);
    expect(() => parseSettings({ ...current, admin: true })).toThrow(/document/);
    expect(() => settingsChanges(current, { ...current, managedOrganizations: [] })).toThrow(/read-only/);
  });
  it("prevents silent key reuse, ownership transfer, deleting by omission, and spoofing organization labels", () => {
    for (const providers of [[], [provider, provider], [{ ...provider, id: "other" }],
      [{ ...provider, apiKey: "{secret:p2}" }], [{ ...provider, baseUrl: "https://example.org" }],
      [{ ...provider, scope: "organization", orgId: "org" }], [provider, { ...org, orgId: "other" }],
      [provider, { ...org, orgName: "A different organization" }], [provider, { ...org, canManage: true }]]) {
      expect(() => settingsChanges(current, update(providers))).toThrow();
    }
    const shared = update([{ ...provider, scope: "shared", canManage: false }]);
    expect(() => settingsChanges(shared, update([provider]))).toThrow(/read-only/);
    expect(settingsChanges(shared, shared)).toMatchObject({ changed: [], sensitive: false });
  });
  it.each(["http://example.org", "https://user:pw@example.org", "https://example.org/?token=private",
    "https://example.org/#hidden", "file:///invalid"])("rejects unsafe credential destination %s before approval", (baseUrl) => {
    expect(() => update([provider, { ...org, baseUrl }])).toThrow(/baseUrl/);
  });
  it("treats model routing and scheduled work as sensitive", () => {
    const model = { credentialId: "p1", modelId: "example", reasoning: "provider-default" };
    for (const change of [{ defaultModel: model }, { subagentModel: model }, { dream: { enabled: true, timeOfDay: "03:00" } },
      { heartbeat: { interval: "1h", prompt: "check" } }]) {
      expect(settingsChanges(current, parseSettings({ ...current, ...change })).sensitive).toBe(true);
    }
  });
});

describe("virtual settings path", () => {
  it("requires explicit cloud and an interactive private context", async () => {
    for (const extra of [{ isGroupChannel: true }, { isSubagent: true }, { unattended: true }]) {
      expect(await executeFrozenTool(context(extra), "read_file", file, "r")).toMatchObject({ ok: false });
    }
    expect(await executeFrozenTool(context(), "read_file", { path: SETTINGS_FILE }, "r")).toMatchObject({ ok: false });
    expect(await executeFrozenTool(context({ permissionMode: "plan" }), "write_file", file, "w")).toMatchObject({ ok: false });
    expect(readSettings).not.toHaveBeenCalled();
    expect(isSettingsFile("/workspaces/default/.ovo/settings.json")).toBe(false);
    expect(isSettingsFile("/home/ovo/.ovo/settings.json")).toBe(true);
    expect(isSettingsFile(".ovo/settings.json")).toBe(true);
    expect(isSettingsFile("/home/ovo-other/.ovo/settings.json")).toBe(false);
    expect(isSettingsFile("~/.ovo/tmp/../settings.json")).toBe(true);
    expect(await executeFrozenTool(context(), "read_file",
      { ...file, path: "~/.ovo/tmp/../settings.json" }, "blocked")).toMatchObject({ ok: false, error: { code: "invalid_path" } });
    expect(readSettings).not.toHaveBeenCalled();
  });
  it("reads a virtual page and edits a preference without provisioning compute or writing files", async () => {
    const ctx = context();
    const result = await executeFrozenTool(ctx, "read_file", { ...file, limit: 3 }, "r");
    expect(result).toMatchObject({ ok: true, path: SETTINGS_FILE, endLine: 3, truncated: true });
    const edit = { ...file, old_text: '"language": "en"', new_text: '"language": "zh"' };
    expect(await executeFrozenTool(ctx, "edit_file", edit, "e")).toMatchObject({ ok: true, revision: "v2", changed: ["language"] });
    expect(saveSettings).toHaveBeenCalledWith("user", expect.objectContaining({ language: "zh" }), undefined);
    expect(ctx.requestApproval).not.toHaveBeenCalled();
    expect(ctx.getSandbox).not.toHaveBeenCalled();
    expect(ctx.storage.write).not.toHaveBeenCalled();
  });
  it("forces Web approval in unrestricted mode and binds a key to the verified organization and endpoint", async () => {
    const ctx = context();
    const next = update([provider, org]);
    const args = { ...file, content: JSON.stringify(next) };
    const result = await executeFrozenTool(ctx, "write_file", args, "w");
    expect(ctx.requestApproval).toHaveBeenCalledWith(expect.objectContaining({
      requiresSecret: true, secretFields: ["apiKey_1"], targetDevice: "cloud",
      args: expect.objectContaining({ settingsRevision: "v1", providerChanges: [expect.objectContaining({
        orgId: "org", orgName: "Design", keyInput: "apiKey_1", endpoint: org.baseUrl,
      })] }),
    }));
    expect(result).toMatchObject({ ok: true });
    expect(saveSettings).toHaveBeenCalledWith("user", next, { apiKey_1: "sample-input" });
    expect(JSON.stringify([result, vi.mocked(ctx.emit).mock.calls])).not.toContain("sample-input");
  });
  it("never replays changed settings or reuses a denial", async () => {
    const ctx = context({ requestApproval: vi.fn(async () => ({ approved: false })) });
    const args = { ...file, content: JSON.stringify(update([provider, org])) };
    expect(await executeFrozenTool(ctx, "write_file", args, "w")).toMatchObject({ ok: false, error: { code: "approval_denied" } });
    const resumed = { ...ctx, resumingApproval: true };
    expect(await executeFrozenTool(resumed, "write_file", { ...args, settingsRevision: "old" }, "w")).toMatchObject({
      ok: false, error: { code: "conflict" },
    });
    expect(ctx.requestApproval).toHaveBeenCalledOnce();
    expect(saveSettings).not.toHaveBeenCalled();
  });
  it("rejects inline credentials and redacts failed edits from output and traces", async () => {
    const ctx = context();
    const args = { ...file, content: JSON.stringify({ ...current, providers: [{ ...provider, apiKey: "inline-secret" }] }) };
    const result = await executeFrozenTool(ctx, "write_file", args, "w");
    expect(result).toMatchObject({ ok: false, error: { code: "validation_error" } });
    expect(visibleToolInput("write_file", args)).toEqual(file);
    expect(visibleToolInput("edit_file", { ...file, new_text: "inline-secret" })).toEqual(file);
    expect(JSON.stringify([result, vi.mocked(ctx.emit).mock.calls])).not.toContain("inline-secret");
    expect(ctx.requestApproval).not.toHaveBeenCalled();
    expect(saveSettings).not.toHaveBeenCalled();
  });
  it("binds a restart to a validated patch and never persists ignored arguments or discarded JSON keys", async () => {
    const ctx = context({ requestApproval: vi.fn(async () => ({ approved: false })) });
    const next = update([provider, org]);
    const content = '{"name":"discarded-secret",' + JSON.stringify(next).slice(1);
    await executeFrozenTool(ctx, "write_file", { ...file, content, secret: "inline-secret" }, "w");
    const args = vi.mocked(ctx.requestApproval).mock.calls[0]![0].args;
    expect(JSON.stringify(args)).not.toMatch(/discarded-secret|inline-secret/);
    expect(args).toMatchObject({ settingsPatch: { providers: next.providers }, settingsRevision: current.revision });
    const replay = context({ resumingApproval: true });
    const resumed = await executeFrozenTool(replay, "write_file", { ...file, ...args }, "w");
    expect(resumed).toMatchObject({ ok: true });
    expect(vi.mocked(replay.requestApproval).mock.calls[0]![0].args).toEqual(args);
    expect(saveSettings).toHaveBeenCalledExactlyOnceWith("user", next, { apiKey_1: "sample-input" });
    const missing = await executeFrozenTool(replay, "edit_file", { ...file, old_text: "en", new_text: "zh" }, "e");
    expect(missing).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(replay.requestApproval).toHaveBeenCalledOnce();
  });
  it("redacts legacy credential tool arguments in the wrapper and direct history", () => {
    const args = { apiKey: "inline-secret" };
    expect(visibleToolInput("ovo_model_add_credential", args)).toEqual({});
    expect(visibleToolInput("call_tool", { tool_name: "ovo_model_add_credential", arguments: args }))
      .toEqual({ tool_name: "ovo_model_add_credential" });
  });
});
