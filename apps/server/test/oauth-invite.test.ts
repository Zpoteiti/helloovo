import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { config } from "../src/config.js";
import {
  OAUTH_INVITE_COOKIE,
  authSecurityMiddleware,
  signOAuthInviteCookie,
  verifyOAuthInviteCookie,
} from "../src/auth/middleware.js";

describe("OAuth invite-code gate", () => {
  const originalInvite = config.signupInviteCode;

  afterEach(() => {
    config.signupInviteCode = originalInvite;
  });

  it("issues and verifies signed HttpOnly invite cookies and rejects tampering", () => {
    config.signupInviteCode = "SECRET-INVITE-123";
    const sig = signOAuthInviteCookie("SECRET-INVITE-123");
    expect(verifyOAuthInviteCookie(`${OAUTH_INVITE_COOKIE}=${encodeURIComponent(sig)}`)).toBe(true);
    expect(verifyOAuthInviteCookie(`${OAUTH_INVITE_COOKIE}=${encodeURIComponent(sig + "x")}`)).toBe(false);
    expect(verifyOAuthInviteCookie("")).toBe(false);
    expect(verifyOAuthInviteCookie(null)).toBe(false);

    // Changing configured invite code invalidates previously signed cookies.
    config.signupInviteCode = "ROTATED-INVITE-456";
    expect(verifyOAuthInviteCookie(`${OAUTH_INVITE_COOKIE}=${encodeURIComponent(sig)}`)).toBe(false);
  });

  it("handles POST /api/auth/sign-in/social with valid, invalid, or omitted invite code", async () => {
    config.signupInviteCode = "INVITE-OK";
    const app = new Hono();
    app.use("/api/auth/*", authSecurityMiddleware);
    app.all("/api/auth/*", () => new Response(JSON.stringify({ url: "https://accounts.google.com/o/oauth2/auth" }), {
      headers: { "content-type": "application/json" },
    }));

    // Wrong code -> 403 immediately before redirect
    const badRes = await app.request("http://localhost/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", inviteCode: "WRONG" }),
    });
    expect(badRes.status).toBe(403);

    // Valid code -> sets HttpOnly cookie (even on raw Response!)
    const okRes = await app.request("http://localhost/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google", inviteCode: "INVITE-OK" }),
    });
    expect(okRes.status).toBe(200);
    const setCookie = okRes.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${OAUTH_INVITE_COOKIE}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(verifyOAuthInviteCookie(setCookie.split(";")[0])).toBe(true);

    // Omitted code -> allowed through (for existing users) and clears stale cookie
    const existingRes = await app.request("http://localhost/api/auth/sign-in/social", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "google" }),
    });
    expect(existingRes.status).toBe(200);
    expect(existingRes.headers.get("set-cookie") ?? "").toContain("Max-Age=0");

    // Callback clears cookie after handling
    const cbRes = await app.request("http://localhost/api/auth/callback/google?code=abc");
    expect(cbRes.status).toBe(200);
    expect(cbRes.headers.get("set-cookie") ?? "").toContain("Max-Age=0");
  });
});
