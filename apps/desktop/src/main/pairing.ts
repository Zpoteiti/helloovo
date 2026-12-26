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
export const DIALOG_CONNECT_URL = "https://helloovo-dialog.invalid/connect";
export const DIALOG_RETRY_URL = "https://helloovo-dialog.invalid/retry";

function safeJsonLiteral(value: unknown): string {
  return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (char) => {
    return `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

export interface ManualPairDialogInput {
  defaultServerUrl?: string;
  error?: string | null;
}

const DIALOG_FORM_STYLE = `
  :root { color-scheme: dark; }
  html, body { margin: 0; padding: 0; background: #0e1113; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  .wrap { box-sizing: border-box; min-height: 100vh; padding: 22px 24px; display: flex; flex-direction: column; gap: 14px; border: 1px solid #2a3338; background: #10161a; }
  h1 { margin: 0; font-size: 17px; font-weight: 700; }
  p { margin: 0; font-size: 12px; color: #9fb0bb; line-height: 1.5; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 11px; color: #cbd5e1; }
  input { width: 100%; box-sizing: border-box; border-radius: 9px; border: 1px solid #334155; background: #0b1013; color: #f8fafc; padding: 9px 10px; font-size: 13px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  .error { color: #fecaca; background: rgba(127, 29, 29, 0.45); border: 1px solid #ef4444; border-radius: 9px; padding: 8px 10px; font-size: 12px; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { border-radius: 999px; border: 1px solid #334155; background: #0b1013; color: #cbd5e1; padding: 4px 10px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; cursor: pointer; }
  .chip:hover { border-color: #14b8a6; color: #5eead4; }
  .footer { display: flex; gap: 10px; margin-top: auto; justify-content: flex-end; }
  button { border-radius: 10px; padding: 9px 14px; font-size: 12px; font-weight: 700; cursor: pointer; border: 1px solid transparent; }
  #cancel { background: rgba(51, 65, 85, 0.75); color: #e2e8f0; border-color: #475569; }
  #next { background: #14b8a6; color: #042f2e; }
`;

function renderPresetChips(presets: Array<{ label: string; url: string }>): string {
  return presets
    .map(
      (preset) =>
        `<button class="chip" type="button" data-url="${escapeHtml(preset.url)}">${escapeHtml(preset.label)}</button>`,
    )
    .join("");
}

export function buildServerAddressDialogHtml(input: ManualPairDialogInput = {}): string {
  const defaultServer = escapeHtml(input.defaultServerUrl ?? "https://app.helloovo.com");
  const error = input.error ? escapeHtml(input.error) : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>Change server address</title>
<style>${DIALOG_FORM_STYLE}</style>
</head>
<body>
  <div class="wrap">
    <h1>Change server address</h1>
    <p>Switch to a self-hosted, dev, or local helloovo server URL. The login screen will reload from that server.</p>
    ${error ? `<div class="error" role="alert">${error}</div>` : ""}
    <label>Server URL
      <input id="server" type="url" autocomplete="off" spellcheck="false" value="${defaultServer}" placeholder="https://app.helloovo.com" />
    </label>
    <div class="chips">${renderPresetChips(DEFAULT_SERVER_PRESETS)}</div>
    <div class="footer">
      <button id="cancel" type="button">Cancel</button>
      <button id="next" type="button">Save &amp; Open</button>
    </div>
  </div>
  <script>
  (function () {
    var submitBase = ${safeJsonLiteral(DIALOG_SUBMIT_URL)};
    var cancelUrl = ${safeJsonLiteral(DIALOG_CANCEL_URL)};
    var cancel = document.getElementById("cancel");
    var next = document.getElementById("next");
    var server = document.getElementById("server");
    document.querySelectorAll(".chip").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (server) server.value = btn.getAttribute("data-url") || "";
      });
    });
    if (cancel) cancel.addEventListener("click", function () { location.href = cancelUrl; });
    if (next) {
      next.addEventListener("click", function () {
        var params = new URLSearchParams();
        params.set("server", server ? String(server.value || "") : "");
        location.href = submitBase + "?" + params.toString();
      });
    }
  })();
  </script>
</body>
</html>`;
}

export function buildManualPairDialogHtml(input: ManualPairDialogInput = {}): string {
  const defaultServer = escapeHtml(input.defaultServerUrl ?? "https://app.helloovo.com");
  const error = input.error ? escapeHtml(input.error) : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>Pair manually</title>
<style>${DIALOG_FORM_STYLE}</style>
</head>
<body>
  <div class="wrap">
    <h1>Pair manually</h1>
    <p>Enter the server URL and a one-time pairing code generated in Devices to pair this computer directly.</p>
    ${error ? `<div class="error" role="alert">${error}</div>` : ""}
    <label>Server URL
      <input id="server" type="url" autocomplete="off" spellcheck="false" value="${defaultServer}" placeholder="https://app.helloovo.com" />
    </label>
    <div class="chips">${renderPresetChips(DEFAULT_SERVER_PRESETS)}</div>
    <label>One-time pairing code
      <input id="code" type="text" autocomplete="off" spellcheck="false" placeholder="ABCD1234" />
    </label>
    <div class="footer">
      <button id="cancel" type="button">Cancel</button>
      <button id="next" type="button">Pair</button>
    </div>
  </div>
  <script>
  (function () {
    var submitBase = ${safeJsonLiteral(DIALOG_SUBMIT_URL)};
    var cancelUrl = ${safeJsonLiteral(DIALOG_CANCEL_URL)};
    var cancel = document.getElementById("cancel");
    var next = document.getElementById("next");
    var server = document.getElementById("server");
    document.querySelectorAll(".chip").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (server) server.value = btn.getAttribute("data-url") || "";
      });
    });
    if (cancel) cancel.addEventListener("click", function () { location.href = cancelUrl; });
    if (next) {
      next.addEventListener("click", function () {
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
  .wrap { box-sizing: border-box; min-height: 100vh; padding: 24px 24px 20px; display: flex; flex-direction: column; gap: 14px; border: 1px solid ${suspicious ? "#ef4444" : "#243038"}; background: #10161a; }
  h1 { margin: 0; font-size: 17px; font-weight: 700; color: #f8fafc; }
  p { margin: 0; font-size: 12px; line-height: 1.5; color: #9fb0bb; }
  .label { font-size: 10px; text-transform: uppercase; letter-spacing: 0.08em; color: #64748b; }
  .host-box { width: 100%; box-sizing: border-box; padding: 11px 14px; border-radius: 10px; border: 1px solid ${suspicious ? "#f59e0b" : "rgba(20, 184, 166, 0.45)"}; background: ${suspicious ? "rgba(120, 53, 15, 0.35)" : "rgba(20, 184, 166, 0.08)"}; color: ${suspicious ? "#fde68a" : "#5eead4"}; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 18px; font-weight: 700; line-height: 1.25; word-break: break-all; user-select: all; }
  .warn { border-radius: 10px; border: 1px solid #ef4444; background: rgba(127, 29, 29, 0.45); color: #fecaca; padding: 9px 11px; font-size: 12px; font-weight: 600; }
  .row { display: flex; flex-direction: column; gap: 4px; }
  .value { box-sizing: border-box; width: 100%; background: #0b1013; border: 1px solid #243038; border-radius: 9px; padding: 8px 11px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; color: #cbd5e1; font-size: 12px; word-break: break-all; }
  .code { font-size: 15px; letter-spacing: 0.14em; font-weight: 700; color: #e2e8f0; }
  .footer { display: flex; gap: 10px; margin-top: auto; justify-content: flex-end; }
  button { border-radius: 9px; padding: 9px 15px; font-size: 12px; font-weight: 600; cursor: pointer; border: 1px solid transparent; }
  #deny { background: #182228; color: #cbd5e1; border-color: #334155; }
  #approve { background: #14b8a6; color: #042f2e; }
  #approve:hover { background: #2dd4bf; }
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

export function buildServerAddressDialogDataUrl(input: ManualPairDialogInput = {}): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildServerAddressDialogHtml(input))}`;
}

export function buildManualPairDialogDataUrl(input: ManualPairDialogInput = {}): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildManualPairDialogHtml(input))}`;
}

export function buildPairingConfirmDataUrl(input: PairingConfirmInput): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildPairingConfirmHtml(input))}`;
}

export interface OfflineConnectInput {
  serverUrl?: string;
  error?: string | null;
  pairingCode?: string | null;
  presets?: Array<{ label: string; url: string }>;
}

const DEFAULT_SERVER_PRESETS: Array<{ label: string; url: string }> = [
  { label: "app.helloovo.com", url: "https://app.helloovo.com" },
  { label: "dev.helloovo.com", url: "https://dev.helloovo.com" },
  { label: "localhost:8080", url: "http://127.0.0.1:8080" },
];

/**
 * Built-in offline/unpaired Connect Server screen (zero network required).
 * Rendered when no server is configured yet or when the active server cannot
 * be reached — replaces falling back to Vite's /assets/* HTML under file://.
 */
export function buildOfflineConnectHtml(input: OfflineConnectInput = {}): string {
  const serverUrl = escapeHtml(input.serverUrl ?? "https://app.helloovo.com");
  const code = escapeHtml(input.pairingCode ?? "");
  const error = input.error ? escapeHtml(input.error) : "";
  const presets = input.presets ?? DEFAULT_SERVER_PRESETS;
  const presetButtons = presets
    .map(
      (preset) =>
        `<button class="chip" type="button" data-url="${escapeHtml(preset.url)}">${escapeHtml(preset.label)}</button>`,
    )
    .join("");
  const heading = error ? "Cannot reach helloovo server" : "Connect to a helloovo server";
  const subtitle = error
    ? "The server could not be loaded right now. Check the URL, try another server, or pair this desktop with a self-hosted instance."
    : "Choose a server URL or enter your self-hosted / intranet address. You can optionally enter a one-time pairing code from Devices to pair immediately.";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${DIALOG_CSP}" />
<title>helloovo</title>
<style>
  :root { color-scheme: dark; }
  html, body { margin: 0; padding: 0; min-height: 100vh; background: #0b0f12; color: #f8fafc; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { display: flex; align-items: center; justify-content: center; box-sizing: border-box; padding: 32px 24px 72px; }
  .card { width: 100%; max-width: 480px; box-sizing: border-box; border-radius: 16px; border: 1px solid #243038; background: #10161a; padding: 28px; display: flex; flex-direction: column; gap: 16px; box-shadow: 0 24px 60px rgba(0, 0, 0, 0.45); }
  .brand { display: flex; align-items: center; gap: 10px; font-size: 13px; font-weight: 700; color: #5eead4; letter-spacing: 0.02em; }
  .dot { width: 9px; height: 9px; border-radius: 999px; background: ${error ? "#f59e0b" : "#14b8a6"}; }
  h1 { margin: 0; font-size: 20px; font-weight: 700; color: #f8fafc; }
  p { margin: 0; font-size: 13px; line-height: 1.55; color: #9fb0bb; }
  .error { color: #fecaca; background: rgba(127, 29, 29, 0.38); border: 1px solid rgba(239, 68, 68, 0.65); border-radius: 10px; padding: 10px 12px; font-size: 12px; line-height: 1.45; word-break: break-word; }
  label { display: flex; flex-direction: column; gap: 6px; font-size: 12px; color: #cbd5e1; font-weight: 500; }
  input { width: 100%; box-sizing: border-box; border-radius: 10px; border: 1px solid #334155; background: #0b1013; color: #f8fafc; padding: 10px 12px; font-size: 13px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; outline: none; }
  input:focus { border-color: #14b8a6; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .chip { border-radius: 999px; border: 1px solid #334155; background: #0b1013; color: #cbd5e1; padding: 5px 11px; font-size: 11px; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; cursor: pointer; }
  .chip:hover { border-color: #14b8a6; color: #5eead4; }
  .hint { font-size: 11px; color: #64748b; }
  details { border-top: 1px solid #1e293b; padding-top: 10px; }
  summary { font-size: 12px; color: #94a3b8; cursor: pointer; user-select: none; }
  summary:hover { color: #5eead4; }
  details[open] summary { margin-bottom: 10px; }
  .actions { display: flex; gap: 10px; justify-content: flex-end; margin-top: 4px; }
  button.action { border-radius: 10px; padding: 10px 16px; font-size: 13px; font-weight: 700; cursor: pointer; border: 1px solid transparent; }
  #retry { background: rgba(51, 65, 85, 0.7); color: #e2e8f0; border-color: #475569; }
  #connect { background: #14b8a6; color: #042f2e; }
  #connect:hover { background: #2dd4bf; }
</style>
</head>
<body>
  <div class="card">
    <div class="brand"><span class="dot"></span><span>helloovo desktop</span></div>
    <div>
      <h1>${heading}</h1>
      <p style="margin-top:6px">${subtitle}</p>
    </div>
    ${error ? `<div class="error" role="alert">${error}</div>` : ""}
    <label>Server URL
      <input id="server" type="url" autocomplete="off" spellcheck="false" value="${serverUrl}" placeholder="https://app.helloovo.com" />
    </label>
    <div class="chips">${presetButtons}</div>
    <details${code ? " open" : ""}>
      <summary>Enter pairing code manually</summary>
      <label>One-time pairing code <span class="hint">(optional — sign in normally to auto-pair)</span>
        <input id="code" type="text" autocomplete="off" spellcheck="false" value="${code}" placeholder="ABCD1234" />
      </label>
    </details>
    <div class="actions">
      ${error ? `<button id="retry" class="action" type="button">Retry</button>` : ""}
      <button id="connect" class="action" type="button">Connect &amp; Open</button>
    </div>
  </div>
  <script>
  (function () {
    var connectBase = ${safeJsonLiteral(DIALOG_CONNECT_URL)};
    var retryUrl = ${safeJsonLiteral(DIALOG_RETRY_URL)};
    var server = document.getElementById("server");
    var code = document.getElementById("code");
    var connect = document.getElementById("connect");
    var retry = document.getElementById("retry");
    document.querySelectorAll(".chip").forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (server) server.value = btn.getAttribute("data-url") || "";
      });
    });
    function submit() {
      var params = new URLSearchParams();
      params.set("server", server ? String(server.value || "").trim() : "");
      params.set("code", code ? String(code.value || "").trim() : "");
      location.href = connectBase + "?" + params.toString();
    }
    if (connect) connect.addEventListener("click", submit);
    if (retry) retry.addEventListener("click", function () { location.href = retryUrl; });
    [server, code].forEach(function (el) {
      if (!el) return;
      el.addEventListener("keydown", function (event) {
        if (event.key === "Enter") submit();
      });
    });
  })();
  </script>
</body>
</html>`;
}

export function buildOfflineConnectDataUrl(input: OfflineConnectInput = {}): string {
  return `data:text/html;charset=utf-8,${encodeURIComponent(buildOfflineConnectHtml(input))}`;
}
