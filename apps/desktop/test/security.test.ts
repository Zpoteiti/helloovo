import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  HandshakeVerificationError,
  isSecurityError,
  verifyServerHandshake,
} from "@helloovo/daemon/security";
import { buildSecurityAlertHtml } from "../src/main/security";
import { emptyConfigStore, getProfile, upsertServerProfile } from "../src/main/config-store";

function makeKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ format: "der", type: "spki" });
  const pem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const fingerprint = createHash("sha256").update(der).digest("hex");
  return { publicKey, privateKey, pem, fingerprint };
}

function makeAck(
  keys: ReturnType<typeof makeKeys>,
  nonce: string,
  deviceId = "dev-1",
  signer = keys,
) {
  const payload = `${deviceId}:${nonce}:${keys.fingerprint}`;
  return {
    deviceId,
    serverPublicKey: keys.pem,
    serverFingerprint: keys.fingerprint,
    serverSignature: sign(null, Buffer.from(payload, "utf8"), signer.privateKey).toString("base64url"),
    nonce,
  };
}

describe("TOFU Ed25519 handshake verification", () => {
  it("pins on first contact and verifies reconnects with fresh nonces", () => {
    const keys = makeKeys();
    const first = verifyServerHandshake(makeAck(keys, "nonce-1"), null, "nonce-1");
    expect(first.fingerprint).toBe(keys.fingerprint);
    const reconnect = verifyServerHandshake(makeAck(keys, "nonce-2"), first.fingerprint, "nonce-2");
    expect(reconnect.fingerprint).toBe(keys.fingerprint);
  });

  it("aborts on a changed server key and never overwrites the stored pin", () => {
    const original = makeKeys();
    const attacker = makeKeys();
    let store = emptyConfigStore();
    store = upsertServerProfile(store, {
      serverUrl: "https://helloovo.com",
      deviceId: "dev-1",
      deviceToken: "tok",
      deviceName: "laptop",
      serverFingerprint: original.fingerprint,
    });
    const pinned = getProfile(store, "https://helloovo.com")?.serverFingerprint ?? null;

    let caught: unknown;
    try {
      verifyServerHandshake(makeAck(attacker, "nonce-3"), pinned, "nonce-3");
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(HandshakeVerificationError);
    expect((caught as HandshakeVerificationError).code).toBe("server_fingerprint_mismatch");
    expect((caught as HandshakeVerificationError).presentedFingerprint).toBe(attacker.fingerprint);
    expect((caught as HandshakeVerificationError).pinnedFingerprint).toBe(original.fingerprint);
    expect(isSecurityError(caught)).toBe(true);

    // Stored pin stays exactly as it was — auto-trust never happens.
    expect(getProfile(store, "https://helloovo.com")?.serverFingerprint).toBe(original.fingerprint);
    expect(getProfile(store, "https://helloovo.com")?.serverFingerprint).not.toBe(attacker.fingerprint);
  });

  it("rejects forged signatures and nonce mismatches", () => {
    const keys = makeKeys();
    const other = makeKeys();
    const forged = {
      ...makeAck(keys, "nonce-4"),
      serverSignature: Buffer.alloc(64).toString("base64url"),
    };
    expect(() => verifyServerHandshake(forged, null, "nonce-4")).toThrow(HandshakeVerificationError);
    try {
      verifyServerHandshake(forged, null, "nonce-4");
    } catch (error) {
      expect((error as HandshakeVerificationError).code).toBe("invalid_server_signature");
    }

    const signedByWrongKey = makeAck(keys, "nonce-5", "dev-1", other);
    expect(() => verifyServerHandshake(signedByWrongKey, null, "nonce-5")).toThrow(
      HandshakeVerificationError,
    );

    const ack = makeAck(keys, "nonce-6");
    try {
      verifyServerHandshake(ack, null, "expected-other-nonce");
    } catch (error) {
      expect((error as HandshakeVerificationError).code).toBe("invalid_server_nonce");
    }
  });
});

describe("red security alert dialog", () => {
  it("shows full host, pinned/presented fingerprints, and red styling", () => {
    const html = buildSecurityAlertHtml({
      code: "server_fingerprint_mismatch",
      message: "Server fingerprint does not match pinned fingerprint",
      serverUrl: "https://helloovo.com",
      host: "helloovo.com",
      pinnedFingerprint: "aaaa1111",
      presentedFingerprint: "bbbb2222",
    });
    expect(html).toContain("Security alert");
    expect(html).toContain("#ef4444");
    expect(html).toContain("#450a0a");
    expect(html).toContain("helloovo.com");
    expect(html).toContain("aaaa1111");
    expect(html).toContain("bbbb2222");
    expect(html).toContain("did NOT trust the new key");
    expect(html).toContain("Content-Security-Policy");
  });

  it("escapes hostile message content", () => {
    const html = buildSecurityAlertHtml({
      code: "invalid_server_signature",
      message: '<script>alert("x")</script>',
      serverUrl: "https://helloovo.com",
      host: "helloovo.com",
    });
    expect(html).not.toContain("<script>alert");
    expect(html).toContain("&lt;script&gt;");
  });
});
