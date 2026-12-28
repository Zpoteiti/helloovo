import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPkcePair, discoverOAuthMetadata } from "../src/mcp/oauth.js";
import { SsrfBlockedError } from "../src/lib/safe-fetch.js";

describe("MCP OAuth 2.1 + PKCE", () => {
  it("generates a valid S256 PKCE verifier/challenge pair", () => {
    const { codeVerifier, codeChallenge } = createPkcePair();
    expect(codeVerifier.length).toBeGreaterThanOrEqual(43);
    const expected = createHash("sha256").update(codeVerifier).digest("base64url");
    expect(codeChallenge).toBe(expected);
  });

  it("discovers RFC 9728 + RFC 8414 metadata via SSRF-safe fetcher", async () => {
    const calls: string[] = [];
    const meta = await discoverOAuthMetadata(
      "https://mcp.example.com/sse",
      async (url) => {
        const s = String(url);
        calls.push(s);
        if (s.includes("oauth-protected-resource")) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              authorization_servers: ["https://auth.example.com"],
            }),
            text: async () => "",
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            authorization_endpoint: "https://auth.example.com/authorize",
            token_endpoint: "https://auth.example.com/token",
            registration_endpoint: "https://auth.example.com/register",
            scopes_supported: ["read", "write"],
          }),
          text: async () => "",
        };
      },
      async () => [{ address: "93.184.216.34", family: 4 }],
    );
    expect(calls).toEqual([
      "https://mcp.example.com/.well-known/oauth-protected-resource",
      "https://auth.example.com/.well-known/oauth-authorization-server",
    ]);
    expect(meta.authorizationEndpoint).toBe("https://auth.example.com/authorize");
    expect(meta.tokenEndpoint).toBe("https://auth.example.com/token");
    expect(meta.registrationEndpoint).toBe("https://auth.example.com/register");
    expect(meta.scopesSupported).toEqual(["read", "write"]);
  });

  it("blocks private IPs and non-HTTPS metadata endpoints", async () => {
    await expect(
      discoverOAuthMetadata(
        "http://mcp.example.com/mcp",
        async () => ({ ok: false, status: 404, json: async () => ({}), text: async () => "" }),
        async () => [{ address: "93.184.216.34", family: 4 }],
      ),
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      discoverOAuthMetadata(
        "https://mcp.example.com/mcp",
        async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            authorization_endpoint: "https://evil.example.com/auth",
            token_endpoint: "http://evil.example.com/token",
          }),
          text: async () => "",
        }),
        async () => [{ address: "93.184.216.34", family: 4 }],
      ),
    ).rejects.toThrow(SsrfBlockedError);
  });
});
