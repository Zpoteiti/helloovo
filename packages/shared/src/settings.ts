import { SETTINGS_REL } from "./home.js";
import { z } from "zod";
import { ModelCapabilitySchema, ProviderKindSchema } from "./enums.js";
import { DreamConfigSchema, HeartbeatConfigSchema, ModelRefSchema } from "./schemas.js";

export const SETTINGS_FILE = "~/" + SETTINGS_REL;
export const SETTINGS_KEY_PROMPT = "{prompt}";
/** One Web decision per change, including legacy tool equivalents of settings edits. */
export const INTERACTIVE_CHANGES: ReadonlySet<string> = new Set([
  "ovo_folder", "ovo_workspace_share", "ovo_workspace_delete", "ovo_models_update",
  "ovo_model_add_credential", "ovo_model_delete_credential", "ovo_heartbeat_set", "ovo_dream_set",
]);
export const settingsKeyField = (index: number) => `apiKey_${index}`;
export const settingsKeyReference = (id: string) => `{secret:${id}}`;

export const SettingsProviderSchema = z.strictObject({
  id: z.string().min(1).optional(),
  scope: z.enum(["personal", "organization", "shared"]).optional(),
  orgId: z.string().min(1).nullable().default(null),
  orgName: z.string().nullable().optional(),
  canManage: z.boolean().optional(),
  label: z.string().trim().min(1).max(120),
  provider: ProviderKindSchema,
  capability: ModelCapabilitySchema.default("chat"),
  baseUrl: z.string().max(2048).url().refine((value) => {
    if (!URL.canParse(value)) return false;
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }).nullable().default(null),
  modelIds: z.array(z.string().trim().min(1).max(200)).max(500).default([]),
  apiKey: z.string().regex(/^\{(?:prompt|secret:[^{}\s]+)\}$/),
});
export type SettingsProvider = z.infer<typeof SettingsProviderSchema>;

const model = ModelRefSchema.strict().nullable();
export const SettingsDocumentSchema = z.strictObject({
  revision: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  timezone: z.string().trim().min(1).max(100).refine((value) => {
    try {
      new Intl.DateTimeFormat("en", { timeZone: value });
      return true;
    } catch (error) {
      if (error instanceof RangeError) return false;
      throw error;
    }
  }, "Unknown time zone"),
  language: z.enum(["en", "zh"]),
  defaultModel: model,
  subagentModel: model,
  favorites: z.array(z.string().min(1).max(300)).max(50),
  heartbeat: HeartbeatConfigSchema.extend({ model: model.default(null) }).strict().nullable(),
  dream: DreamConfigSchema.extend({
    timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
    model: model.default(null),
  }).strict().nullable(),
  managedOrganizations: z.array(z.strictObject({ id: z.string(), name: z.string() })),
  providers: z.array(SettingsProviderSchema),
});
export type SettingsDocument = z.infer<typeof SettingsDocumentSchema>;

/** Only submitted via authenticated Web input. Never embed secrets in the virtual file. */
export const SaveSettingsSchema = z.strictObject({
  document: SettingsDocumentSchema,
  secrets: z.record(z.string().regex(/^apiKey_\d+$/), z.string().trim().min(1).max(16384)).optional(),
});
