import type { Context } from "hono";
import type { ZodType } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { config } from "../config.js";
import { resolveRequestUser, type AuthUser } from "../auth/context.js";
import { AccessDeniedError, ResourceNotFoundError, type ServiceFailure } from "../security/access.js";
import { CapabilityMismatchError, ProviderConfigError } from "../models/registry.js";
import { SsrfBlockedError } from "../lib/safe-fetch.js";
import { StoragePathError } from "../storage/index.js";
import { CryptoConfigError, DecryptionError } from "../lib/crypto.js";
import { SandboxDisabledError, SandboxOfflineError } from "../agent/sandbox.js";
import { WorkspaceQuotaExceededError } from "../storage/quota.js";
import { FolderConflictError } from "../workspaces/folder-access.js";
import { SchedulerUnavailable } from "../scheduler/automation-helpers.js";

export class ApiHttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiHttpError";
  }
}

export function throwServiceError(err: ServiceFailure): never {
  throw new ApiHttpError(err.status, err.code, err.message);
}

export function errorResponse(
  c: Context,
  status: number,
  code: string,
  message: string,
  details?: unknown,
) {
  return c.json(
    { error: { code, message, ...(details !== undefined ? { details } : {}) } },
    status as never,
  );
}

export function handleRouteError(c: Context, error: unknown) {
  if (error instanceof SchedulerUnavailable) return errorResponse(c, 503, ErrorCodes.SCHEDULER_UNAVAILABLE, error.message);
  if (error instanceof ApiHttpError) {
    return errorResponse(c, error.status, error.code, error.message, error.details);
  }
  if (error instanceof AccessDeniedError) {
    return errorResponse(c, 403, ErrorCodes.FORBIDDEN, error.message);
  }
  if (error instanceof ResourceNotFoundError) {
    return errorResponse(c, 404, ErrorCodes.NOT_FOUND, error.message);
  }
  if (error instanceof CapabilityMismatchError) {
    return errorResponse(c, 400, ErrorCodes.CAPABILITY_MISMATCH, error.message);
  }
  if (error instanceof ProviderConfigError) {
    return errorResponse(c, 400, ErrorCodes.VALIDATION_ERROR, error.message);
  }
  if (error instanceof SsrfBlockedError) {
    return errorResponse(c, 400, ErrorCodes.SSRF_BLOCKED, error.message);
  }
  if (error instanceof StoragePathError) {
    return errorResponse(c, 400, ErrorCodes.VALIDATION_ERROR, error.message);
  }
  if (error instanceof WorkspaceQuotaExceededError) {
    return errorResponse(c, error.status, error.code, error.message);
  }
  if (error instanceof FolderConflictError) return errorResponse(c, 409, ErrorCodes.CONFLICT, error.message);
  if (error instanceof SandboxDisabledError) {
    return errorResponse(c, 503, ErrorCodes.SANDBOX_DISABLED, error.message);
  }
  if (error instanceof SandboxOfflineError) {
    return errorResponse(c, 503, ErrorCodes.SANDBOX_OFFLINE, error.message);
  }
  if (error instanceof CryptoConfigError || error instanceof DecryptionError) {
    return errorResponse(c, 500, ErrorCodes.INTERNAL_ERROR, error.message);
  }
  const code =
    error && typeof error === "object" && "code" in error && typeof (error as { code?: unknown }).code === "string"
      ? (error as { code: string }).code
      : ErrorCodes.INTERNAL_ERROR;
  if (code === "channel_mirror_readonly") {
    return errorResponse(c, 403, code, "channel_mirror conversations are read-only in Web");
  }
  if (code === "not_found") {
    return errorResponse(c, 404, ErrorCodes.NOT_FOUND, error instanceof Error ? error.message : "Not found");
  }
  if (code === "forbidden") {
    return errorResponse(c, 403, ErrorCodes.FORBIDDEN, error instanceof Error ? error.message : "Forbidden");
  }
  console.error("[route] unhandled error", error);
  return errorResponse(
    c,
    500,
    ErrorCodes.INTERNAL_ERROR,
    !config.isProduction && error instanceof Error ? error.message : "Internal server error",
  );
}

export async function requireUser(c: Context): Promise<AuthUser> {
  const user = await resolveRequestUser(c);
  if (!user) {
    throw new ApiHttpError(401, ErrorCodes.UNAUTHORIZED, "Authentication required");
  }
  return user;
}

export async function parseJsonBody<T>(
  c: Context,
  schema: ZodType<T>,
): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid JSON body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    throw new ApiHttpError(
      400,
      ErrorCodes.VALIDATION_ERROR,
      "Request validation failed",
      parsed.error.issues,
    );
  }
  return parsed.data;
}

export function parseQueryInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function sanitizeApproval<
  T extends {
    hmacSignature?: unknown;
    secretValuesEncrypted?: unknown;
    argumentsJson?: unknown;
  },
>(row: T) {
  const { hmacSignature: _hmac, secretValuesEncrypted: _secrets, ...rest } = row;
  const argsObj =
    rest.argumentsJson && typeof rest.argumentsJson === "object" && !Array.isArray(rest.argumentsJson)
      ? (rest.argumentsJson as Record<string, unknown>)
      : undefined;
  const requiresSecret = argsObj?.requiresSecret === true;
  const secretFields =
    Array.isArray(argsObj?.secretFields) && argsObj.secretFields.length > 0
      ? argsObj.secretFields.map(String).filter(Boolean)
      : requiresSecret
        ? ["apiKey"]
        : undefined;
  return {
    ...rest,
    ...(argsObj ? { argsSummary: argsObj } : {}),
    ...(requiresSecret ? { requiresSecret: true } : {}),
    ...(secretFields ? { secretFields } : {}),
  };
}
