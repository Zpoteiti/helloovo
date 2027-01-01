import { createHash, createPublicKey, randomBytes, verify, type KeyObject } from "node:crypto";
import { chmod, lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { isReservedCloudTarget } from "@helloovo/shared";

export const SAFE_ENV_WHITELIST = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TERM",
  "TMPDIR",
  // Windows runtime essentials for uv / uvx / python / node / npx stdio servers
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SYSTEMROOT",
  "COMSPEC",
  "PATHEXT",
  "PROGRAMFILES",
  "TEMP",
  "TMP",
] as const;

const MACOS_FALLBACK_PATH_DIRS = [
  "/opt/homebrew/bin",
  "/opt/homebrew/sbin",
  "/usr/local/bin",
  "/usr/local/sbin",
] as const;

const MACOS_HOME_PATH_SUBDIRS = [
  ".local/bin",
  ".cargo/bin",
  ".volta/bin",
] as const;

export interface BuildSanitizedEnvOptions {
  platform?: NodeJS.Platform;
  homeDir?: string;
}

export function buildSanitizedEnv(
  source: NodeJS.ProcessEnv = process.env,
  options: BuildSanitizedEnvOptions = {},
): Record<string, string> {
  const platform = options.platform ?? process.platform;
  const env: Record<string, string> = {};

  if (platform === "win32") {
    const lowerMap = new Map<string, string>();
    for (const [k, v] of Object.entries(source)) {
      if (typeof v === "string" && v.length > 0) {
        lowerMap.set(k.toLowerCase(), v);
      }
    }
    for (const key of SAFE_ENV_WHITELIST) {
      const direct = source[key];
      const value =
        typeof direct === "string" && direct.length > 0
          ? direct
          : lowerMap.get(key.toLowerCase());
      if (typeof value === "string" && value.length > 0) env[key] = value;
    }
  } else {
    for (const key of SAFE_ENV_WHITELIST) {
      const value = source[key];
      if (typeof value === "string" && value.length > 0) env[key] = value;
    }
  }

  // GUI-launched macOS apps receive a minimal launchd PATH (/usr/bin:/bin:/usr/sbin:/sbin)
  // that omits Homebrew and user-installed developer CLIs (node, npx, uvx, python3, git).
  if (platform === "darwin") {
    const existing = (env.PATH ?? "").split(":").filter((entry) => entry.length > 0);
    const seen = new Set(existing);
    const home = options.homeDir ?? env.HOME ?? homedir();
    const extras: string[] = [...MACOS_FALLBACK_PATH_DIRS];
    if (home) {
      for (const sub of MACOS_HOME_PATH_SUBDIRS) {
        extras.push(path.posix.join(home, sub));
      }
    }
    for (const dir of extras) {
      if (!seen.has(dir)) {
        existing.push(dir);
        seen.add(dir);
      }
    }
    if (existing.length > 0) env.PATH = existing.join(":");
  }

  return env;
}

const TRANSIENT_RENAME_ERROR_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);

/**
 * Rename `fromPath` over `toPath` with short retries for transient Windows
 * file-locking errors (e.g. Windows Defender or concurrent readers).
 */
export async function renameWithRetry(
  fromPath: string,
  toPath: string,
  options: { attempts?: number; baseDelayMs?: number } = {},
): Promise<void> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const baseDelayMs = Math.max(0, options.baseDelayMs ?? 25);
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await rename(fromPath, toPath);
      return;
    } catch (err) {
      lastError = err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !TRANSIENT_RENAME_ERROR_CODES.has(code) || attempt >= attempts) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastError;
}

/**
 * Atomically write a file with restrictive permissions (0o600 by default) and
 * Windows-safe rename retries.
 */
export async function writeFileAtomic(
  filePath: string,
  payload: string | Uint8Array,
  options: { mode?: number; dirMode?: number } = {},
): Promise<void> {
  const mode = options.mode ?? 0o600;
  const dirMode = options.dirMode ?? 0o700;
  await mkdir(path.dirname(filePath), { recursive: true, mode: dirMode });
  const tempPath = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    if (typeof payload === "string") {
      await writeFile(tempPath, payload, { encoding: "utf8", mode });
    } else {
      await writeFile(tempPath, payload, { mode });
    }
    await chmod(tempPath, mode).catch(() => undefined);
    await renameWithRetry(tempPath, filePath);
    await chmod(filePath, mode).catch(() => undefined);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function codedError(code: string, message: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function validateDeviceName(name: string | null | undefined): string {
  if (isReservedCloudTarget(name)) {
    throw codedError("reserved_device_name", `Device name "${name ?? ""}" is reserved`);
  }
  const trimmed = name!.trim();
  if (trimmed.length > 80) throw codedError("invalid_device_name", "Device name must be at most 80 characters");
  return trimmed;
}

export function isPathInside(
  root: string,
  candidate: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const sep = platform === "win32" ? "\\" : "/";
  const normalize = (value: string): string => {
    const unified = platform === "win32" ? value.replace(/\//g, "\\") : value;
    const isWinDriveRoot = platform === "win32" && /^[A-Za-z]:\\+$/.test(unified);
    let trimmed = unified;
    if (isWinDriveRoot) {
      trimmed = `${unified.slice(0, 2)}\\`;
    } else if (unified.length > 1 && unified.endsWith(sep)) {
      trimmed = unified.replace(platform === "win32" ? /\\+$/ : /\/+$/, "");
      if (trimmed.length === 0) trimmed = sep;
    }
    return platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const normRoot = normalize(root);
  const normCandidate = normalize(candidate);
  if (normCandidate === normRoot) return true;
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate.startsWith(prefix);
}

function isInside(root: string, candidate: string): boolean {
  return isPathInside(root, candidate);
}

/**
 * Resolve `target` (absolute, or relative to the first allowed root) and, when
 * `opts.restrict` is true (default), verify that its real path stays inside one
 * of the allowed workspace roots (blocking `..` traversal and symlink escapes).
 * When `opts.restrict` is false, null bytes and non-directory traversal are still
 * rejected and symlinks are resolved, while absolute paths follow OS permissions.
 */
export async function resolveSafePath(
  root: string | string[],
  target: string,
  opts: { restrict?: boolean } = {},
): Promise<string> {
  const restrict = opts.restrict ?? true;
  if (target.includes("\0")) throw codedError("path_escape", "Path contains a null byte");
  const roots = (Array.isArray(root) ? root : [root]).map((r) => path.resolve(r));
  if (roots.length === 0) throw codedError("path_escape", "No workspace roots configured");
  const realRoots = await Promise.all(roots.map((r) => realpath(r)));
  const base = realRoots[0]!;
  const abs = path.isAbsolute(target) ? path.resolve(target) : path.resolve(base, target);
  if (
    restrict &&
    path.isAbsolute(target) &&
    !roots.some((r) => isInside(r, abs)) &&
    !realRoots.some((r) => isInside(r, abs))
  ) {
    throw codedError("path_escape", `Path escapes workspace root: ${target}`);
  }

  let current = abs;
  const tail: string[] = [];
  for (;;) {
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw err;
      const parent = path.dirname(current);
      if (parent === current) throw codedError("path_escape", `Path not found: ${target}`);
      tail.unshift(path.basename(current));
      current = parent;
      continue;
    }
    let real: string;
    try {
      real = await realpath(current);
    } catch {
      throw codedError("path_escape", `Unresolvable symlink in path: ${target}`);
    }
    if (!info.isSymbolicLink() && info.isFile() && tail.length > 0) {
      throw codedError("path_escape", `Path traverses a non-directory: ${target}`);
    }
    current = tail.length > 0 ? path.join(real, ...tail) : real;
    break;
  }

  if (restrict && !realRoots.some((r) => isInside(r, current))) {
    throw codedError("path_escape", `Path escapes workspace root: ${target}`);
  }
  return current;
}

/** Parse an Ed25519 public key from a server fingerprint field (raw hex/base64, JWK-ish prefix, or PEM). */
export function parseEd25519PublicKey(value: string): KeyObject {
  let v = value.trim();
  if (v.startsWith("ed25519:")) v = v.slice("ed25519:".length);
  if (v.includes("BEGIN PUBLIC KEY")) return createPublicKey(v);

  let raw: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(v)) {
    raw = Buffer.from(v, "hex");
  } else {
    raw = Buffer.from(v, "base64");
    if (raw.length !== 32) raw = Buffer.from(v, "base64url");
  }
  if (raw.length !== 32) throw codedError("invalid_server_fingerprint", "Server fingerprint is not a valid Ed25519 public key");
  return createPublicKey({
    key: { kty: "OKP", crv: "Ed25519", x: raw.toString("base64url") },
    format: "jwk",
  });
}

/** Canonical TOFU pin: SHA-256 hex of the DER SPKI Ed25519 public key (matches server). */
export function fingerprintPublicKey(key: KeyObject): string {
  const der = key.export({ format: "der", type: "spki" });
  return createHash("sha256").update(der).digest("hex");
}

function decodeSignature(value: string): Buffer {
  const v = value.trim();
  if (/^[0-9a-fA-F]{128}$/.test(v)) return Buffer.from(v, "hex");
  const sig = Buffer.from(v, "base64url");
  if (sig.length === 64) return sig;
  const b64 = Buffer.from(v, "base64");
  if (b64.length === 64) return b64;
  throw codedError("invalid_server_signature", "Server signature is not a valid Ed25519 signature");
}

export interface ServerHandshakeLike {
  deviceId?: string;
  serverPublicKey?: string;
  serverFingerprint: string;
  serverSignature: string;
  nonce: string;
}

const verificationCodes = new Set([
  "server_fingerprint_mismatch", "invalid_server_signature", "invalid_server_nonce", "invalid_server_fingerprint",
]);

export function isSecurityError(err: unknown): err is { code: string; presentedFingerprint?: unknown } {
  return !!err && typeof err === "object" && "code" in err && typeof err.code === "string" && verificationCodes.has(err.code);
}

export class HandshakeVerificationError extends Error {
  constructor(
    cause: unknown,
    readonly presentedFingerprint: string | null,
    readonly pinnedFingerprint: string | null,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "HandshakeVerificationError";
    this.code = isSecurityError(cause) ? cause.code : "invalid_server_signature";
  }
  readonly code: string;
}

/**
 * Verify the server's Ed25519 handshake signature over the anti-replay challenge
 * payload and enforce TOFU pinning. Returns the canonical fingerprint to persist on first contact.
 */
export function verifyServerHandshake(
  ack: ServerHandshakeLike,
  pinnedFingerprint?: string | null,
  expectedNonce?: string,
): { fingerprint: string } {
  try {
    return checkServerHandshake(ack, pinnedFingerprint, expectedNonce);
  } catch (err) {
    throw new HandshakeVerificationError(err, ack.serverFingerprint ?? null, pinnedFingerprint ?? null);
  }
}

function checkServerHandshake(
  ack: ServerHandshakeLike,
  pinnedFingerprint?: string | null,
  expectedNonce?: string,
): { fingerprint: string } {
  if (expectedNonce && ack.nonce !== expectedNonce) {
    throw codedError("invalid_server_nonce", "Server echoed an unexpected handshake nonce");
  }
  const key = parseEd25519PublicKey(ack.serverPublicKey ?? ack.serverFingerprint);
  const fingerprint = fingerprintPublicKey(key);
  if (ack.serverPublicKey && ack.serverFingerprint.trim().toLowerCase() !== fingerprint) {
    throw codedError("server_fingerprint_mismatch", "Server public key does not match reported fingerprint");
  }
  if (pinnedFingerprint) {
    const pin = pinnedFingerprint.trim().toLowerCase();
    let pinnedNormalized = pin;
    try {
      pinnedNormalized = fingerprintPublicKey(parseEd25519PublicKey(pinnedFingerprint));
    } catch {
      // Pinned value may already be the canonical SHA-256 fingerprint.
    }
    if (pin !== fingerprint && pinnedNormalized !== fingerprint) {
      throw codedError("server_fingerprint_mismatch", "Server fingerprint does not match pinned fingerprint");
    }
  }
  const sig = decodeSignature(ack.serverSignature);
  const signedPayload = ack.deviceId
    ? `${ack.deviceId}:${ack.nonce}:${fingerprint}`
    : ack.nonce;
  const valid =
    verify(null, Buffer.from(signedPayload, "utf8"), key, sig) ||
    (!ack.serverPublicKey && verify(null, Buffer.from(ack.nonce, "utf8"), key, sig));
  if (!valid) throw codedError("invalid_server_signature", "Server handshake signature verification failed");
  return { fingerprint };
}
