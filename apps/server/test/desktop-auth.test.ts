import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  computePkceChallenge,
  verifyPkceChallenge,
} from "../src/lib/desktop-auth.js";

describe("desktop PKCE auth helpers", () => {
  it("verifies a matching S256 code verifier and challenge", () => {
    const verifier = randomBytes(32).toString("base64url");
    const challenge = computePkceChallenge(verifier);
    expect(verifyPkceChallenge(verifier, challenge)).toBe(true);
  });

  it("rejects mismatched verifiers and malformed inputs", () => {
    const verifier = randomBytes(32).toString("base64url");
    const wrong = randomBytes(32).toString("base64url");
    const challenge = computePkceChallenge(verifier);
    expect(verifyPkceChallenge(wrong, challenge)).toBe(false);
    expect(verifyPkceChallenge("too-short", challenge)).toBe(false);
    expect(verifyPkceChallenge(verifier, "bad")).toBe(false);
  });
});
