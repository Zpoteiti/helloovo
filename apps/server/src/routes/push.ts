import { and, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { ErrorCodes } from "@helloovo/shared";
import { db } from "../db/index.js";
import { pushSubscriptions } from "../db/schema.js";
import { assertSafeHttpsCredentialUrl } from "../lib/safe-fetch.js";
import { getVapidKeys, sendPushToUser } from "../notifications/web-push.js";
import { handleRouteError, parseJsonBody, requireUser } from "./helpers.js";

export const pushRoutes = new Hono();

const subscribeSchema = z.object({
  endpoint: z.string().url().max(2048),
  keys: z.object({
    p256dh: z.string().min(1).max(512),
    auth: z.string().min(1).max(512),
  }),
});

const unsubscribeSchema = z.object({
  endpoint: z.string().url().max(2048),
});

pushRoutes.get("/api/push/config", async (c) => {
  try {
    await requireUser(c);
    const keys = await getVapidKeys();
    return c.json({ enabled: true, publicKey: keys.publicKey });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

pushRoutes.post("/api/push/subscribe", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, subscribeSchema);
    await assertSafeHttpsCredentialUrl(body.endpoint, { requireHttps: true });
    const userAgent = c.req.header("user-agent")?.slice(0, 300) ?? null;
    await db
      .insert(pushSubscriptions)
      .values({
        userId: user.id,
        endpoint: body.endpoint,
        p256dh: body.keys.p256dh,
        auth: body.keys.auth,
        userAgent,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          userId: user.id,
          p256dh: body.keys.p256dh,
          auth: body.keys.auth,
          userAgent,
          updatedAt: new Date(),
        },
      });
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

pushRoutes.delete("/api/push/subscribe", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, unsubscribeSchema);
    if (!body.endpoint) {
      return c.json(
        { error: { code: ErrorCodes.VALIDATION_ERROR, message: "endpoint is required" } },
        400,
      );
    }
    await db
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, user.id),
          eq(pushSubscriptions.endpoint, body.endpoint),
        ),
      );
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

pushRoutes.post("/api/push/test", async (c) => {
  try {
    const user = await requireUser(c);
    const result = await sendPushToUser(user.id, {
      title: "helloovo",
      body: "Notifications are enabled on this device.",
      url: "/",
      tag: "ovo-test",
      kind: "test",
    });
    return c.json({ ok: true, ...result });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
