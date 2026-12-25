/**
 * TOFU Ed25519 server verification wrapper + red security alert dialog HTML.
 * PURE (no Electron import) so the pin-mismatch behavior is unit-testable.
 */

import {
  verifyServerHandshake,
  type ServerHandshakeLike,
} from "@helloovo/daemon/security";

export const SECURITY_ERROR_CODES = new Set([
  "server_fingerprint_mismatch",
  "invalid_server_signature",
  "invalid_server_nonce",
  "invalid_server_fingerprint",
]);

export class DesktopSecurityError extends Error {
  readonly code: string;
  readonly presentedFingerprint: string | null;
  readonly pinnedFingerprint: string | null;

  constructor(
    code: string,
    message: string,
    options: { presentedFingerprint?: string | null; pinnedFingerprint?: string | null } = {},
  ) {
    super(message);
    this.name = "DesktopSecurityError";
    this.code = code;
    this.presentedFingerprint = options.presentedFingerprint ?? null;
    this.pinnedFingerprint = options.pinnedFingerprint ?? null;
  }
}

function errorCode(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === "string" && code) return code;
  }
  return fallback;
}

/**
 * Verify a daemon handshake ack against the pinned fingerprint. A mismatch or
 * forged signature throws DesktopSecurityError — callers MUST abort the
 * connection and never overwrite the stored pin automatically.
 */
export function verifyDesktopHandshake(
  ack: ServerHandshakeLike,
  pinnedFingerprint?: string | null,
  expectedNonce?: string,
): { fingerprint: string } {
  try {
    return verifyServerHandshake(ack, pinnedFingerprint, expectedNonce);
  } catch (error) {
    const code = errorCode(error, "invalid_server_signature");
    const presented =
      typeof ack.serverFingerprint === "string" ? ack.serverFingerprint : null;
    throw new DesktopSecurityError(
      code,
      error instanceof Error ? error.message : String(error),
      { presentedFingerprint: presented, pinnedFingerprint: pinnedFingerprint ?? null },
    );
  }
}

export function isSecurityError(error: unknown): error is { code: string; message: string } {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && SECURITY_ERROR_CODES.has(code);
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export const DIALOG_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'";

export interface SecurityAlertInput {
  code: string;
  message: string;
  serverUrl: string;
  host: string;
  pinnedFingerprint?: string | null;
  presentedFingerprint?: string | null;
}

/** Strict-CSP high-contrast red security alert HTML. */
export function buildSecurityAlertHtml(input: SecurityAlertInput): string {
  const host = escapeHtml(input.host);
  const serverUrl = escapeHtml(input.serverUrl);
  const code = escapeHtml(input.code);
  const message = escapeHtml(input.message);
  const pinned = escapeHtml(input.pinnedFingerprint ?? "(none)");
  const presented = escapeHtml(input.presentedFingerprint ?? "(not provided)");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>Security alert</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; padding: 0; background: #2a0505; color: #fff5f5; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .wrap { box-sizing: border-box; min-height: 100vh; padding: 22px 24px; display: flex; flex-direction: column; gap: 12px; border: 3px solid #ef4444; background: linear-gradient(180deg, #450a0a, #2a0505); }
  h1 { margin: 0; font-size: 18px; font-weight: 800; color: #fecaca; letter-spacing: 0.01em; }
  .host { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 20px; font-weight: 800; color: #ffffff; word-break: break-all; background: rgba(0, 0, 0, 0.35); border: 2px solid #ef4444; border-radius: 10px; padding: 10px 12px; }
  p { margin: 0; font-size: 12px; line-height: 1.55; color: #fee2e2; }
  .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #fca5a5; }
  .fp { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 11px; color: #fecaca; word-break: break-all; background: rgba(0, 0, 0, 0.3); border-radius: 8px; padding: 6px 8px; }
  .row { display: flex; flex-direction: column; gap: 4px; }
  button { margin-top: auto; align-self: flex-end; border-radius: 10px; padding: 9px 16px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid #fca5a5; background: #991b1b; color: #fff; }
</style>
</head>
<body>
  <div class="wrap" role="alert">
    <h1>Security alert — connection aborted</h1>
    <div class="row">
      <span class="label">Server host (verify every character)</span>
      <div class="host" id="host">${host}</div>
    </div>
    <div class="row">
      <span class="label">URL</span>
      <div class="fp">${serverUrl}</div>
    </div>
    <p><strong>The server's Ed25519 identity does not match the pinned key.</strong> This may indicate a man-in-the-middle attack or a server reinstall. helloovo aborted the connection and did NOT trust the new key.</p>
    <p id="message"><strong>${code}:</strong> ${message}</p>
    <div class="row">
      <span class="label">Pinned fingerprint (SHA-256 DER SPKI)</span>
      <div class="fp">${pinned}</div>
    </div>
    <div class="row">
      <span class="label">Presented fingerprint</span>
      <div class="fp">${presented}</div>
    </div>
    <button id="close" type="button">I understand</button>
  </div>
  <script>
    document.getElementById("close").addEventListener("click", function () {
      location.href = "https://helloovo-dialog.invalid/close";
    });
  </script>
</body>
</html>`;
}

export function buildSecurityAlertDataUrl(input: SecurityAlertInput): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildSecurityAlertHtml(input))}`;
}
