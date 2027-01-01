import { posix } from "node:path";
import { CLOUD_TARGET, SETTINGS_FILE, SETTINGS_REL, parseCloudPath, formatTextPage } from "@helloovo/shared";
import { applySmartEdit } from "../agent/edit-format.js";
import { parseSettings, readSettings, saveSettings, settingsChanges, SettingsError } from "./service.js";

export function isSettingsFile(value: unknown): boolean {
  // Redact even a rejected request that would normalize to settings. Execution
  // separately requires a valid, non-traversing cloud path.
  return typeof value === "string" && parseCloudPath(posix.normalize(value.trim().replaceAll("\\", "/"))) === SETTINGS_REL;
}

/** A malformed edit might contain a pasted API key. Never echo edits into tool logs or chat history. */
export function visibleToolInput(tool: string, input: unknown): unknown {
  const args = input as Record<string, unknown> | undefined;
  if (["read_file", "write_file", "edit_file"].includes(tool) && isSettingsFile(args?.path)) {
    return { path: SETTINGS_FILE, ...(args?.ovo_target_device === CLOUD_TARGET && { ovo_target_device: CLOUD_TARGET }) };
  }
  const name = tool === "call_tool" ? args?.tool_name : tool;
  if (typeof name === "string" && ["ovo_model_add_credential", "ovo_channel_add", "ovo_mcp_add", "ovo_mcp_update"].includes(name)) {
    return tool === "call_tool" ? { tool_name: name } : {};
  }
  return input;
}

export async function prepareSettingsFile(
  userId: string, tool: string, args: Record<string, unknown>, resuming = false,
) {
  const current = await readSettings(userId);
  const text = JSON.stringify(current, null, 2) + "\n";
  if (tool === "read_file") {
    return {
      sensitive: false, secretFields: [], approvalArgs: {
        path: SETTINGS_FILE,
        ...(Number.isSafeInteger(args.offset) && { offset: args.offset }),
        ...(Number.isSafeInteger(args.limit) && { limit: args.limit }),
      },
      execute: async () => formatTextPage(SETTINGS_FILE, text, {
        offset: typeof args.offset === "number" ? args.offset : undefined,
        limit: typeof args.limit === "number" ? args.limit : undefined,
      }),
    };
  }
  if ((resuming || args.settingsRevision !== undefined) && args.settingsRevision !== current.revision) {
    throw new SettingsError("Settings have changed since the approval request.", "conflict");
  }
  let nextText = args.content;
  if (resuming) {
    const patch = args.settingsPatch;
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new SettingsError("Please confirm this settings change again.", "conflict");
    }
    nextText = JSON.stringify({ ...current, ...patch });
  } else if (tool === "edit_file") {
    const edit = applySmartEdit(text, String(args.old_text ?? ""), String(args.new_text ?? ""),
      SETTINGS_FILE, { replaceAll: args.replace_all === true });
    if (!edit.ok) throw new SettingsError("Edit does not uniquely match the current settings file.", edit.code);
    nextText = edit.updated;
  }
  if (typeof nextText !== "string" || Buffer.byteLength(nextText) > 512 * 1024) {
    throw new SettingsError("Expected a JSON document of at most 512 KiB.");
  }
  let parsed: unknown;
  try { parsed = JSON.parse(nextText); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new SettingsError("Expected valid settings JSON.");
  }
  const document = parseSettings(parsed);
  const changes = settingsChanges(current, document);
  const approvalArgs = {
    // Store only the validated change. Raw edit fragments may include
    // discarded fields, duplicate JSON keys, or unrelated tool arguments.
    path: SETTINGS_FILE, settingsRevision: current.revision,
    settingsPatch: Object.fromEntries(changes.changed.map(k => [k, document[k]])),
    changedSettings: Object.fromEntries(changes.changed.filter(k => k !== "providers")
      .map(k => [k, { before: current[k], after: document[k] }])),
    providerChanges: changes.providers.map(({ before, after, secretField }) => ({
      label: after.label, provider: after.provider, orgId: after.orgId,
      orgName: current.managedOrganizations.find(o => o.id === after.orgId)?.name ?? null,
      previous: before && { label: before.label, endpoint: before.baseUrl },
      endpoint: after.baseUrl, keyInput: secretField, capability: after.capability, modelIds: after.modelIds,
    })),
  };
  // Normalize absent fields exactly as a Postgres JSON round trip would.
  return {
    sensitive: changes.sensitive, secretFields: changes.secretFields,
    approvalArgs: JSON.parse(JSON.stringify(approvalArgs)) as Record<string, unknown>,
    execute: async (secrets?: Record<string, string>) => {
      const saved = await saveSettings(userId, document, secrets);
      return { ok: true, path: SETTINGS_FILE, revision: saved.revision, changed: changes.changed };
    },
  };
}
