import { describe, expect, it } from "vitest";
import {
  DecryptionError,
  buildDeviceHandshakePayload,
  decryptAtRest,
  encryptAtRest,
  exportPrivateKeyPem,
  fingerprintPublicKey,
  generateEd25519Keypair,
  hmacSign,
  hmacVerify,
  importPrivateKeyPem,
  publicKeyFromPrivate,
  sha256Hex,
  signApprovalPayload,
  signWithPrivateKey,
  verifyApprovalSignature,
  verifyWithPublicKey,
} from "../src/lib/crypto.js";

const KEY_HEX = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("crypto", () => {
  it("AES-256-GCM encrypt/decrypt round-trip and tamper detection", () => {
    const plaintext = "sk-secret-api-key-123";
    const encrypted = encryptAtRest(plaintext, KEY_HEX);
    expect(encrypted).not.toContain(plaintext);
    expect(encrypted.startsWith("ovo1.")).toBe(true);
    expect(decryptAtRest(encrypted, KEY_HEX)).toBe(plaintext);

    const encryptedAgain = encryptAtRest(plaintext, KEY_HEX);
    expect(encryptedAgain).not.toBe(encrypted);

    const parts = encrypted.split(".");
    parts[3] = `${parts[3]!.slice(0, -2)}AA`;
    expect(() => decryptAtRest(parts.join("."), KEY_HEX)).toThrow(DecryptionError);
  });

  it("SHA-256 hashes tokens deterministically", () => {
    expect(sha256Hex("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });

  it("HMAC-SHA256 signs and verifies, rejecting tampering", () => {
    const signature = hmacSign("payload", "super-secret");
    expect(hmacVerify("payload", signature, "super-secret")).toBe(true);
    expect(hmacVerify("payload-tampered", signature, "super-secret")).toBe(false);
    expect(hmacVerify("payload", signature, "wrong-secret")).toBe(false);

    const approvalSig = signApprovalPayload("run:call:user:expiry", "secret");
    expect(verifyApprovalSignature("run:call:user:expiry", approvalSig, "secret")).toBe(true);
    expect(verifyApprovalSignature("run:call:other:expiry", approvalSig, "secret")).toBe(false);
  });

  it("Ed25519 keypair fingerprint, PEM round-trip, sign/verify", () => {
    const pair = generateEd25519Keypair();
    const fingerprint = fingerprintPublicKey(pair.publicKey);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(fingerprintPublicKey(publicKeyFromPrivate(pair.privateKey))).toBe(fingerprint);

    const pem = exportPrivateKeyPem(pair.privateKey);
    const imported = importPrivateKeyPem(pem);
    expect(fingerprintPublicKey(publicKeyFromPrivate(imported))).toBe(fingerprint);

    const payload = buildDeviceHandshakePayload({
      deviceId: "dev-1",
      nonce: "nonce-1",
      serverFingerprint: fingerprint,
    });
    const signature = signWithPrivateKey(imported, payload);
    expect(verifyWithPublicKey(pair.publicKey, payload, signature)).toBe(true);
    expect(verifyWithPublicKey(pair.publicKey, `${payload}-tampered`, signature)).toBe(false);

    const other = generateEd25519Keypair();
    expect(verifyWithPublicKey(other.publicKey, payload, signature)).toBe(false);
  });
});
