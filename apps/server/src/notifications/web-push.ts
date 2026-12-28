import * as webpush from "web-push";
import { eq } from "drizzle-orm";
import { config } from "../config.js";
import { db } from "../db/index.js";
import { pushSubscriptions, serverMetadata } from "../db/schema.js";

const VAPID_METADATA_KEY = "web_push_vapid";

export interface WebPushPayload {
  title: string;
  body: string;
  url: string;
  tag?: string;
  kind?: "approval" | "message" | "test";
  approvalId?: string;
  conversationId?: string;
  requireInteraction?: boolean;
}

interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let cachedVapid: VapidKeys | null = null;
let vapidPromise: Promise<VapidKeys> | null = null;

export function buildApprovalDeepLink(conversationId: string, approvalId: string): string {
  const base = config.publicBaseUrl.replace(/\/+$/, "");
  return `${base}/c/${encodeURIComponent(conversationId)}?approval=${encodeURIComponent(approvalId)}`;
}

export function buildConversationDeepLink(conversationId: string): string {
  const base = config.publicBaseUrl.replace(/\/+$/, "");
  return `${base}/c/${encodeURIComponent(conversationId)}`;
}

function defaultVapidSubject(): string {
  if (process.env.VAPID_SUBJECT?.trim()) return process.env.VAPID_SUBJECT.trim();
  const origin = new URL(config.publicBaseUrl).hostname;
  return origin.includes(".") ? `mailto:noreply@${origin}` : "mailto:admin@helloovo.local";
}

export async function getVapidKeys(): Promise<VapidKeys> {
  if (cachedVapid) return cachedVapid;
  if (vapidPromise) return vapidPromise;
  vapidPromise = (async () => {
    const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
    const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
    const subject = defaultVapidSubject();
    if (envPub && envPriv) {
      cachedVapid = { publicKey: envPub, privateKey: envPriv, subject };
      return cachedVapid;
    }
    const [existing] = await db
      .select()
      .from(serverMetadata)
      .where(eq(serverMetadata.key, VAPID_METADATA_KEY))
      .limit(1);
    const val = existing?.valueJson as Partial<VapidKeys> | undefined;
    if (val?.publicKey && val?.privateKey) {
      cachedVapid = {
        publicKey: val.publicKey,
        privateKey: val.privateKey,
        subject: val.subject || subject,
      };
      return cachedVapid;
    }
    const generated = webpush.generateVAPIDKeys();
    const record: VapidKeys = {
      publicKey: generated.publicKey,
      privateKey: generated.privateKey,
      subject,
    };
    await db
      .insert(serverMetadata)
      .values({ key: VAPID_METADATA_KEY, valueJson: record })
      .onConflictDoNothing();
    const [reloaded] = await db
      .select()
      .from(serverMetadata)
      .where(eq(serverMetadata.key, VAPID_METADATA_KEY))
      .limit(1);
    const stored = reloaded?.valueJson as Partial<VapidKeys> | undefined;
    cachedVapid =
      stored?.publicKey && stored?.privateKey
        ? {
            publicKey: stored.publicKey,
            privateKey: stored.privateKey,
            subject: stored.subject || subject,
          }
        : record;
    return cachedVapid;
  })().finally(() => {
    vapidPromise = null;
  });
  return vapidPromise;
}

export interface SendPushDeps {
  sendNotification?: (
    subscription: webpush.PushSubscription,
    payload: string,
    options?: webpush.RequestOptions,
  ) => Promise<unknown>;
  loadSubscriptions?: (userId: string) => Promise<Array<typeof pushSubscriptions.$inferSelect>>;
  deleteSubscription?: (id: string) => Promise<void>;
  getKeys?: () => Promise<VapidKeys>;
}

export async function sendPushToUser(
  userId: string,
  payload: WebPushPayload,
  deps: SendPushDeps = {},
): Promise<{ sent: number; pruned: number }> {
  let sent = 0;
  let pruned = 0;
  try {
    const subs = deps.loadSubscriptions
      ? await deps.loadSubscriptions(userId)
      : await db
          .select()
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, userId));
    if (subs.length === 0) return { sent: 0, pruned: 0 };
    const keys = deps.getKeys ? await deps.getKeys() : await getVapidKeys();
    const sender = deps.sendNotification ?? webpush.sendNotification;
    const encoded = JSON.stringify(payload);
    await Promise.all(
      subs.map(async (sub) => {
        try {
          await sender(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            encoded,
            {
              vapidDetails: {
                subject: keys.subject,
                publicKey: keys.publicKey,
                privateKey: keys.privateKey,
              },
              TTL: payload.kind === "approval" ? 600 : 3600,
              urgency: payload.kind === "approval" ? "high" : "normal",
            },
          );
          sent += 1;
        } catch (err) {
          const status = (err as { statusCode?: number })?.statusCode;
          if (status === 404 || status === 410) {
            pruned += 1;
            if (deps.deleteSubscription) {
              await deps.deleteSubscription(sub.id).catch(() => undefined);
            } else {
              await db
                .delete(pushSubscriptions)
                .where(eq(pushSubscriptions.id, sub.id))
                .catch(() => undefined);
            }
          }
        }
      }),
    );
  } catch (err) {
    console.warn("[web-push] dispatch skipped", err instanceof Error ? err.message : String(err));
  }
  return { sent, pruned };
}
