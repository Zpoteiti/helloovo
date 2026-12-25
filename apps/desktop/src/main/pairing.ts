/**
 * Pairing dialog HTML builders (PURE, strict CSP).
 *
 * The confirmation dialog ALWAYS shows the enlarged, high-contrast FULL
 * hostname (including port) before pairing, so lookalike domains such as
 * `helloovo.com.evil.example` cannot hide behind a truncated/registrable
 * domain. No remote resources or unescaped interpolation are ever used.
 */

import { DIALOG_CSP, escapeHtml } from "./security.js";
import { looksLikeLookalikeHost } from "./server-url.js";

export const DIALOG_APPROVE_URL = "https://helloovo-dialog.invalid/approve";
export const DIALOG_DENY_URL = "https://helloovo-dialog.invalid/deny";
export const DIALOG_CANCEL_URL = "https://helloovo-dialog.invalid/cancel";
export const DIALOG_SUBMIT_URL = "https://helloovo-dialog.invalid/submit";

function safeJsonLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => {
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

export interface ManualPairDialogInput {
  defaultServerUrl?: string;
  error?: string | null;
}

export function buildManualPairDialogHtml(input: ManualPairDialogInput = {}): string {
  const defaultServer = escapeHtml(input.defaultServerUrl ?? "https://helloovo.com");
  const error = input.error ? escapeHtml(input.error) : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>helloovo pairing</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; padding: 0; background: #0e1113; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .wrap { box-sizing: border-box; min-height: 100vh; padding: 22px 24px; display: flex; flex-direction: column; gap: 14px; border: 1px solid #2a3338; background: #10161a; }
  h1 { margin: 0; font-size: 17px; font-weight: 700; }
  p { margin: 0; font-size: 12px; color: #9fb0bb; line-height: 1.5; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 11px; color: #cbd5e1; }
  input { width: 100%; box-sizing: border-box; border-radius: 9px; border: 1px solid #334155; background: #0b1013; color: #f8fafc; padding: 9px 10px; font-size: 13px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .error { color: #fecaca; background: rgba(127, 29, 29, 0.45); border: 1px solid #ef4444; border-radius: 9px; padding: 8px 10px; font-size: 12px; }
  .footer { display: flex; gap: 10px; margin-top: auto; justify-content: flex-end; }
  button { border-radius: 10px; padding: 9px 14px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid transparent; }
  #cancel { background: rgba(51, 65, 85, 0.75); color: #e2e8f0; border-color: #475569; }
  #next { background: #14b8a6; color: #042f2e; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>Pair this desktop with a server</h1>
    <p>Enter the server URL and one-time pairing code from your Devices page. You will review the full server hostname before the pair request is sent.</p>
    ${error ? `<div class="error" role="alert">${error}</div>` : ""}
    <label>Server URL
      <input id="server" type="url" autocomplete="off" spellcheck="false" value="${defaultServer}" placeholder="https://helloovo.com" />
    </label>
    <label>One-time pairing code
      <input id="code" type="text" autocomplete="off" spellcheck="false" placeholder="ABCD1234" />
    </label>
    <div class="footer">
      <button id="cancel" type="button">Cancel</button>
      <button id="next" type="button">Review hostname</button>
    </div>
  </div>
  <script>
  (function () {
    var submitBase = ${safeJsonLiteral(DIALOG_SUBMIT_URL)};
    var cancelUrl = ${safeJsonLiteral(DIALOG_CANCEL_URL)};
    var cancel = document.getElementById("cancel");
    var next = document.getElementById("next");
    if (cancel) cancel.addEventListener("click", function () { location.href = cancelUrl; });
    if (next) {
      next.addEventListener("click", function () {
        var server = document.getElementById("server");
        var code = document.getElementById("code");
        var params = new URLSearchParams();
        params.set("server", server ? String(server.value || "") : "");
        params.set("code", code ? String(code.value || "") : "");
        location.href = submitBase + "?" + params.toString();
      });
    }
  })();
  </script>
</body>
</html>`;
}

export interface PairingConfirmInput {
  serverUrl: string;
  /** Full host (hostname + non-default port) shown enlarged. */
  host: string;
  code: string;
  existingFingerprint?: string | null;
  isLoopback?: boolean;
  mode?: "deeplink" | "manual";
}

export function buildPairingConfirmHtml(input: PairingConfirmInput): string {
  const host = escapeHtml(input.host);
  const serverUrl = escapeHtml(input.serverUrl);
  const code = escapeHtml(input.code);
  const pin = escapeHtml(input.existingFingerprint ?? "");
  const suspicious = looksLikeLookalikeHost(input.host);
  const sourceLabel = input.mode === "deeplink" ? "a helloovo:// deep link" : "manual entry";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>Confirm server hostname</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; padding: 0; background: #0b0f12; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .wrap { box-sizing: border-box; min-height: 100vh; padding: 22px 24px; display: flex; flex-direction: column; gap: 12px; border: 2px solid #14b8a6; background: #0e1418; }
  h1 { margin: 0; font-size: 18px; font-weight: 800; }
  p { margin: 0; font-size: 12px; line-height: 1.5; color: #cbd5e1; }
  .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.09em; color: #94a3b8; }
  .host-box { width: 100%; box-sizing: border-box; padding: 14px 16px; border-radius: 12px; border: 4px solid #f59e0b; background: #fde047; color: #0b0f12; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 30px; font-weight: 900; line-height: 1.15; word-break: break-all; user-select: all; letter-spacing: 0.01em; }
  .warn { border-radius: 10px; border: 2px solid #ef4444; background: rgba(127, 29, 29, 0.55); color: #fee2e2; padding: 9px 11px; font-size: 12px; font-weight: 700; }
  .row { display: flex; flex-direction: column; gap: 4px; }
  .value { box-sizing: border-box; width: 100%; background: rgba(15, 23, 42, 0.75); border: 1px solid #334155; border-radius: 9px; padding: 8px 10px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #e2e8f0; font-size: 12px; word-break: break-all; }
  .code { font-size: 22px; letter-spacing: 0.16em; font-weight: 800; color: #5eead4; }
  .footer { display: flex; gap: 10px; margin-top: auto; justify-content: flex-end; }
  button { border-radius: 10px; padding: 10px 15px; font-size: 12px; font-weight: 800; cursor: pointer; border: 1px solid transparent; }
  #deny { background: rgba(51, 65, 85, 0.85); color: #e2e8f0; border-color: #475569; }
  #approve { background: #14b8a6; color: #042f2e; }
</style>
</head>
<body>
  <div class="wrap">
    <h1>Confirm the full server hostname</h1>
    <p>Request source: ${escapeHtml(sourceLabel)}${input.isLoopback ? " · loopback server" : ""}. Check every character below — attackers use lookalike domains similar to the real server.</p>
    <div class="row">
      <span class="label">Full hostname (including port)</span>
      <div class="host-box" id="full-host" data-host="${host}">${host}</div>
    </div>
    ${suspicious ? `<div class="warn" role="alert">This hostname looks like a lookalike of a known helloovo domain. Only continue if you personally trust it.</div>` : ""}
    <div class="row">
      <span class="label">Server URL</span>
      <div class="value" id="server-url">${serverUrl}</div>
    </div>
    <div class="row">
      <span class="label">Pairing code</span>
      <div class="value code" id="pairing-code">${code}</div>
    </div>
    ${pin ? `<div class="row"><span class="label">Existing pinned fingerprint for this server</span><div class="value">${pin}</div></div>` : ""}
    <div class="footer">
      <button id="deny" type="button">Cancel</button>
      <button id="approve" type="button">Pair with this hostname</button>
    </div>
  </div>
  <script>
    document.getElementById("deny").addEventListener("click", function () {
      location.href = ${safeJsonLiteral(DIALOG_DENY_URL)};
    });
    document.getElementById("approve").addEventListener("click", function () {
      location.href = ${safeJsonLiteral(DIALOG_APPROVE_URL)};
    });
  </script>
</body>
</html>`;
}

export function buildManualPairDialogDataUrl(input: ManualPairDialogInput = {}): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildManualPairDialogHtml(input))}`;
}

export function buildPairingConfirmDataUrl(input: PairingConfirmInput): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildPairingConfirmHtml(input))}`;
}
