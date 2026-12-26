import { Hono } from "hono";
import { setCookie } from "hono/cookie";
import { and, eq, gt, isNull } from "drizzle-orm";
import { makeSignature } from "better-auth/crypto";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { auth } from "../auth/index.js";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { desktopAuthCodes, users } from "../db/schema.js";
import { generateToken, sha256Hex } from "../lib/crypto.js";
import {
  DESKTOP_AUTH_CODE_TTL_MS,
  PKCE_CHALLENGE_RE,
  PKCE_STATE_RE,
  PKCE_VERIFIER_RE,
  verifyPkceChallenge,
} from "../lib/desktop-auth.js";
import {
  errorResponse,
  handleRouteError,
  parseJsonBody,
  requireUser,
} from "./helpers.js";

export const desktopAuthRoutes = new Hono();

const authorizeSchema = z.object({
  codeChallenge: z.string().regex(PKCE_CHALLENGE_RE),
  state: z.string().regex(PKCE_STATE_RE),
  deviceName: z.string().trim().min(1).max(80).optional(),
});

const exchangeSchema = z.object({
  code: z.string().trim().min(20).max(200),
  codeVerifier: z.string().regex(PKCE_VERIFIER_RE),
});

function isAllowedBrowserOrigin(originHeader: string | undefined): boolean {
  if (!originHeader) return false;
  try {
    const allowed = new Set([
      new URL(config.publicBaseUrl).origin,
      new URL(config.desktopServerUrl).origin,
    ]);
    return allowed.has(new URL(originHeader).origin);
  } catch {
    return false;
  }
}

desktopAuthRoutes.post("/api/desktop-auth/authorize", async (c) => {
  try {
    if (!isAllowedBrowserOrigin(c.req.header("origin"))) {
      return errorResponse(c, 403, ErrorCodes.FORBIDDEN, "Invalid request origin");
    }
    const user = await requireUser(c);
    const body = await parseJsonBody(c, authorizeSchema);
    const code = generateToken(32);
    const expiresAt = new Date(Date.now() + DESKTOP_AUTH_CODE_TTL_MS);
    await db.insert(desktopAuthCodes).values({
      codeHash: sha256Hex(code),
      userId: user.id,
      codeChallenge: body.codeChallenge,
      deviceName: body.deviceName ?? null,
      expiresAt,
    });
    const redirectUrl = `helloovo://auth?code=${encodeURIComponent(code)}&state=${encodeURIComponent(body.state)}&server=${encodeURIComponent(config.publicBaseUrl)}`;
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    return c.json({
      code,
      expiresAt,
      redirectUrl,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

desktopAuthRoutes.post("/api/desktop-auth/exchange", async (c) => {
  try {
    c.header("Cache-Control", "no-store");
    c.header("Pragma", "no-cache");
    const body = await parseJsonBody(c, exchangeSchema);
    const now = new Date();
    const [consumed] = await db
      .update(desktopAuthCodes)
      .set({ usedAt: now })
      .where(
        and(
          eq(desktopAuthCodes.codeHash, sha256Hex(body.code)),
          isNull(desktopAuthCodes.usedAt),
          gt(desktopAuthCodes.expiresAt, now),
        ),
      )
      .returning({
        id: desktopAuthCodes.id,
        userId: desktopAuthCodes.userId,
        codeChallenge: desktopAuthCodes.codeChallenge,
      });
    if (!consumed || !verifyPkceChallenge(body.codeVerifier, consumed.codeChallenge)) {
      return errorResponse(
        c,
        401,
        ErrorCodes.UNAUTHORIZED,
        "Invalid or expired desktop authorization code",
      );
    }

    const [user] = await db
      .select({
        id: users.id,
        name: users.name,
        email: users.email,
      })
      .from(users)
      .where(eq(users.id, consumed.userId))
      .limit(1);
    if (!user) {
      return errorResponse(c, 401, ErrorCodes.UNAUTHORIZED, "User not found");
    }

    const authCtx = await auth.$context;
    const session = await authCtx.internalAdapter.createSession(user.id);
    if (!session) {
      return errorResponse(c, 500, ErrorCodes.INTERNAL_ERROR, "Failed to create session");
    }

    const signature = await makeSignature(session.token, authCtx.secret);
    const signedValue = `${session.token}.${signature}`;
    const cookieMeta = authCtx.authCookies.sessionToken;
    const maxAge = authCtx.sessionConfig.expiresIn;
    const secure = Boolean(cookieMeta.attributes.secure ?? config.isProduction);
    const path = cookieMeta.attributes.path ?? "/";

    setCookie(c, cookieMeta.name, signedValue, {
      httpOnly: true,
      secure,
      sameSite: "Lax",
      path,
      maxAge,
    });

    return c.json({
      ok: true,
      cookie: {
        name: cookieMeta.name,
        value: encodeURIComponent(signedValue),
        path,
        httpOnly: true,
        secure,
        sameSite: "lax" as const,
        maxAge,
      },
      user,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
