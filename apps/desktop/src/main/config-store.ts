/**
 * Per-server-domain credential & TOFU pin store (PURE + injectable).
 *
 * Every server origin gets its own isolated profile: credentials, device
 * identity, and the pinned Ed25519 server fingerprint of server A are never
 * sent to (or overwritten by) server B.
 *
 * Secrets are encrypted with Electron `safeStorage` (OS keyring) when
 * available; on keyring-less hosts they fall back to a plaintext field inside
 * a 0o600 file with a warning (never logged). No Electron imports here — the
 * main process injects `safeStorage`; tests inject a fake.
 */

import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(s: string): Buffer;
  decryptString(b: Buffer): string;
}

export interface DeviceProfile {
  serverUrl: string;
  deviceId: string | null;
  deviceToken: string | null;
  deviceName: string;
  /** Canonical TOFU pin: SHA-256 hex of the server's DER SPKI Ed25519 key. */
  serverFingerprint: string | null;
  workspaceRoots?: string[];
  localMcpConfigPath?: string;
}

interface StoredProfile {
  serverUrl?: unknown;
  deviceId?: unknown;
  deviceToken?: unknown;
  token?: unknown;
  tokenEncrypted?: unknown;
  deviceName?: unknown;
  serverFingerprint?: unknown;
  workspaceRoots?: unknown;
  localMcpConfigPath?: unknown;
}

export interface ConfigStore {
  version: 2;
  activeServerOrigin: string;
  profiles: Record<string, DeviceProfile>;
}

export function normalizeServerOrigin(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  try {
    const url = new URL(trimmed);
    if (url.protocol === "ws:") url.protocol = "http:";
    if (url.protocol === "wss:") url.protocol = "https:";
    return url.origin.toLowerCase();
  } catch {
    return trimmed.replace(/\/+$/, "").toLowerCase();
  }
}

export function emptyConfigStore(activeServerOrigin = ""): ConfigStore {
  return { version: 2, activeServerOrigin, profiles: {} };
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function serializeProfile(
  profile: DeviceProfile,
  safeStorage: SafeStorageLike | null,
): StoredProfile {
  const stored: StoredProfile = {
    serverUrl: profile.serverUrl,
    deviceId: profile.deviceId ?? null,
    deviceName: profile.deviceName,
    serverFingerprint: profile.serverFingerprint ?? null,
    ...(profile.workspaceRoots ? { workspaceRoots: profile.workspaceRoots } : {}),
    ...(profile.localMcpConfigPath ? { localMcpConfigPath: profile.localMcpConfigPath } : {}),
  };
  if (isNonEmptyString(profile.deviceToken)) {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      stored.tokenEncrypted = safeStorage.encryptString(profile.deviceToken).toString("base64");
    } else {
      console.warn("[helloovo-desktop] safeStorage unavailable — device token stored in a 0600 plaintext file");
      stored.deviceToken = profile.deviceToken;
    }
  } else {
    stored.deviceToken = profile.deviceToken ?? null;
  }
  return stored;
}

function resolveToken(stored: StoredProfile, safeStorage: SafeStorageLike | null): string | null {
  if (isNonEmptyString(stored.tokenEncrypted)) {
    if (safeStorage && safeStorage.isEncryptionAvailable()) {
      try {
        return safeStorage.decryptString(Buffer.from(stored.tokenEncrypted, "base64"));
      } catch {
        console.warn("[helloovo-desktop] stored device token could not be decrypted");
      }
    } else {
      console.warn("[helloovo-desktop] safeStorage unavailable — cannot decrypt stored device token");
    }
    return isString(stored.deviceToken) && stored.deviceToken.length > 0 ? stored.deviceToken : null;
  }
  if (isString(stored.deviceToken) && stored.deviceToken.length > 0) return stored.deviceToken;
  if (isString(stored.token) && stored.token.length > 0) return stored.token;
  return null;
}

function parseProfile(stored: StoredProfile, safeStorage: SafeStorageLike | null): DeviceProfile | null {
  if (!isString(stored.serverUrl) || !stored.serverUrl.trim()) return null;
  const token = resolveToken(stored, safeStorage);
  const workspaceRoots = Array.isArray(stored.workspaceRoots)
    ? stored.workspaceRoots.filter((item): item is string => isString(item) && item.length > 0)
    : undefined;
  return {
    serverUrl: stored.serverUrl,
    deviceId: isString(stored.deviceId) ? stored.deviceId : null,
    deviceToken: token,
    deviceName: isString(stored.deviceName) && stored.deviceName ? stored.deviceName : "helloovo-desktop",
    serverFingerprint: isString(stored.serverFingerprint) ? stored.serverFingerprint : null,
    ...(workspaceRoots && workspaceRoots.length > 0 ? { workspaceRoots } : {}),
    ...(isString(stored.localMcpConfigPath) && stored.localMcpConfigPath
      ? { localMcpConfigPath: stored.localMcpConfigPath }
      : {}),
  };
}

function isVersion2Store(parsed: unknown): parsed is {
  activeServerOrigin?: unknown;
  profiles: Record<string, unknown>;
} {
  return (
    parsed !== null &&
    typeof parsed === "object" &&
    !Array.isArray(parsed) &&
    typeof (parsed as { profiles?: unknown }).profiles === "object" &&
    (parsed as { profiles?: unknown }).profiles !== null &&
    !Array.isArray((parsed as { profiles?: unknown }).profiles)
  );
}

export function loadConfigStore(raw: string, safeStorage: SafeStorageLike | null): ConfigStore {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyConfigStore();
  }
  if (!parsed || typeof parsed !== "object") return emptyConfigStore();
  if (!isVersion2Store(parsed)) {
    const profile = parseProfile(parsed as StoredProfile, safeStorage);
    if (!profile) return emptyConfigStore();
    const origin = normalizeServerOrigin(profile.serverUrl);
    return { version: 2, activeServerOrigin: origin, profiles: { [origin]: profile } };
  }
  const store = emptyConfigStore();
  for (const value of Object.values(parsed.profiles)) {
    if (!value || typeof value !== "object") continue;
    const profile = parseProfile(value as StoredProfile, safeStorage);
    if (!profile) continue;
    store.profiles[normalizeServerOrigin(profile.serverUrl)] = profile;
  }
  const active = isString(parsed.activeServerOrigin) ? parsed.activeServerOrigin : "";
  const activeOrigin = active ? normalizeServerOrigin(active) : "";
  store.activeServerOrigin =
    activeOrigin in store.profiles ? activeOrigin : (Object.keys(store.profiles)[0] ?? "");
  return store;
}

export function serializeConfigStore(store: ConfigStore, safeStorage: SafeStorageLike | null): string {
  const profiles: Record<string, StoredProfile> = {};
  for (const [origin, profile] of Object.entries(store.profiles)) {
    profiles[normalizeServerOrigin(origin)] = serializeProfile(profile, safeStorage);
  }
  return JSON.stringify(
    {
      version: 2,
      activeServerOrigin: normalizeServerOrigin(store.activeServerOrigin || ""),
      profiles,
    },
    null,
    2,
  );
}

export function getProfile(store: ConfigStore, serverUrl: string): DeviceProfile | null {
  return store.profiles[normalizeServerOrigin(serverUrl)] ?? null;
}

export function getActiveProfile(store: ConfigStore): DeviceProfile | null {
  if (!store.activeServerOrigin) return null;
  return store.profiles[normalizeServerOrigin(store.activeServerOrigin)] ?? null;
}

export function upsertServerProfile(store: ConfigStore, profile: DeviceProfile): ConfigStore {
  const origin = normalizeServerOrigin(profile.serverUrl);
  return {
    version: 2,
    activeServerOrigin: origin,
    profiles: { ...store.profiles, [origin]: profile },
  };
}

export function setActiveServer(store: ConfigStore, serverUrl: string): ConfigStore {
  return {
    ...store,
    activeServerOrigin: normalizeServerOrigin(serverUrl),
    profiles: { ...store.profiles },
  };
}

export function removeServerProfile(store: ConfigStore, serverUrl: string): ConfigStore {
  const origin = normalizeServerOrigin(serverUrl);
  const profiles = { ...store.profiles };
  delete profiles[origin];
  const remaining = Object.keys(profiles);
  return {
    version: 2,
    activeServerOrigin:
      normalizeServerOrigin(store.activeServerOrigin) === origin
        ? (remaining[0] ?? "")
        : store.activeServerOrigin,
    profiles,
  };
}

export async function loadConfigStoreFromFile(
  filePath: string,
  safeStorage: SafeStorageLike | null,
): Promise<ConfigStore> {
  try {
    const raw = await readFile(filePath, "utf8");
    return loadConfigStore(raw, safeStorage);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyConfigStore();
    return emptyConfigStore();
  }
}

const TRANSIENT_RENAME_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

async function renameWithRetry(fromPath: string, toPath: string): Promise<void> {
  const attempts = 4;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await rename(fromPath, toPath);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (!code || !TRANSIENT_RENAME_ERROR_CODES.has(code) || attempt >= attempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 25 * attempt));
    }
  }
}

export async function writeConfigStoreToFile(
  filePath: string,
  store: ConfigStore,
  safeStorage: SafeStorageLike | null,
): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload = `${serializeConfigStore(store, safeStorage)}\n`;
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tempPath, 0o600).catch(() => undefined);
    await renameWithRetry(tempPath, filePath);
    await chmod(filePath, 0o600).catch(() => undefined);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
