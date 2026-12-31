import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
  type KeyObject,
} from "node:crypto";
import { config } from "../config.js";

const AES_ALGO = "aes-256-gcm";
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const ENCRYPTION_PREFIX = "ovo1";

export class CryptoConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CryptoConfigError";
  }
}

export class DecryptionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DecryptionError";
  }
}

function decodeEncryptionKey(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, "hex");
  }
  try {
    const b64 = Buffer.from(trimmed, "base64");
    if (b64.length === 32) return b64;
  } catch {
    // fall through
  }
  const utf8 = Buffer.from(trimmed, "utf8");
  if (utf8.length === 32) return utf8;
  throw new CryptoConfigError(
    "OVO_ENCRYPTION_KEY must be a 32-byte hex, base64, or raw UTF-8 key",
  );
}

function resolveEncryptionKey(explicitKey?: string): Buffer {
  const raw = explicitKey ?? config.encryptionKey;
  if (!raw) {
    throw new CryptoConfigError(
      "OVO_ENCRYPTION_KEY is not configured; cannot encrypt/decrypt secrets",
    );
  }
  return decodeEncryptionKey(raw);
}

/** AES-256-GCM encryption at rest. Format: ovo1.<iv>.<tag>.<ciphertext> (base64url). */
export function encryptAtRest(plaintext: string, key?: string): string {
  const keyBytes = resolveEncryptionKey(key);
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(AES_ALGO, keyBytes, iv, {
    authTagLength: TAG_LENGTH,
  });
  const encrypted = Buffer.concat([
    cipher.update(plaintext, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return [
    ENCRYPTION_PREFIX,
    iv.toString("base64url"),
    tag.toString("base64url"),
    encrypted.toString("base64url"),
  ].join(".");
}

export function decryptAtRest(payload: string, key?: string): string {
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== ENCRYPTION_PREFIX) {
    throw new DecryptionError("Unsupported encrypted payload format");
  }
  const [, ivPart, tagPart, dataPart] = parts;
  if (!ivPart || !tagPart || !dataPart) {
    throw new DecryptionError("Malformed encrypted payload");
  }
  try {
    const keyBytes = resolveEncryptionKey(key);
    const iv = Buffer.from(ivPart, "base64url");
    const tag = Buffer.from(tagPart, "base64url");
    const data = Buffer.from(dataPart, "base64url");
    if (iv.length !== IV_LENGTH || tag.length !== TAG_LENGTH) {
      throw new DecryptionError("Malformed encrypted payload");
    }
    const decipher = createDecipheriv(AES_ALGO, keyBytes, iv, {
      authTagLength: TAG_LENGTH,
    });
    decipher.setAuthTag(tag);
    return Buffer.concat([
      decipher.update(data),
      decipher.final(),
    ]).toString("utf8");
  } catch (error) {
    if (error instanceof CryptoConfigError) throw error;
    throw new DecryptionError("Failed to decrypt payload");
  }
}

export function sha256Hex(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Bind private disk blocks to their owner and plaintext digest. No keys enter the guest. */
export function sealHomeBlock(bytes: Buffer, objectKey: string, key?: string): Buffer {
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(AES_ALGO, resolveEncryptionKey(key), iv, { authTagLength: TAG_LENGTH });
  cipher.setAAD(Buffer.from(objectKey));
  return Buffer.concat([iv, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
}

export function openHomeBlock(blob: Buffer, objectKey: string, key?: string): Buffer {
  if (blob.length <= IV_LENGTH + TAG_LENGTH) throw new DecryptionError("Incomplete private disk block");
  const decipher = createDecipheriv(AES_ALGO, resolveEncryptionKey(key), blob.subarray(0, IV_LENGTH),
    { authTagLength: TAG_LENGTH });
  decipher.setAAD(Buffer.from(objectKey));
  decipher.setAuthTag(blob.subarray(-TAG_LENGTH));
  return Buffer.concat([decipher.update(blob.subarray(IV_LENGTH, -TAG_LENGTH)), decipher.final()]);
}

export function generateToken(byteLength = 32): string {
  return randomBytes(byteLength).toString("base64url");
}

export function generateOpaqueCode(length = 8): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += alphabet[(bytes[i] ?? 0) % alphabet.length];
  }
  return out;
}

function resolveHmacSecret(explicitSecret?: string): Buffer {
  const raw = explicitSecret ?? config.betterAuthSecret;
  if (!raw) {
    throw new CryptoConfigError("No HMAC signing secret configured");
  }
  return Buffer.from(raw, "utf8");
}

export function hmacSign(payload: string, secret?: string): string {
  return createHmac("sha256", resolveHmacSecret(secret))
    .update(payload, "utf8")
    .digest("base64url");
}

export function hmacVerify(
  payload: string,
  signature: string,
  secret?: string,
): boolean {
  const expected = Buffer.from(hmacSign(payload, secret), "utf8");
  const actual = Buffer.from(signature, "utf8");
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

export function safeEqualString(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function signApprovalPayload(payload: string, secret?: string): string {
  return hmacSign(`approval:${payload}`, secret);
}

export function verifyApprovalSignature(
  payload: string,
  signature: string,
  secret?: string,
): boolean {
  return hmacVerify(`approval:${payload}`, signature, secret);
}

export function verifyWebhookSignature(
  payload: string,
  signature: string,
  secret?: string,
): boolean {
  return hmacVerify(`webhook:${payload}`, signature, secret);
}

export interface Ed25519Keypair {
  publicKey: KeyObject;
  privateKey: KeyObject;
}

export function generateEd25519Keypair(): Ed25519Keypair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { publicKey, privateKey };
}

export function exportPrivateKeyPem(privateKey: KeyObject): string {
  return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

export function exportPublicKeyPem(publicKey: KeyObject): string {
  return publicKey.export({ type: "spki", format: "pem" }).toString();
}

export function importPrivateKeyPem(pem: string): KeyObject {
  return createPrivateKey({ key: pem, format: "pem" });
}

export function publicKeyFromPrivate(privateKey: KeyObject): KeyObject {
  return createPublicKey(privateKey);
}

export function fingerprintPublicKey(publicKey: KeyObject): string {
  const der = publicKey.export({ type: "spki", format: "der" });
  return sha256Hex(der);
}

export function signWithPrivateKey(
  privateKey: KeyObject,
  message: string | Uint8Array,
): string {
  const data =
    typeof message === "string" ? Buffer.from(message, "utf8") : message;
  return sign(null, data, privateKey).toString("base64url");
}

export function verifyWithPublicKey(
  publicKey: KeyObject,
  message: string | Uint8Array,
  signature: string,
): boolean {
  try {
    const data =
      typeof message === "string" ? Buffer.from(message, "utf8") : message;
    return verify(null, data, publicKey, Buffer.from(signature, "base64url"));
  } catch {
    return false;
  }
}

export function buildDeviceHandshakePayload(input: {
  deviceId: string;
  nonce: string;
  serverFingerprint: string;
}): string {
  return `${input.deviceId}:${input.nonce}:${input.serverFingerprint}`;
}
