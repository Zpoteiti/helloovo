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

const STRIPPED_EXTERNAL_ENV_KEYS = [
  "APPIMAGE",
  "APPDIR",
  "OWD",
  "ARGV0",
  "ELECTRON_RUN_AS_NODE",
  "ELECTRON_NO_ATTACH_CONSOLE",
  "CHROME_DESKTOP",
  "GDK_BACKEND",
  "GTK_PATH",
  "GTK_EXE_PREFIX",
  "GTK_IM_MODULE_FILE",
  "GTK_MODULES",
  "GIO_MODULE_DIR",
  "GSETTINGS_SCHEMA_DIR",
  "FONTCONFIG_PATH",
  "FONTCONFIG_FILE",
] as const;

const RESTORED_EXTERNAL_ENV_KEYS = [
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "XDG_DATA_DIRS",
  "XDG_CONFIG_DIRS",
] as const;

/**
 * Remove AppImage/Electron/GTK overrides before launching the user's browser on
 * Linux so Chrome/GTK keeps the host desktop's GNOME/Wayland settings (including
 * window button layout) instead of inheriting bundled runtime variables.
 */
export function buildCleanExternalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean: NodeJS.ProcessEnv = { ...env };
  const inAppImage = Boolean(env.APPIMAGE || env.APPDIR);

  for (const key of STRIPPED_EXTERNAL_ENV_KEYS) {
    delete clean[key];
  }

  for (const key of RESTORED_EXTERNAL_ENV_KEYS) {
    const orig = env[`${key}_ORIG`] ?? env[`${key}_ORIGINAL`];
    if (orig !== undefined) {
      if (orig) clean[key] = orig;
      else delete clean[key];
    } else if (inAppImage && (key === "LD_LIBRARY_PATH" || key === "LD_PRELOAD")) {
      delete clean[key];
    }
    delete clean[`${key}_ORIG`];
    delete clean[`${key}_ORIGINAL`];
  }

  return clean;
}
