import { describe, expect, it } from "vitest";
import {
  DESKTOP_AUTH_PENDING_TTL_MS,
  createPkceRequest,
  validatePendingPkceCallback,
} from "../src/main/desktop-auth";
import { parseAuthDeepLink } from "../src/main/server-url";

describe("desktop browser PKCE sign-in", () => {
  it("creates a valid PKCE authorize request and verifies matching callback", () => {
    const req = createPkceRequest("https://dev.helloovo.com", 1000);
    expect(req.authorizeUrl).toContain("https://dev.helloovo.com/desktop-auth?");
    expect(req.authorizeUrl).toContain(`challenge=${encodeURIComponent(req.codeChallenge)}`);
    expect(req.authorizeUrl).toContain(`state=${encodeURIComponent(req.state)}`);

    const ok = validatePendingPkceCallback(
      req,
      { serverUrl: "https://dev.helloovo.com", state: req.state },
      2000,
    );
    expect(ok.ok).toBe(true);
  });

  it("rejects missing, expired, cross-origin, or state-mismatched callbacks", () => {
    const req = createPkceRequest("https://dev.helloovo.com", 1000);
    expect(
      validatePendingPkceCallback(null, { serverUrl: "https://dev.helloovo.com", state: req.state }, 2000).ok,
    ).toBe(false);
    expect(
      validatePendingPkceCallback(
        req,
        { serverUrl: "https://dev.helloovo.com", state: req.state },
        1000 + DESKTOP_AUTH_PENDING_TTL_MS + 1,
      ).ok,
    ).toBe(false);
    expect(
      validatePendingPkceCallback(
        req,
        { serverUrl: "https://evil.example", state: req.state },
        2000,
      ).ok,
    ).toBe(false);
    expect(
      validatePendingPkceCallback(
        req,
        { serverUrl: "https://dev.helloovo.com", state: "wrong-state-value-123456" },
        2000,
      ).ok,
    ).toBe(false);
  });

  it("parses helloovo://auth deep links strictly", () => {
    const code = "a".repeat(32);
    const state = "b".repeat(24);
    const valid = parseAuthDeepLink(
      `helloovo://auth?server=${encodeURIComponent("https://dev.helloovo.com")}&code=${code}&state=${state}`,
    );
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.serverUrl).toBe("https://dev.helloovo.com");
      expect(valid.code).toBe(code);
      expect(valid.state).toBe(state);
    }

    // Duplicate params, plain http non-loopback, wrong action, short code all rejected
    expect(
      parseAuthDeepLink(
        `helloovo://auth?server=https://dev.helloovo.com&server=https://evil.example&code=${code}&state=${state}`,
      ).ok,
    ).toBe(false);
    expect(
      parseAuthDeepLink(`helloovo://auth?server=http://dev.helloovo.com&code=${code}&state=${state}`).ok,
    ).toBe(false);
    expect(
      parseAuthDeepLink(`helloovo://pair?server=https://dev.helloovo.com&code=${code}&state=${state}`).ok,
    ).toBe(false);
    expect(
      parseAuthDeepLink(`helloovo://auth?server=https://dev.helloovo.com&code=short&state=${state}`).ok,
    ).toBe(false);
  });
});
