import { createHash, createPublicKey, verify, type KeyObject } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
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

export function buildSanitizedEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_ENV_WHITELIST) {
    const value = source[key];
    if (typeof value === "string" && value.length > 0) env[key] = value;
  }
  return env;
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

function isInside(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}${path.sep}`);
}

/**
 * Resolve `target` (absolute, or relative to the first allowed root) and verify that
 * its real path stays inside one of the allowed workspace roots. This blocks both
 * `..` traversal and symlink escapes (including dangling symlinks).
 */
export async function resolveSafePath(root: string | string[], target: string): Promise<string> {
  if (target.includes("\0")) throw codedError("path_escape", "Path contains a null byte");
  const roots = (Array.isArray(root) ? root : [root]).map((r) => path.resolve(r));
  if (roots.length === 0) throw codedError("path_escape", "No workspace roots configured");
  const realRoots = await Promise.all(roots.map((r) => realpath(r)));
  const base = realRoots[0]!;
  const abs = path.isAbsolute(target) ? path.resolve(target) : path.resolve(base, target);
  if (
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

  if (!realRoots.some((r) => isInside(r, current))) {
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

/**
 * Verify the server's Ed25519 handshake signature over the anti-replay challenge
 * payload and enforce TOFU pinning. Returns the canonical fingerprint to persist on first contact.
 */
export function verifyServerHandshake(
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
