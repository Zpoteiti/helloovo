import {
  SETTINGS_KEY_PROMPT, SettingsDocumentSchema, settingsKeyField, type SettingsProvider,
} from "@helloovo/shared";

export const formatSettings = (doc: unknown) => JSON.stringify(doc, null, 2) + "\n";

/** Keep password input attached to a specific provider and destination even when the array is reordered. */
export function promptId(p: SettingsProvider, index: number) {
  return JSON.stringify([index, p.id, p.orgId, p.provider, p.capability, p.baseUrl, p.label]);
}

export function parseSettingsDraft(text: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const at = /position (\d+)/.exec(message);
    const line = at ? text.slice(0, Number(at[1])).split("\n").length : Number(/line (\d+)/.exec(message)?.[1] ?? 1);
    return { error: "json" as const, line };
  }
  const secrets: Record<string, string> = {};
  if (raw && typeof raw === "object" && "providers" in raw && Array.isArray(raw.providers)) {
    for (const [index, item] of raw.providers.entries()) {
      if (!item || typeof item.apiKey !== "string") continue;
      const key = item.apiKey.trim();
      if (!key || key.startsWith("{")) continue;
      if (key.length > 16384) return { error: "schema" as const, path: `providers.${index}.apiKey` };
      secrets[settingsKeyField(index)] = key;
      item.apiKey = SETTINGS_KEY_PROMPT;
    }
  }
  const parsed = SettingsDocumentSchema.safeParse(raw);
  if (!parsed.success) return { error: "schema" as const, path: parsed.error.issues[0]?.path.join(".") || "settings.json" };
  const prompts = parsed.data.providers.flatMap((p, index) => p.apiKey === SETTINGS_KEY_PROMPT
    ? [{ field: settingsKeyField(index), id: promptId(p, index), provider: p }] : []);
  return { document: parsed.data, secrets, prompts };
}

/** Drop orphaned inputs rather than reusing them for another endpoint. */
export function editSettingsDraft(text: string, inputs: Record<string, string>) {
  const parsed = parseSettingsDraft(text);
  if (!parsed.document) return { text, inputs: {} };
  const next: Record<string, string> = {};
  for (const { id, field } of parsed.prompts) {
    const key = parsed.secrets[field] ?? inputs[id];
    if (key) next[id] = key;
  }
  return { text: Object.keys(parsed.secrets).length ? formatSettings(parsed.document) : text, inputs: next };
}
