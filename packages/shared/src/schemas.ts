import { z } from "zod";
import {
  DeviceCapabilitySlotSchema,
  HeartbeatIntervalSchema,
  ModelCapabilitySchema,
  PermissionModeSchema,
  ProviderKindSchema,
  ReasoningTierSchema,
} from "./enums.js";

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
  interrupt: z.boolean().default(false),
});
export type SendMessageInput = z.infer<typeof SendMessageInputSchema>;

export const CreateProviderCredentialSchema = z.object({
  label: z.string().min(1).max(80),
  orgId: z.string().nullable().default(null),
  provider: ProviderKindSchema,
  baseUrl: z.string().url().nullable().default(null),
  apiKey: z.string().min(1),
  capability: ModelCapabilitySchema,
  modelIds: z.array(z.string().min(1)).default([]),
  monthlyBudgetUsd: z.number().nonnegative().nullable().default(null),
  /** Explicit vision support override (primarily for Custom OpenAI-compatible providers). */
  supportsVision: z.boolean().optional(),
});
export type CreateProviderCredentialInput = z.infer<typeof CreateProviderCredentialSchema>;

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
  permissionMode: PermissionModeSchema.default("ask"),
});
export type HeartbeatConfig = z.infer<typeof HeartbeatConfigSchema>;

export const DreamConfigSchema = z.object({
  enabled: z.boolean(),
  timeOfDay: z.string().regex(/^\d{2}:\d{2}$/),
  model: ModelRefSchema.nullable().default(null),
});
export type DreamConfig = z.infer<typeof DreamConfigSchema>;
