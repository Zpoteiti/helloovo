import { z } from "zod";

export const ErrorCodes = {
  UNAUTHORIZED: "unauthorized",
  FORBIDDEN: "forbidden",
  NOT_FOUND: "not_found",
  VALIDATION_ERROR: "validation_error",
  CONFLICT: "conflict",
  QUESTION_UNAVAILABLE: "question_unavailable",
  RATE_LIMITED: "rate_limited",
  TURNSTILE_FAILED: "turnstile_failed",
  INVALID_INVITE_CODE: "invalid_invite_code",
  SSRF_BLOCKED: "ssrf_blocked",
  RESERVED_DEVICE_NAME: "reserved_device_name",
  DEVICE_OFFLINE: "device_offline",
  DEVICE_AMBIGUOUS: "device_ambiguous",
  SCHEDULER_UNAVAILABLE: "scheduler_unavailable",
  SANDBOX_DISABLED: "sandbox_disabled",
  SANDBOX_OFFLINE: "sandbox_offline",
  CAPABILITY_MISMATCH: "capability_mismatch",
  BUDGET_EXCEEDED: "budget_exceeded",
  CHANNEL_MIRROR_READONLY: "channel_mirror_readonly",
  APPROVAL_FORBIDDEN: "approval_forbidden",
  SOUL_USER_ONLY: "soul_md_is_user_only",
  INTERNAL_ERROR: "internal_error",
} as const;

export type ErrorCode = (typeof ErrorCodes)[keyof typeof ErrorCodes];

export const ApiErrorSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    details: z.unknown().optional(),
  }),
});
export type ApiError = z.infer<typeof ApiErrorSchema>;
