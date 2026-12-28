import { z } from "zod";

export const ConversationKindSchema = z.enum([
  "main",
  "side_quest",
  "automation",
  "channel_mirror",
  "subagent",
]);
export type ConversationKind = z.infer<typeof ConversationKindSchema>;

export const MessageRoleSchema = z.enum([
  "user",
  "assistant",
  "tool",
  "system_divider",
]);
export type MessageRole = z.infer<typeof MessageRoleSchema>;

export const ChannelTypeSchema = z.enum([
  "web",
  "wechat_ilink",
  "wecom",
  "slack",
  "telegram",
  "discord",
]);
export type ChannelType = z.infer<typeof ChannelTypeSchema>;

export const ApprovalDecisionChannelSchema = z.enum([
  "web",
  "wechat_ilink",
  "wecom",
  "slack",
  "telegram",
  "discord",
  "device_local",
]);
export type ApprovalDecisionChannel = z.infer<typeof ApprovalDecisionChannelSchema>;

export const ModelCapabilitySchema = z.enum(["chat", "voice_realtime"]);
export type ModelCapability = z.infer<typeof ModelCapabilitySchema>;

export const VoiceProtocolSchema = z.enum([
  "openai_webrtc",
  "gemini_live_ws",
]);
export type VoiceProtocol = z.infer<typeof VoiceProtocolSchema>;

export const VoiceCallStatusSchema = z.enum(["active", "ended", "failed"]);
export type VoiceCallStatus = z.infer<typeof VoiceCallStatusSchema>;

export const ProviderKindSchema = z.enum([
  "openai",
  "anthropic",
  "google",
  "openai_compatible",
]);
export type ProviderKind = z.infer<typeof ProviderKindSchema>;

export const ReasoningTierSchema = z.enum([
  "provider-default",
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ReasoningTier = z.infer<typeof ReasoningTierSchema>;

export const PermissionModeSchema = z.enum(["plan", "build", "unrestricted"]);
export type PermissionMode = z.infer<typeof PermissionModeSchema>;

export const PermissionVerdictSchema = z.enum(["allow", "ask", "deny"]);
export type PermissionVerdict = z.infer<typeof PermissionVerdictSchema>;

export const ResourceTypeSchema = z.enum([
  "device",
  "provider_credential",
  "workspace",
  "mcp_server",
]);
export type ResourceType = z.infer<typeof ResourceTypeSchema>;

export const ResourceRoleSchema = z.enum(["viewer", "editor", "operator", "admin"]);
export type ResourceRole = z.infer<typeof ResourceRoleSchema>;

export const ShareTargetTypeSchema = z.enum(["org", "org_group", "user"]);
export type ShareTargetType = z.infer<typeof ShareTargetTypeSchema>;

export const RunStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_approval",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TriggerSourceSchema = z.enum([
  "web",
  "im",
  "cron",
  "heartbeat",
  "webhook",
  "approval_resume",
]);
export type TriggerSource = z.infer<typeof TriggerSourceSchema>;

export const ApprovalStatusSchema = z.enum([
  "pending",
  "approved",
  "rejected",
  "cancelled",
  "expired",
]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

export const GroupPolicySchema = z.enum(["mention_only"]);
export type GroupPolicy = z.infer<typeof GroupPolicySchema>;

export const HeartbeatIntervalSchema = z.enum(["off", "30m", "1h", "2h", "6h"]);
export type HeartbeatInterval = z.infer<typeof HeartbeatIntervalSchema>;

export const UsageSourceSchema = z.enum([
  "chat",
  "subagent",
  "dream",
  "cron",
  "heartbeat",
  "webhook",
  "group_gate",
]);
export type UsageSource = z.infer<typeof UsageSourceSchema>;

export const DeviceCapabilitySlotSchema = z.enum(["fs_exec", "browser", "desktop"]);
export type DeviceCapabilitySlot = z.infer<typeof DeviceCapabilitySlotSchema>;

export const RESERVED_CLOUD_TARGETS = ["server", "cloud", "sandbox"] as const;
export type ReservedCloudTarget = (typeof RESERVED_CLOUD_TARGETS)[number];

export function isReservedCloudTarget(name: string | null | undefined): boolean {
  if (!name) return true;
  const normalized = name.trim().toLowerCase();
  if (!normalized) return true;
  return (RESERVED_CLOUD_TARGETS as readonly string[]).includes(normalized);
}

/** LLM-facing routing parameter for paired devices (stripped before forwarding). */
export const OVO_TARGET_DEVICE_PARAM = "ovo_target_device";

/**
 * Extract and remove the `ovo_target_device` routing parameter from tool input.
 * Reserved cloud targets (server/cloud/sandbox) resolve to null so callers run
 * in the cloud. The returned args never contain `ovo_target_device`.
 */
export function extractOvoTargetDevice(input: Record<string, unknown>): {
  targetDevice: string | null;
  args: Record<string, unknown>;
} {
  const rawValue = input[OVO_TARGET_DEVICE_PARAM];
  const raw = typeof rawValue === "string" ? rawValue.trim() : "";
  const args = { ...input };
  delete args[OVO_TARGET_DEVICE_PARAM];
  if (!raw || isReservedCloudTarget(raw)) {
    return { targetDevice: null, args };
  }
  return { targetDevice: raw, args };
}

/** Remove `ovo_target_device` from arbitrary downstream MCP/device arguments. */
export function stripOvoTargetDevice<T extends Record<string, unknown>>(
  input: T,
): Record<string, unknown> {
  if (!(OVO_TARGET_DEVICE_PARAM in input)) return input;
  const args = { ...input };
  delete args[OVO_TARGET_DEVICE_PARAM];
  return args;
}

/**
 * Proactive `message` tool sentinel: silently ends Heartbeat / Cron turns without sending.
 */
export const NO_ACTION_CHANNELS = ["NO_ACTION", "no_reply"] as const;

export function isNoActionChannel(channel: string): boolean {
  return (NO_ACTION_CHANNELS as readonly string[]).includes(channel.trim());
}
