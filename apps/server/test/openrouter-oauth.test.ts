import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildOpenRouterPkceAuthorizeUrl } from "../src/routes/models.js";

describe("OpenRouter OAuth PKCE", () => {
  it("builds a valid S256 authorization URL with callback_url and state", () => {
    const codeVerifier = "a".repeat(64);
    const expectedChallenge = createHash("sha256")
      .update(codeVerifier)
      .digest("base64url");
    const url = new URL(
      buildOpenRouterPkceAuthorizeUrl({
        callbackUrl: "https://dev.helloovo.com/api/models/openrouter/callback",
        codeVerifier,
        state: "state-xyz",
      }),
    );
    expect(url.origin).toBe("https://openrouter.ai");
    expect(url.pathname).toBe("/auth");
    expect(url.searchParams.get("callback_url")).toBe(
      "https://dev.helloovo.com/api/models/openrouter/callback",
    );
    expect(url.searchParams.get("code_challenge")).toBe(expectedChallenge);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("state")).toBe("state-xyz");
  });
});
