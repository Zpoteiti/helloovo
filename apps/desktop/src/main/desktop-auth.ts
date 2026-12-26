/**
 * RFC 7636 PKCE helpers for `helloovo://auth` desktop browser sign-in (PURE).
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

export const DESKTOP_AUTH_PENDING_TTL_MS = 10 * 60 * 1000;

export interface PendingDesktopAuth {
  serverUrl: string;
  origin: string;
  codeVerifier: string;
  codeChallenge: string;
  state: string;
  authorizeUrl: string;
  createdAt: number;
}

export function createPkceRequest(serverUrl: string, now = Date.now()): PendingDesktopAuth {
  const normalized = new URL(serverUrl);
  const origin = normalized.origin;
  const codeVerifier = randomBytes(32).toString("base64url");
  const codeChallenge = createHash("sha256").update(codeVerifier, "ascii").digest("base64url");
  const state = randomBytes(24).toString("base64url");
  const authorizeUrl = `${origin}/desktop-auth?challenge=${encodeURIComponent(codeChallenge)}&state=${encodeURIComponent(state)}`;
  return {
    serverUrl: `${origin}${normalized.pathname.replace(/\/+$/, "")}`,
    origin,
    codeVerifier,
    codeChallenge,
    state,
    authorizeUrl,
    createdAt: now,
  };
}

export function matchesPkceState(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function validatePendingPkceCallback(
  pending: PendingDesktopAuth | null,
  callback: { serverUrl: string; state: string },
  now = Date.now(),
): { ok: true; pending: PendingDesktopAuth } | { ok: false; error: string } {
  if (!pending) {
    return { ok: false, error: "No pending browser sign-in request. Start sign-in from helloovo Desktop." };
  }
  if (now - pending.createdAt > DESKTOP_AUTH_PENDING_TTL_MS) {
    return { ok: false, error: "Browser sign-in request expired. Please try again." };
  }
  let callbackOrigin: string;
  try {
    callbackOrigin = new URL(callback.serverUrl).origin;
  } catch {
    return { ok: false, error: "Invalid server URL in desktop sign-in callback." };
  }
  if (callbackOrigin !== pending.origin) {
    return { ok: false, error: "Server origin mismatch in desktop sign-in callback." };
  }
  if (!matchesPkceState(pending.state, callback.state)) {
    return { ok: false, error: "State mismatch in desktop sign-in callback." };
  }
  return { ok: true, pending };
}
