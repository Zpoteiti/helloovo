import { z } from "zod";
import {
  DeviceCapabilitySlotSchema,
  HeartbeatIntervalSchema,
  ModelCapabilitySchema,
  PermissionModeSchema,
  ProviderKindSchema,
  ReasoningTierSchema,
} from "./enums.js";

export const MemoryRollbackSchema = z.strictObject({ doc: z.literal("memory"), version: z.number().int().positive() });
export type MemoryRollback = z.infer<typeof MemoryRollbackSchema>;

export const ModelRefSchema = z.object({
  credentialId: z.string().min(1),
  modelId: z.string().min(1),
  reasoning: ReasoningTierSchema.default("provider-default"),
});
export type ModelRef = z.infer<typeof ModelRefSchema>;

export const SendMessageInputSchema = z.object({
  content: z.string().max(100_000),
  attachments: z
    .array(
      z.object({
        storageKey: z.string().min(1),
        filename: z.string().min(1),
        mimeType: z.string().min(1),
        sizeBytes: z.number().int().nonnegative(),
      }),
    )
    .default([]),
  model: ModelRefSchema.optional(),
  permissionMode: PermissionModeSchema.optional(),
  steer: z.boolean().default(false),
  // Old clients sent false. Stopping a run has its own explicit API.
  interrupt: z.literal(false).optional(),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const ConcreteReasoningTierSchema = ReasoningTierSchema.exclude([
  "provider-default",
]);
export type ConcreteReasoningTier = z.infer<typeof ConcreteReasoningTierSchema>;

const ConcreteReasoningLevelsSchema = z
  .array(ConcreteReasoningTierSchema)
  .transform((tiers) => Array.from(new Set(tiers)));

const NullableCostPerMillionSchema = z.number().finite().nonnegative().nullable().optional();

export const ModelEndpointConfigSchema = z.object({
  modelId: z.string().trim().min(1).max(200),
  supportsVision: z.boolean().optional(),
  contextWindow: z.number().int().positive().max(10_000_000).nullable().optional(),
  reasoningLevels: ConcreteReasoningLevelsSchema.nullable().optional(),
  inputCostPerMillion: NullableCostPerMillionSchema,
  outputCostPerMillion: NullableCostPerMillionSchema,
  cacheReadCostPerMillion: NullableCostPerMillionSchema,
  cacheWriteCostPerMillion: NullableCostPerMillionSchema,
});
export type ModelEndpointConfig = z.infer<typeof ModelEndpointConfigSchema>;

export const DiscoveredModelSchema = z.object({
  id: z.string().min(1).max(200),
  supportsVision: z.boolean().optional(),
  contextWindow: z.number().int().positive().max(10_000_000).nullable().optional(),
  reasoningLevels: ConcreteReasoningLevelsSchema.nullable().optional(),
  supportsReasoning: z.boolean().optional(),
});
export type DiscoveredModel = z.infer<typeof DiscoveredModelSchema>;

export const CreateProviderCredentialSchema = z.object({
  label: z.string().min(1).max(80),
  orgId: z.string().nullable().default(null),
  provider: ProviderKindSchema,
  baseUrl: z.string().url().nullable().default(null),
  apiKey: z.string().min(1),
  capability: ModelCapabilitySchema,
  modelIds: z.array(z.string().min(1)).default([]),
  /** Explicit vision support override (primarily for Custom OpenAI-compatible providers). */
  supportsVision: z.boolean().optional(),
  /** Optional per-model endpoint configuration (preferred for Custom providers). */
  endpoints: z.array(ModelEndpointConfigSchema).max(500).optional(),
});
export type CreateProviderCredentialInput = z.infer<typeof CreateProviderCredentialSchema>;

export const UpdateProviderCredentialSchema = z.object({
  label: z.string().min(1).max(120).optional(),
  provider: ProviderKindSchema.optional(),
  baseUrl: z.string().url().nullable().optional(),
  apiKey: z.string().min(1).optional(),
  capability: ModelCapabilitySchema.optional(),
  modelIds: z.array(z.string().min(1)).optional(),
  supportsVision: z.boolean().optional(),
  endpoints: z.array(ModelEndpointConfigSchema).max(500).optional(),
});
export type UpdateProviderCredentialInput = z.infer<typeof UpdateProviderCredentialSchema>;

export const TestConnectionSchema = z.object({
  provider: ProviderKindSchema,
  baseUrl: z.string().url().nullable().default(null),
  apiKey: z.string().min(1),
  modelId: z.string().min(1).optional(),
  capability: ModelCapabilitySchema.default("chat"),
});
export type TestConnectionInput = z.infer<typeof TestConnectionSchema>;

export const PairDeviceHandshakeSchema = z.object({
  type: z.literal("hello"),
  pairingCode: z.string().min(1).optional(),
  deviceToken: z.string().min(1).optional(),
  deviceName: z.string().min(1).max(80),
  platform: z.enum(["linux", "darwin", "win32"]),
  capabilities: z.array(DeviceCapabilitySlotSchema).default(["fs_exec"]),
  appVersion: z.string().default("0.1.0"),
  /** Client-generated random nonce for anti-replay Ed25519 server challenge signing. */
  nonce: z.string().min(16).max(128).optional(),
});
export type PairDeviceHandshake = z.infer<typeof PairDeviceHandshakeSchema>;

export const ServerHandshakeAckSchema = z.object({
  type: z.literal("welcome"),
  deviceId: z.string(),
  deviceToken: z.string().optional(),
  serverPublicKey: z.string().min(1).optional(),
  serverFingerprint: z.string(),
  serverSignature: z.string(),
  nonce: z.string(),
});
export type ServerHandshakeAck = z.infer<typeof ServerHandshakeAckSchema>;

export const HeartbeatConfigSchema = z.object({
  interval: HeartbeatIntervalSchema,
  prompt: z.string().max(20_000),
  model: ModelRefSchema.nullable().default(null),
  permissionMode: PermissionModeSchema.default("build"),
});
export type HeartbeatConfig = z.infer<typeof HeartbeatConfigSchema>;

export const DreamConfigSchema = z.object({
  enabled: z.boolean(),
  timeOfDay: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
  model: ModelRefSchema.nullable().default(null),
});
export type DreamConfig = z.infer<typeof DreamConfigSchema>;

/** Groups are read-only mirrors and never opt into private resources. */
export const ConversationPatchSchema = z.object({ permissionMode: PermissionModeSchema.optional() });
