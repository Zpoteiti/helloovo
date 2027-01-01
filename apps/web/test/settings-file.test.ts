import { describe, expect, it } from "vitest";
import { editSettingsDraft, formatSettings, parseSettingsDraft } from "../src/lib/settingsFile";

const provider = { label: "Example", provider: "openai", orgId: "design", apiKey: "{prompt}" };
const settings = {
  revision: "v1", name: "Test", language: "zh", timezone: "UTC", favorites: [],
  heartbeat: null, dream: null, defaultModel: null, subagentModel: null,
  managedOrganizations: [{ id: "design", name: "Design" }], providers: [provider],
};

describe("Web settings drafts", () => {
  it("recognizes secrets only in the credential slot and excludes them from the next render", () => {
    const draft = formatSettings({ ...settings, providers: [
      { ...provider, apiKey: "  private-example " }, { ...provider, id: "p", apiKey: "{secret:p}" },
    ] });
    const { text, inputs } = editSettingsDraft(draft, {});
    expect(text).not.toContain("private-example");
    expect(text).toContain("{secret:p}");
    expect(text).toContain("{prompt}");
    expect(Object.values(inputs)).toEqual(["private-example"]);
    expect(parseSettingsDraft(text).prompts?.map(p => p.field)).toEqual(["apiKey_0"]);
    expect(editSettingsDraft(text.replace('"Test"', '"Test 2"'), inputs).inputs).toEqual(inputs);
  });
  it("drops the key on owner, type, label, endpoint or array position changes", () => {
    const draft = formatSettings(settings);
    const id = parseSettingsDraft(draft).prompts![0]!.id;
    for (const changed of [{ orgId: null }, { id: "other" }, { provider: "google" }, { capability: "image" },
      { label: "Different" }, { baseUrl: "https://example.org/api" }]) {
      const value = formatSettings({ ...settings, providers: [{ ...provider, ...changed }] });
      expect(editSettingsDraft(value, { [id]: "secret" }).inputs).toEqual({});
    }
    const reorder = { ...settings, providers: [{ ...provider, label: "other" }, provider] };
    expect(editSettingsDraft(formatSettings(reorder), { [id]: "secret" }).inputs).toEqual({});
  });
  it("does not echo invalid JSON or secret values in diagnostics", () => {
    const broken = parseSettingsDraft('{ "apiKey": private-example }');
    expect(broken.error).toBe("json");
    expect(JSON.stringify(broken)).not.toContain("private-example");
    expect(parseSettingsDraft(formatSettings({ ...settings, timezone: "bogus" }))).toEqual({ error: "schema", path: "timezone" });
    const huge = { ...provider, apiKey: "k".repeat(16385) };
    expect(parseSettingsDraft(formatSettings({ ...settings, providers: [huge] }))).toEqual({ error: "schema", path: "providers.0.apiKey" });
  });
});
