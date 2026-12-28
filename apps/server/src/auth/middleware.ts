import type { MiddlewareHandler } from "hono";
import { config } from "../config.js";
import { hmacSign, hmacVerify, safeEqualString, sha256Hex } from "../lib/crypto.js";
import { verifyTurnstile } from "../security/turnstile.js";

export const OAUTH_INVITE_COOKIE = "ovo_oauth_invite";
const OAUTH_INVITE_TTL_SECONDS = 600;

function oauthInvitePayload(inviteCode: string): string {
  return `oauth-invite:${sha256Hex(inviteCode)}`;
}

export function signOAuthInviteCookie(inviteCode: string): string {
  return hmacSign(oauthInvitePayload(inviteCode));
}

function readCookieValue(cookieHeader: string | null | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return null;
}

export function verifyOAuthInviteCookie(cookieHeader: string | null | undefined): boolean {
  if (!config.signupInviteCode) return true;
  const sig = readCookieValue(cookieHeader, OAUTH_INVITE_COOKIE);
  if (!sig) return false;
  return hmacVerify(oauthInvitePayload(config.signupInviteCode), sig);
}

function formatOAuthInviteCookie(value: string, maxAge: number): string {
  const parts = [
    `${OAUTH_INVITE_COOKIE}=${encodeURIComponent(value)}`,
    "Path=/api/auth",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (config.isProduction) parts.push("Secure");
  return parts.join("; ");
}

function appendSetCookie(
  c: Parameters<MiddlewareHandler>[0],
  cookie: string,
): void {
  try {
    c.res.headers.append("Set-Cookie", cookie);
  } catch {
    const headers = new Headers(c.res.headers);
    headers.append("Set-Cookie", cookie);
    c.res = new Response(c.res.body, {
      status: c.res.status,
      statusText: c.res.statusText,
      headers,
    });
  }
}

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

function readInviteCode(c: { req: { header(name: string): string | undefined } }, body: AuthBody): string | undefined {
  return (
    readString(body.inviteCode) ??
    readString(body.invite_code) ??
    readString(c.req.header("x-ovo-invite-code"))
  );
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
  const isSocialSignIn = subPath === "/sign-in/social";
  const isOAuthCallback = subPath.startsWith("/callback/");
  if (!needsTurnstile && !needsInvite && !isSocialSignIn && !isOAuthCallback) {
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

  let pendingInviteCookie: string | null = null;
  if (isSocialSignIn && config.signupInviteCode) {
    const supplied = readInviteCode(c, body);
    if (supplied) {
      if (!safeEqualString(supplied, config.signupInviteCode)) {
        return errorJson(
          "invalid_invite_code",
          "A valid signup invite code is required",
          403,
        );
      }
      pendingInviteCookie = formatOAuthInviteCookie(
        signOAuthInviteCookie(supplied),
        OAUTH_INVITE_TTL_SECONDS,
      );
    } else {
      // Clear any stale invite authorization so new users must provide a fresh code,
      // while existing users can still sign in seamlessly via Google without one.
      pendingInviteCookie = formatOAuthInviteCookie("", 0);
    }
  }

  if (needsInvite && config.signupInviteCode) {
    const supplied = readInviteCode(c, body);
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
  if (pendingInviteCookie) {
    appendSetCookie(c, pendingInviteCookie);
  }
  if (isOAuthCallback && config.signupInviteCode) {
    appendSetCookie(c, formatOAuthInviteCookie("", 0));
  }
};
