import { beforeEach, describe, expect, it, vi } from "vitest";
import { APIError } from "better-auth/api";

const mockState = vi.hoisted(() => ({
  sessionUser: { id: "user-1", email: "g@example.com", name: "Google User" } as
    | { id: string; email: string; name: string }
    | null,
  accounts: [] as Array<{ providerId: string; password: string | null }>,
  setPasswordCalls: [] as Array<{ newPassword: string }>,
  changePasswordCalls: [] as Array<{
    currentPassword: string;
    newPassword: string;
    revokeOtherSessions?: boolean;
  }>,
  setPasswordError: null as unknown,
  changePasswordError: null as unknown,
  changePasswordSetCookie: null as string | null,
}));

vi.mock("../src/auth/index.js", () => ({
  auth: {
    api: {
      getSession: vi.fn(async () =>
        mockState.sessionUser ? { user: mockState.sessionUser } : null,
      ),
      setPassword: vi.fn(async ({ body }: { body: { newPassword: string } }) => {
        if (mockState.setPasswordError) throw mockState.setPasswordError;
        mockState.setPasswordCalls.push(body);
        mockState.accounts.push({ providerId: "credential", password: "hashed-value" });
        return { status: true };
      }),
      changePassword: vi.fn(
        async ({
          body,
        }: {
          body: { currentPassword: string; newPassword: string; revokeOtherSessions?: boolean };
        }) => {
          if (mockState.changePasswordError) throw mockState.changePasswordError;
          mockState.changePasswordCalls.push(body);
          const headers = new Headers();
          if (mockState.changePasswordSetCookie) {
            headers.append("set-cookie", mockState.changePasswordSetCookie);
          }
          return { headers, response: { token: null, user: mockState.sessionUser } };
        },
      ),
    },
  },
}));

vi.mock("../src/routes/helpers.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../src/routes/helpers.js")>();
  return {
    ...original,
    requireUser: vi.fn(async () => {
      if (!mockState.sessionUser) {
        throw new original.ApiHttpError(401, "unauthorized", "Authentication required");
      }
      return mockState.sessionUser;
    }),
  };
});

vi.mock("../src/db/index.js", async () => {
  const { createSimpleSelectDb } = await import("./helpers/mock-db.js");
  return { db: createSimpleSelectDb(() => mockState.accounts) };
});

import { config } from "../src/config.js";
import { ApiHttpError } from "../src/routes/helpers.js";
import {
  ACCOUNT_MAX_PASSWORD_LENGTH,
  ACCOUNT_MIN_PASSWORD_LENGTH,
  isTrustedAccountMutationRequest,
  meRoutes,
} from "../src/routes/me.js";

describe("account password status & set/change endpoints", () => {
  const app = meRoutes;
  app.onError((err, c) => {
    if (err instanceof ApiHttpError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as never);
    }
    return c.json({ error: { code: "internal_error", message: "Internal error" } }, 500);
  });

  beforeEach(() => {
    mockState.sessionUser = { id: "user-1", email: "g@example.com", name: "Google User" };
    mockState.accounts = [{ providerId: "google", password: null }];
    mockState.setPasswordCalls = [];
    mockState.changePasswordCalls = [];
    mockState.setPasswordError = null;
    mockState.changePasswordError = null;
    mockState.changePasswordSetCookie = null;
  });

  it("reports password status without leaking hashes or tokens", async () => {
    const res1 = await app.request("/api/account/password-status");
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({
      hasPassword: false,
      providers: ["google"],
      minPasswordLength: ACCOUNT_MIN_PASSWORD_LENGTH,
      maxPasswordLength: ACCOUNT_MAX_PASSWORD_LENGTH,
    });

    mockState.accounts.push({ providerId: "credential", password: "super-secret-hash" });
    const res2 = await app.request("/api/account/password-status");
    expect(res2.status).toBe(200);
    const bodyText = await res2.text();
    expect(bodyText).not.toContain("super-secret-hash");
    expect(JSON.parse(bodyText)).toEqual({
      hasPassword: true,
      providers: ["google", "credential"],
      minPasswordLength: ACCOUNT_MIN_PASSWORD_LENGTH,
      maxPasswordLength: ACCOUNT_MAX_PASSWORD_LENGTH,
    });
  });

  it("allows Google-only users to set a password via better-auth setPassword", async () => {
    const trustedOrigin = new URL(config.publicBaseUrl).origin;
    const res = await app.request("/api/account/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: trustedOrigin,
      },
      body: JSON.stringify({ newPassword: "correct-horse-battery" }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      action: "set",
      hasPassword: true,
    });
    expect(mockState.setPasswordCalls).toEqual([{ newPassword: "correct-horse-battery" }]);
    expect(mockState.changePasswordCalls).toHaveLength(0);
  });

  it("prevents overwriting an existing password without currentPassword and handles changePassword", async () => {
    mockState.accounts = [
      { providerId: "google", password: null },
      { providerId: "credential", password: "existing-password-hash" },
    ];

    const missingCurrent = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "brand-new-password-1" }),
    });
    expect(missingCurrent.status).toBe(400);
    expect(await missingCurrent.json()).toMatchObject({
      error: { code: "validation_error" },
    });
    expect(mockState.setPasswordCalls).toHaveLength(0);
    expect(mockState.changePasswordCalls).toHaveLength(0);

    // Wrong current password maps INVALID_PASSWORD -> 400 invalid_password.
    mockState.changePasswordError = new APIError("BAD_REQUEST", {
      code: "INVALID_PASSWORD",
      message: "Invalid password",
    });
    const wrongCurrent = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        currentPassword: "wrong-password",
        newPassword: "brand-new-password-1",
      }),
    });
    expect(wrongCurrent.status).toBe(400);
    expect(await wrongCurrent.json()).toMatchObject({
      error: { code: "invalid_password" },
    });

    // Valid password change forwards Set-Cookie when revoking other sessions.
    mockState.changePasswordError = null;
    mockState.changePasswordSetCookie = "better-auth.session_token=new; Path=/; HttpOnly";
    const okChange = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        currentPassword: "old-password-123",
        newPassword: "brand-new-password-1",
        revokeOtherSessions: true,
      }),
    });
    expect(okChange.status).toBe(200);
    expect(await okChange.json()).toEqual({
      ok: true,
      action: "changed",
      hasPassword: true,
    });
    expect(okChange.headers.get("set-cookie")).toContain("better-auth.session_token=new");
    expect(mockState.changePasswordCalls).toEqual([
      {
        currentPassword: "old-password-123",
        newPassword: "brand-new-password-1",
        revokeOtherSessions: true,
      },
    ]);
  });

  it("maps PASSWORD_ALREADY_SET race to 409 conflict", async () => {
    mockState.setPasswordError = new APIError("BAD_REQUEST", {
      code: "PASSWORD_ALREADY_SET",
      message: "User already has a password",
    });
    const res = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "valid-password-123" }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "conflict" } });
  });

  it("rejects weak, oversized, unauthenticated, and cross-origin requests", async () => {
    const tooShort = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "short" }),
    });
    expect(tooShort.status).toBe(400);

    const empty = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "" }),
    });
    expect(empty.status).toBe(400);

    const tooLong = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "a".repeat(ACCOUNT_MAX_PASSWORD_LENGTH + 1) }),
    });
    expect(tooLong.status).toBe(400);

    expect(
      isTrustedAccountMutationRequest(new Headers({ origin: "https://evil.example" })),
    ).toBe(false);
    expect(
      isTrustedAccountMutationRequest(new Headers({ "sec-fetch-site": "cross-site" })),
    ).toBe(false);
    expect(
      isTrustedAccountMutationRequest(
        new Headers({ origin: new URL(config.publicBaseUrl).origin }),
      ),
    ).toBe(true);

    const csrfRes = await app.request("/api/account/password", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://evil.example",
      },
      body: JSON.stringify({ newPassword: "valid-password-123" }),
    });
    expect(csrfRes.status).toBe(403);

    mockState.sessionUser = null;
    const unauthStatus = await app.request("/api/account/password-status");
    expect(unauthStatus.status).toBe(401);
    const unauthSet = await app.request("/api/account/password", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ newPassword: "valid-password-123" }),
    });
    expect(unauthSet.status).toBe(401);
  });
});
