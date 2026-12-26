import type { MiddlewareHandler } from "hono";
import { config } from "../config.js";
import { safeEqualString } from "../lib/crypto.js";
import { verifyTurnstile } from "../security/turnstile.js";

const TURNSTILE_PATHS = new Set([
  "/sign-up/email",
  "/sign-in/magic-link",
  "/request-password-reset",
  "/forget-password",
  "/send-verification-email",
  "/email-otp/send-verification-otp",
  "/email-otp/request-password-reset",
]);

const SIGNUP_PATHS = new Set(["/sign-up/email"]);

function normalizeAuthSubPath(raw: string): string {
  const collapsed = raw.replace(/\/+/g, "/").replace(/\/+$/, "");
  return (collapsed || "/").toLowerCase();
}

interface AuthBody {
  inviteCode?: unknown;
  invite_code?: unknown;
  turnstileToken?: unknown;
  turnstile_token?: unknown;
  "cf-turnstile-response"?: unknown;
  captchaToken?: unknown;
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function errorJson(code: string, message: string, status: 400 | 403): Response {
  return new Response(
    JSON.stringify({ error: { code, message } }),
    { status, headers: { "content-type": "application/json; charset=utf-8" } },
  );
}

/**
 * Enforces optional Turnstile (fail-closed when configured) and the optional
 * signup invite code gate before Better Auth handles public auth endpoints.
 */
export const authSecurityMiddleware: MiddlewareHandler = async (c, next) => {
  const url = new URL(c.req.url);
  const prefix = "/api/auth";
  if (!url.pathname.startsWith(`${prefix}/`)) {
    await next();
    return;
  }
  const subPath = normalizeAuthSubPath(url.pathname.slice(prefix.length));
  const needsTurnstile = TURNSTILE_PATHS.has(subPath);
  const needsInvite = SIGNUP_PATHS.has(subPath);
  if (!needsTurnstile && !needsInvite) {
    await next();
    return;
  }

  let body: AuthBody = {};
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      body = (await c.req.raw.clone().json()) as AuthBody;
    } catch {
      body = {};
    }
  }

  if (needsInvite && config.signupInviteCode) {
    const supplied =
      readString(body.inviteCode) ??
      readString(body.invite_code) ??
      readString(c.req.header("x-ovo-invite-code"));
    if (!supplied || !safeEqualString(supplied, config.signupInviteCode)) {
      return errorJson(
        "invalid_invite_code",
        "A valid signup invite code is required",
        403,
      );
    }
  }

  if (needsTurnstile && config.turnstileSecretKey) {
    const token =
      readString(body.turnstileToken) ??
      readString(body.turnstile_token) ??
      readString(body["cf-turnstile-response"]) ??
      readString(body.captchaToken) ??
      readString(c.req.header("cf-turnstile-response")) ??
      readString(c.req.header("x-turnstile-token"));
    const remoteIp =
      c.req.header("cf-connecting-ip") ??
      (config.trustProxy ? c.req.header("x-forwarded-for")?.split(",")[0]?.trim() : undefined);
    const verification = await verifyTurnstile(token, { remoteIp });
    if (!verification.ok) {
      return errorJson(
        "turnstile_failed",
        "Bot verification failed",
        403,
      );
    }
  }

  await next();
};
