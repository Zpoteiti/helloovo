import { and, eq, inArray, lt, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { db, type DbSession } from "../db/index.js";
import {
  agentRuns, channelConnections, channelConversationBindings, channelIdentities,
  channelInbox as inbox, conversations, members, type AgentRun,
} from "../db/schema.js";
import { publishJson, subscribeJson } from "../infra/redis.js";
import { DecryptionError, decryptAtRest, encryptAtRest, sha256Hex } from "../lib/crypto.js";
import { decryptConnectionCredentials } from "./adapters/wechat-ilink.js";
import { isGroupChannelConversation, sanitizeImOutbound } from "./formatting.js";
import {
  getString, hasRequiredCredentials, isChannelKind, requiredCredentialsForKind,
  type ChannelConnectionLike, type ChannelInboundEvent,
} from "./types.js";

type Receipt = typeof inbox.$inferSelect;
type Origin = Pick<AgentRun, "sourceRef" | "userId" | "conversationId">;
type Credentials = Record<string, unknown>;
type Envelope = { event: ChannelInboundEvent; authority: string };
const wakeChannel = "ovo:channels:inbox";
const active: Receipt["status"][] = ["queued", "dispatching", "running", "reply", "sending"];
const scrub = { encryptedEvent: null, encryptedReply: null };
const hash = (parts: unknown[]) => sha256Hex(JSON.stringify(parts));

/** Stable transport identity. Slack also attaches envelope IDs to ordinary messages. */
export function receiptKey(connectionId: string, event: ChannelInboundEvent) {
  const lane = hash([connectionId, event.kind, event.externalChatId]);
  const interaction = event.callbackData !== undefined;
  const message = interaction ? event.callbackQueryId : event.platformMessageId;
  if (!event.externalChatId || !event.externalUserId || !message) return null;
  return { id: hash([lane, interaction, message]), lane };
}

function account(connection: ChannelConnectionLike, credentials: Credentials) {
  return hash([connection.id, connection.channelType, connection.orgId, connection.userId,
    ...requiredCredentialsForKind(connection.channelType).map(key => getString(credentials, key)),
    getString(credentials, "ilink_user_id"), getString(credentials, "ilink_bot_id")]);
}

async function target(database: DbSession, id: string) {
  const [row] = await database.select().from(channelConnections).where(eq(channelConnections.id, id));
  if (!row || row.configJson.enabled === false || !isChannelKind(row.channelType)) return null;
  const credentials = decryptConnectionCredentials(row.encryptedCredentials);
  if (!hasRequiredCredentials(row.channelType, credentials)) return null;
  return { connection: { ...row, channelType: row.channelType }, credentials };
}

export function matchesPersonalWechat(
  owner: string | null, credentials: Credentials, sender: string,
  identity?: { userId: string | null; metadataJson: Record<string, unknown> },
) {
  const paired = getString(credentials, "ilink_user_id");
  if (!owner || !sender || (identity?.userId && identity.userId !== owner)) return false;
  return paired ? paired === sender
    : identity?.userId === owner && identity.metadataJson.linkedVia === "bind_token";
}

/** Bind a receipt to the current account, exact sender and membership incarnation.
 * A user linking later cannot authorize a command sent before linking. */
async function resolveActor(
  database: DbSession, connection: ChannelConnectionLike, credentials: Credentials,
  event: ChannelInboundEvent, receiving = false,
) {
  const { externalUserId: sender } = event;
  const personal = !connection.orgId && connection.channelType === "wechat_ilink";
  const [identity] = await database.select().from(channelIdentities).where(and(
    eq(channelIdentities.channelConnectionId, connection.id), eq(channelIdentities.platformUserId, sender)));
  const linked = identity?.userId;
  const [member] = linked && connection.orgId ? await database.select({ id: members.id }).from(members)
    .where(and(eq(members.userId, linked), eq(members.organizationId, connection.orgId))).limit(1) : [];
  const paired = personal && !event.isGroup && sender === event.externalChatId
    && matchesPersonalWechat(connection.userId, credentials, sender, identity);
  const userId = paired ? connection.userId : member ? linked! : null;
  if (receiving && paired && !linked) {
    await database.insert(channelIdentities).values({
      channelConnectionId: connection.id, platformUserId: sender, displayName: event.displayName.slice(0, 200),
      userId, metadataJson: { linkedVia: "qr" },
    }).onConflictDoUpdate({
      target: [channelIdentities.channelConnectionId, channelIdentities.platformUserId],
      set: { userId, metadataJson: { linkedVia: "qr" }, updatedAt: new Date() },
      setWhere: sql`${channelIdentities.userId} is null`,
    });
  }
  const authority = hash([account(connection, credentials), userId, member?.id,
    paired ? null : [identity?.id, identity?.userId, identity?.metadataJson.linkedAt]]);
  return { userId, authority };
}

async function authorize(database: DbSession, row: Receipt) {
  if (!row.encryptedEvent) return null;
  const envelope = JSON.parse(decryptAtRest(row.encryptedEvent)) as Envelope | null;
  if (!envelope?.event || typeof envelope.authority !== "string") return null;
  const { event, authority } = envelope;
  const live = await target(database, row.connectionId);
  if (!live || event.kind !== live.connection.channelType || receiptKey(row.connectionId, event)?.id !== row.id) return null;
  const actor = await resolveActor(database, live.connection, live.credentials, event);
  if (actor.userId !== row.userId || actor.authority !== authority) return null;
  if (row.conversationId) {
    const [bound] = await database.select({ conversation: conversations, binding: channelConversationBindings }).from(channelConversationBindings)
      .innerJoin(conversations, eq(channelConversationBindings.conversationId, conversations.id))
      .where(and(eq(channelConversationBindings.conversationId, row.conversationId),
        eq(channelConversationBindings.channelConnectionId, row.connectionId),
        eq(channelConversationBindings.platformConversationId, event.externalChatId)));
    if (!bound || bound.binding.orgId !== live.connection.orgId || bound.binding.channelType !== event.kind ||
        bound.conversation.kind !== "channel_mirror" || isGroupChannelConversation(bound.conversation) !== event.isGroup
      || (!event.isGroup && bound.conversation.ownerUserId !== actor.userId)) return null;
  }
  return { ...live, event };
}

export async function isChannelMemberAuthorized(
  conversationId: string, userId: string, expected?: { connectionId: string; chatId: string },
) {
  const [bound] = await db.select({ binding: channelConversationBindings, conversation: conversations })
    .from(channelConversationBindings).innerJoin(conversations, eq(conversations.id, channelConversationBindings.conversationId))
    .where(eq(channelConversationBindings.conversationId, conversationId));
  if (!bound || bound.conversation.kind !== "channel_mirror") return false;
  const { binding, conversation } = bound;
  if (expected && (binding.channelConnectionId !== expected.connectionId || binding.platformConversationId !== expected.chatId)) return false;
  const group = isGroupChannelConversation(conversation);
  if (!group && userId !== conversation.ownerUserId) return false;
  const live = await target(db, binding.channelConnectionId);
  if (!live || binding.channelType !== live.connection.channelType || binding.orgId !== live.connection.orgId) return false;
  const identities = await db.select().from(channelIdentities).where(and(
    eq(channelIdentities.userId, userId), eq(channelIdentities.channelConnectionId, binding.channelConnectionId)));
  if (live.connection.orgId) {
    if (!identities.length) return false;
    if (group) {
      // A DM link or activity in another group of the same bot is insufficient.
      // Require recent evidence of this caller speaking to this exact audience.
      const [seen] = await db.select({ id: inbox.id }).from(inbox).where(and(
        eq(inbox.connectionId, binding.channelConnectionId), eq(inbox.conversationId, conversationId),
        eq(inbox.lane, hash([binding.channelConnectionId, binding.channelType, binding.platformConversationId])),
        eq(inbox.userId, userId), inArray(inbox.status, ["dispatching", "running", "reply", "sending", "done"]),
        sql`${inbox.createdAt} > now() - interval '30 days'`,
      )).limit(1);
      if (!seen) return false;
    }
    const [member] = await db.select({ id: members.id }).from(members).where(and(
      eq(members.userId, userId), eq(members.organizationId, live.connection.orgId))).limit(1);
    return Boolean(member);
  }
  const sender = binding.platformConversationId;
  return !group && userId === live.connection.userId && live.connection.channelType === "wechat_ilink"
    && matchesPersonalWechat(userId, live.credentials, sender, identities.find(i => i.platformUserId === sender));
}

function originMatches(run: Origin) {
  return and(eq(inbox.id, run.sourceRef!.slice("channel:".length)), eq(inbox.userId, run.userId),
    eq(inbox.conversationId, run.conversationId), inArray(inbox.status, ["dispatching", "running"]));
}

export async function isChannelRunAuthorized(run: Origin) {
  if (!run.sourceRef?.startsWith("channel:")) return true;
  const [row] = await db.select().from(inbox).where(originMatches(run));
  return !!row && !!await authorize(db, row);
}

/** Never guess the reply from the newest assistant message, or retry an uncertain send. */
export async function recordChannelResult(run: Origin & Pick<AgentRun, "id">, status: string, lastAssistantText: string) {
  if (!run.sourceRef?.startsWith("channel:")) return;
  const reply = status === "failed" ? "I couldn't complete this request. Check the run in OvO for details."
    : status === "completed" && lastAssistantText.trim() !== "no_reply" ? sanitizeImOutbound(lastAssistantText) : null;
  const [updated] = await db.update(inbox).set({
    runId: run.id, outcome: status, updatedAt: new Date(),
    ...(reply ? { status: "reply" as const, encryptedReply: encryptAtRest(reply) } : {
      ...scrub, status: status === "interrupted" ? "uncertain" as const
        : status === "cancelled" ? "cancelled" as const : "done" as const,
    }),
  }).where(originMatches(run)).returning({ id: inbox.id });
  if (updated) await publishJson(wakeChannel, {});
}

export interface InboxOrigin {
  id: string;
  userId: string | null;
  bind(conversationId: string): Promise<void>;
}

interface Delivery {
  connection: ChannelConnectionLike;
  credentials: Credentials;
  event: ChannelInboundEvent;
  origin: InboxOrigin;
  reply: string | null;
}
type Dispatch = (input: Delivery) => Promise<{ reason: string; runId?: string }>;

/** Single SQL receipt is the only transport ACK boundary. Raw platform frames
 * can contain credentials, so retain only the normalized event and reply token. */
export async function receiveChannelEvent(
  connection: ChannelConnectionLike, credentials: Credentials, incoming: ChannelInboundEvent,
) {
  const key = receiptKey(connection.id, incoming);
  if (!key || incoming.kind !== connection.channelType) return false;
  const { raw, ...event } = incoming;
  const contextToken = incoming.kind === "wechat_ilink" ? getString(raw, "contextToken") : "";
  return db.transaction(async tx => {
    const live = await target(tx, connection.id);
    if (!live || account(live.connection, live.credentials) !== account(connection, credentials)) {
      throw new Error("Channel credentials or connection changed");
    }
    const { userId, authority } = await resolveActor(tx, live.connection, live.credentials, incoming, true);
    const envelope: Envelope = { event: contextToken ? { ...event, raw: { contextToken } } : event, authority };
    const [inserted] = await tx.insert(inbox).values({
      ...key, connectionId: connection.id, userId,
      encryptedEvent: encryptAtRest(JSON.stringify(envelope)),
    }).onConflictDoNothing().returning({ id: inbox.id });
    return Boolean(inserted);
  });
}

async function claim() {
  return db.transaction(async tx => {
    const prior = alias(inbox, "prior");
    const [row] = await tx.select().from(inbox)
      .where(and(inArray(inbox.status, ["queued", "reply"]),
        notExists(tx.select({ id: prior.id }).from(prior).where(and(
          eq(prior.lane, inbox.lane), lt(prior.seq, inbox.seq), inArray(prior.status, active))))))
      .orderBy(inbox.seq).limit(1).for("update", { skipLocked: true });
    if (!row) return null;
    let live, reply: string | null = null;
    try {
      live = await authorize(tx, row);
      reply = row.encryptedReply ? decryptAtRest(row.encryptedReply) : null;
    } catch (error) {
      // Corruption is confined to this row. A database failure must still roll back.
      if (!(error instanceof DecryptionError || error instanceof SyntaxError)) throw error;
      await tx.update(inbox).set({ ...scrub, status: "uncertain", outcome: "invalid_envelope", updatedAt: new Date() })
        .where(eq(inbox.id, row.id));
      return "cancelled";
    }
    if (!live || (row.status === "reply") !== Boolean(reply)) {
      await tx.update(inbox).set({
        ...scrub, status: "cancelled", outcome: live ? "invalid_reply" : "authority_changed", updatedAt: new Date(),
      }).where(eq(inbox.id, row.id));
      return "cancelled";
    }
    // After this transaction commits we may have mutated state or sent a message.
    // Even an abandoned dispatch is never automatically moved back into the queue.
    const phase = row.status === "queued" ? "dispatching" : "sending";
    await tx.update(inbox).set({ status: phase, updatedAt: new Date() }).where(eq(inbox.id, row.id));
    return { row, live, reply, phase } as const;
  });
}

async function sweepReceipts() {
  const stale = sql`now() - interval '2 minutes'`;
  const liveRun = db.select({ id: agentRuns.id }).from(agentRuns).where(and(
    eq(agentRuns.conversationId, inbox.conversationId),
    eq(agentRuns.sourceRef, sql`'channel:' || ${inbox.id}`),
    or(inArray(agentRuns.status, ["queued", "running", "waiting_approval"]),
      sql`${agentRuns.updatedAt} > ${stale}`)));
  // Dispatch may have succeeded just before the old worker crashed. The recovery
  // path may only close these receipts, never send or execute their contents again.
  await db.update(inbox).set({
    ...scrub, status: "uncertain", outcome: "dispatch_interrupted", updatedAt: new Date(),
  }).where(and(inArray(inbox.status, active), or(
    and(lt(inbox.updatedAt, sql`now() - interval '24 hours'`), notExists(liveRun)),
    and(inboxStalled(), notExists(liveRun)),
  )));
  await db.delete(inbox).where(and(inArray(inbox.status, ["done", "cancelled", "uncertain"]),
    lt(inbox.updatedAt, sql`now() - interval '30 days'`)));

  function inboxStalled() {
    return or(and(inArray(inbox.status, ["dispatching", "sending"]),
      lt(inbox.updatedAt, sql`now() - interval '10 minutes'`)),
    and(eq(inbox.status, "running"), lt(inbox.updatedAt, stale)));
  }
}

/** Only the channel leader normally drains. SQL claims, not local state or
 * pub/sub, protect against overlapping leaders and duplicate wakeups. */
export class ChannelInbox {
  private timer?: ReturnType<typeof setInterval>;
  private unsubscribe?: () => void;
  private busy = false;
  private again = false;
  private nextSweep = 0;
  constructor(private readonly dispatch: Dispatch) {}

  start() {
    if (this.timer) return;
    this.unsubscribe = subscribeJson(wakeChannel, () => this.wake());
    this.timer = setInterval(() => this.wake(), 15_000);
    this.timer.unref();
    this.wake();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  wake() {
    if (!this.timer) return;
    if (this.busy) { this.again = true; return; }
    this.busy = true;
    void this.drain().catch((error) => {
      // A Drizzle error message can include query parameters and message content.
      console.warn("[channels] inbox unavailable", error instanceof Error ? error.name : "unknown");
    }).finally(() => {
      this.busy = false;
      if (this.again) { this.again = false; this.wake(); }
    });
  }

  private async drain() {
    if (Date.now() >= this.nextSweep) {
      await sweepReceipts();
      this.nextSweep = Date.now() + 60_000;
    }
    while (this.timer) {
      const batch = await Promise.allSettled(Array.from({ length: 4 }, () => this.dispatchNext()));
      for (const result of batch) if (result.status === "rejected") throw result.reason;
      if (batch.every(result => result.status === "fulfilled" && !result.value)) return;
    }
  }

  async dispatchNext() {
    const job = await claim();
    if (!job || job === "cancelled") return Boolean(job);
    const { row, live, phase, reply } = job;
    const owned = and(eq(inbox.id, row.id), eq(inbox.status, phase));
    const origin: InboxOrigin = {
      id: row.id, userId: row.userId,
      bind: async conversationId => {
        const [bound] = await db.update(inbox).set({ conversationId, updatedAt: new Date() })
          .where(owned).returning();
        if (!bound || !await authorize(db, bound)) throw new Error("Channel audience changed");
      },
    };
    try {
      const result = await this.dispatch({ ...live, origin, reply });
      if (result.reason === "ingress_error") throw new Error("Channel ingress failed");
      await db.update(inbox).set({
        ...(result.runId ? { status: "running" as const, runId: result.runId } : { ...scrub, status: "done" as const }),
        outcome: result.reason, updatedAt: new Date(),
      }).where(owned);
    } catch (error) {
      console.warn("[channels] dispatch outcome uncertain", row.id, error instanceof Error ? error.name : "unknown");
      await db.update(inbox).set({
        ...scrub, status: "uncertain", outcome: phase, updatedAt: new Date(),
      }).where(owned);
    }
    return true;
  }
}
