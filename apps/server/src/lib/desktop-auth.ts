import { createHash, timingSafeEqual } from "node:crypto";

export const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
export const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
export const PKCE_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;
export const DESKTOP_AUTH_CODE_TTL_MS = 90_000;

export function computePkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier, "ascii").digest("base64url");
}

export function verifyPkceChallenge(
  verifier: string,
  expectedChallenge: string,
): boolean {
  if (!PKCE_VERIFIER_RE.test(verifier) || !PKCE_CHALLENGE_RE.test(expectedChallenge)) {
    return false;
  }
  const actual = Buffer.from(computePkceChallenge(verifier), "ascii");
  const expected = Buffer.from(expectedChallenge, "ascii");
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}
