/**
 * Server URL validation and `helloovo://` deep-link parsing (PURE).
 *
 * Security rules:
 * - HTTPS / WSS anywhere; plain HTTP / WS only on loopback (127.0.0.1 / localhost / ::1).
 * - No credentials, query strings, or hashes embedded in a server URL.
 * - Only the `helloovo://pair?server=...&code=...` deep link shape is accepted.
 * - `looksLikeLookalikeHost` flags suspicious lookalike domains so the pairing
 *   confirmation dialog can warn in addition to always showing the full hostname.
 */

export interface ParsedServerUrl {
  ok: true;
  url: URL;
  normalizedUrl: string;
  /** Full host including non-default port (this is what the user must verify). */
  host: string;
  isLoopback: boolean;
}

export interface InvalidServerUrl {
  ok: false;
  error: string;
}

export type ServerUrlValidation = ParsedServerUrl | InvalidServerUrl;

export function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "0:0:0:0:0:0:0:1"
  );
}

export function validateServerUrl(raw: string): ServerUrlValidation {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Please enter a server address (e.g. https://app.helloovo.com)." };
  }
  if (/\s/.test(trimmed)) {
    return { ok: false, error: "Server address cannot contain spaces." };
  }
  let candidate = trimmed;
  const hasScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed);
  const looksLikeNonHttpScheme =
    !hasScheme && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\d+(?:[/?#]|$)/.test(trimmed);
  if (!hasScheme && !looksLikeNonHttpScheme) {
    // Allow bare hostnames like `dev.helloovo.com` or `localhost:8080` matching the preset chips.
    const hostPart = trimmed.split(/[/?#]/, 1)[0] ?? trimmed;
    const hostnameOnly = hostPart.startsWith("[")
      ? hostPart.slice(0, hostPart.indexOf("]") + 1)
      : hostPart.replace(/:\d+$/, "");
    candidate = `${isLoopbackHostname(hostnameOnly) ? "http://" : "https://"}${trimmed}`;
  }
  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: "Could not parse that server address. Try https://app.helloovo.com." };
  }
  if (url.username || url.password) {
    return { ok: false, error: "Credentials are not allowed in the server URL." };
  }
  if (url.search || url.hash) {
    return { ok: false, error: "Query strings and hashes are not allowed in the server URL." };
  }
  const isLoopback = isLoopbackHostname(url.hostname);
  const protocol = url.protocol.toLowerCase();
  if (protocol === "ws:") {
    if (!isLoopback) {
      return { ok: false, error: "Only https:// (or http:// on localhost) addresses are allowed." };
    }
    url.protocol = "http:";
  } else if (protocol === "wss:") {
    url.protocol = "https:";
  } else if (protocol === "http:") {
    if (!isLoopback) {
      return {
        ok: false,
        error: "Only https:// (or http:// on localhost) addresses are allowed.",
      };
    }
  } else if (protocol !== "https:") {
    return { ok: false, error: `Unsupported protocol "${url.protocol}". Use https://.` };
  }
  if (!url.hostname) {
    return { ok: false, error: "Server host is missing. Try https://app.helloovo.com." };
  }
  const pathname = url.pathname.replace(/\/+$/, "");
  const normalizedUrl = `${url.origin}${pathname === "/" ? "" : pathname}`;
  return {
    ok: true,
    url: new URL(normalizedUrl),
    normalizedUrl,
    host: url.host,
    isLoopback,
  };
}

export interface ParsedDeepLink {
  ok: true;
  serverUrl: string;
  host: string;
  code: string;
  rawUrl: string;
}

export interface InvalidDeepLink {
  ok: false;
  error: string;
}

export const PAIRING_CODE_RE = /^[A-Za-z0-9_-]{4,64}$/;
export const AUTH_CODE_RE = /^[A-Za-z0-9_-]{20,200}$/;
export const AUTH_STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export interface ParsedAuthDeepLink {
  ok: true;
  serverUrl: string;
  host: string;
  code: string;
  state: string;
  rawUrl: string;
}

/**
 * Parse `helloovo://auth?server=...&code=...&state=...` for PKCE browser sign-in.
 */
export function parseAuthDeepLink(raw: string): ParsedAuthDeepLink | InvalidDeepLink {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, error: "invalid_deep_link: empty link" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "invalid_deep_link: could not parse link" };
  }
  if (url.protocol.toLowerCase() !== "helloovo:") {
    return { ok: false, error: "invalid_deep_link: unsupported protocol" };
  }
  if (url.username || url.password || url.port) {
    return { ok: false, error: "invalid_deep_link: unexpected credentials or port" };
  }
  const action = (url.hostname || url.pathname.replace(/^\/+|\/+$/g, "")).toLowerCase();
  if (action !== "auth") {
    return { ok: false, error: "invalid_deep_link: unsupported action" };
  }
  const servers = url.searchParams.getAll("server");
  const codes = url.searchParams.getAll("code");
  const states = url.searchParams.getAll("state");
  if (servers.length !== 1 || codes.length !== 1 || states.length !== 1) {
    return {
      ok: false,
      error: "invalid_deep_link: exactly one server, code, and state are required",
    };
  }
  const validation = validateServerUrl(servers[0] ?? "");
  if (!validation.ok) return { ok: false, error: validation.error };
  const code = (codes[0] ?? "").trim();
  const state = (states[0] ?? "").trim();
  if (!AUTH_CODE_RE.test(code)) {
    return { ok: false, error: "invalid_deep_link: authorization code has an invalid format" };
  }
  if (!AUTH_STATE_RE.test(state)) {
    return { ok: false, error: "invalid_deep_link: state has an invalid format" };
  }
  return {
    ok: true,
    serverUrl: validation.normalizedUrl,
    host: validation.host,
    code,
    state,
    rawUrl: value,
  };
}

/**
 * Parse `helloovo://pair?server=https%3A%2F%2Fhelloovo.com&code=ABCD1234`.
 * Rejects every other scheme/action and duplicate query parameters.
 */
export function parseDeepLink(raw: string): ParsedDeepLink | InvalidDeepLink {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return { ok: false, error: "invalid_deep_link: empty link" };
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, error: "invalid_deep_link: could not parse link" };
  }
  if (url.protocol.toLowerCase() !== "helloovo:") {
    return { ok: false, error: "invalid_deep_link: unsupported protocol" };
  }
  if (url.username || url.password || url.port) {
    return { ok: false, error: "invalid_deep_link: unexpected credentials or port" };
  }
  const action = (url.hostname || url.pathname.replace(/^\/+|\/+$/g, "")).toLowerCase();
  if (action !== "pair") {
    return { ok: false, error: "invalid_deep_link: unsupported action" };
  }
  const servers = url.searchParams.getAll("server");
  const codes = url.searchParams.getAll("code");
  if (servers.length !== 1 || codes.length !== 1) {
    return { ok: false, error: "invalid_deep_link: exactly one server and code are required" };
  }
  const validation = validateServerUrl(servers[0] ?? "");
  if (!validation.ok) return { ok: false, error: validation.error };
  const code = (codes[0] ?? "").trim();
  if (!PAIRING_CODE_RE.test(code)) {
    return { ok: false, error: "invalid_deep_link: pairing code has an invalid format" };
  }
  return {
    ok: true,
    serverUrl: validation.normalizedUrl,
    host: validation.host,
    code,
    rawUrl: value,
  };
}

/** Return every `helloovo://` URL found in a process argv list. */
export function extractDeepLinksFromArgv(argv: readonly string[]): string[] {
  return argv.filter((arg) => /^helloovo:\/\//i.test(arg.trim()));
}

const KNOWN_SERVER_HOSTS = ["helloovo.com"];

/**
 * Conservative heuristic for lookalike hostnames. Self-hosted domains (e.g.
 * openoctopus.apple.com or dev.helloovo.com) are not flagged; domains that
 * merely embed a known brand token (helloovo.com.evil.com, helloovo-login.net)
 * or use punycode are flagged for extra warning in the confirmation dialog.
 */
export function looksLikeLookalikeHost(host: string): boolean {
  const hostname = host
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "");
  if (!hostname) return false;
  if (hostname.startsWith("xn--") || hostname.includes(".xn--")) return true;
  for (const known of KNOWN_SERVER_HOSTS) {
    if (hostname === known || hostname.endsWith(`.${known}`)) return false;
    const brand = known.split(".")[0] ?? known;
    if (hostname.includes(known) || hostname.includes(brand)) return true;
  }
  return false;
}
