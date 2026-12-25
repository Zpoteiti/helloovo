import { config } from "../config.js";
import { safeFetch } from "../lib/safe-fetch.js";

export interface TurnstileVerification {
  ok: boolean;
  skipped: boolean;
  errorCodes?: string[];
}

interface TurnstileSiteverifyResponse {
  success: boolean;
  "error-codes"?: string[];
}

/**
 * Fail-closed Cloudflare Turnstile verifier. When no secret is configured the
 * check is disabled (allowed). When a secret IS configured, missing/invalid
 * tokens and upstream failures all fail closed.
 */
export async function verifyTurnstile(
  token: string | null | undefined,
  options: { remoteIp?: string; secretKey?: string; timeoutMs?: number } = {},
): Promise<TurnstileVerification> {
  const secretKey = options.secretKey ?? config.turnstileSecretKey;
  if (!secretKey) return { ok: true, skipped: true };
  if (!token || !token.trim()) {
    return { ok: false, skipped: false, errorCodes: ["missing-input-response"] };
  }
  try {
    const body = new URLSearchParams({
      secret: secretKey,
      response: token,
    });
    if (options.remoteIp) body.set("remoteip", options.remoteIp);
    const response = await safeFetch(
      "https://challenges.cloudflare.com/turnstile/v0/siteverify",
      {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: body.toString(),
        timeoutMs: options.timeoutMs ?? 5000,
      },
    );
    if (!response.ok) {
      return { ok: false, skipped: false, errorCodes: [`http_${response.status}`] };
    }
    const data = (await response.json()) as TurnstileSiteverifyResponse;
    if (!data.success) {
      return {
        ok: false,
        skipped: false,
        errorCodes: data["error-codes"] ?? ["verification-failed"],
      };
    }
    return { ok: true, skipped: false };
  } catch {
    return { ok: false, skipped: false, errorCodes: ["verification-unavailable"] };
  }
}

export function turnstileEnabled(): boolean {
  return Boolean(config.turnstileSecretKey);
}
