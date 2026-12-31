import { and, desc, eq } from "drizzle-orm";
import { ChannelLeaderLease } from "./leader-lease.js";
import { db } from "../db/index.js";
import {
  channelConnections,
  channelConversationBindings,
  type ChannelConnection as ChannelConnectionRow,
  type PendingApproval,
} from "../db/schema.js";
import {
  REDIS_CHANNELS,
  registerRpcHandler,
  sendRpcToChannel,
} from "../infra/redis.js";
import { encryptAtRest } from "../lib/crypto.js";
import { ChannelInbox, isChannelMemberAuthorized, receiveChannelEvent } from "./inbox.js";
import { buildApprovalCardText } from "./approval-adapter.js";
import {
  decryptConnectionCredentials,
} from "./adapters/wechat-ilink.js";
import { discordAdapter } from "./adapters/discord.js";
import { slackAdapter } from "./adapters/slack.js";
import { telegramAdapter } from "./adapters/telegram.js";
import { wecomAdapter } from "./adapters/wecom.js";
import { wechatIlinkAdapter } from "./adapters/wechat-ilink.js";
import { sleepAbortable } from "./adapters/transport.js";
import { sanitizeImOutbound } from "./formatting.js";
import {
  ChannelIngressService,
  type ChannelIngressDeps,
} from "./ingress.js";
import {
  ChannelFatalError,
  hasRequiredCredentials,
  requiredCredentialsForKind,
  isChannelKind,
  sanitizeErrorMessage,
  type ChannelAdapter,
  type ChannelKind,
  type ChannelOutbound,
  type ChannelSendResult,
} from "./types.js";

interface RuntimeEntry {
  term: string;
  connectionId: string;
  connection: ChannelConnectionRow & { channelType: ChannelKind };
  credentials: Record<string, unknown>;
  adapter: ChannelAdapter;
  abort: AbortController;
  promise: Promise<void>;
}

type ChannelAudience = { userId: string; conversationId: string };

type ChannelManagerRpcCommand =
  | { action: "refreshConnection"; connectionId: string }
  | { action: "stopConnection"; connectionId: string }
  | {
      action: "sendToConnection";
      connectionId: string;
      outbound: ChannelOutbound;
      audience: ChannelAudience;
    };

function isRpcNoListenerError(error: unknown): boolean {
  return (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    (error as { code?: unknown }).code === "rpc_no_listener"
  );
}

export class ChannelManager {
  private readonly entries = new Map<string, RuntimeEntry>();
  private readonly adapters: Record<ChannelKind, ChannelAdapter> = {
    discord: discordAdapter,
    telegram: telegramAdapter,
    slack: slackAdapter,
    wecom: wecomAdapter,
    wechat_ilink: wechatIlinkAdapter,
  };
  private readonly lease = new ChannelLeaderLease(async term => {
    this.bindLeaderRpc();
    await this.launchAllEnabledConnections(term);
    if (this.lease.current === term) this.inbox.start();
  }, async () => {
    this.unbindLeaderRpc();
    this.inbox.stop();
    await this.stopLocalAdapters();
  });
  private get isLeader(): boolean { return Boolean(this.lease.current); }
  private rpcUnsubscribe: (() => void) | null = null;
  readonly ingress: ChannelIngressService;
  private readonly inbox = new ChannelInbox(async ({ connection, event, credentials, origin, reply }) => {
    await this.lease.verify();
    if (reply !== null) {
      await this.ingress.sendText(connection, credentials, event, reply);
      return { reason: "replied" };
    }
    return this.ingress.handle(connection, event, credentials, origin);
  });

  constructor(deps?: Partial<ChannelIngressDeps>) {
    this.ingress = new ChannelIngressService({
      send: input => this.sendToConnectionLocal(input.connection.id, input.outbound, input.credentials),
      sendTyping: async (input) => {
        const adapter = this.adapters[input.channelKind];
        if (!adapter.sendTyping) return;
        await this.lease.verify();
        await adapter.sendTyping(
          input.credentials,
          input.outbound.chatId,
          {},
        );
      },
      sendAck: async (input) => {
        const adapter = this.adapters[input.channelKind];
        if (!adapter.sendAck || !input.event) return;
        await this.lease.verify();
        await adapter.sendAck(input.credentials, input.event, {});
      },
      ...deps,
    });
  }

  getAdapter(kind: ChannelKind): ChannelAdapter {
    return this.adapters[kind];
  }

  private async setStatus(
    connectionId: string,
    status: string,
  ): Promise<void> {
    try {
      await db
        .update(channelConnections)
        .set({ status, updatedAt: new Date() })
        .where(eq(channelConnections.id, connectionId));
    } catch (error) {
      console.warn("[channels] status update failed", error instanceof Error ? error.name : "unknown");
    }
  }

  private async persistCredentials(entry: RuntimeEntry, patch: Record<string, unknown>) {
    await this.lease.verify(entry.term);
    const prior = entry.connection.encryptedCredentials;
    if (!prior || entry.abort.signal.aborted) throw new Error("Channel has stopped");
    const next = { ...entry.credentials, ...patch };
    const encrypted = encryptAtRest(JSON.stringify(next));
    const [written] = await db.update(channelConnections)
      .set({ encryptedCredentials: encrypted, updatedAt: new Date() })
      .where(and(eq(channelConnections.id, entry.connectionId), eq(channelConnections.encryptedCredentials, prior)))
      .returning({ id: channelConnections.id });
    if (!written) {
      // A different replica or credential rotation won the race. Reload its
      // cursor instead of persisting an old snapshot of its credentials.
      if (!entry.abort.signal.aborted && this.isLeader) void this.refreshConnectionLocal(entry.connectionId);
      throw new Error("Channel credentials changed");
    }
    entry.connection.encryptedCredentials = encrypted;
    entry.credentials = next;
    return next;
  }

  private bindLeaderRpc(): void {
    if (this.rpcUnsubscribe || !this.isLeader) return;
    this.rpcUnsubscribe = registerRpcHandler<ChannelManagerRpcCommand, unknown>(
      REDIS_CHANNELS.CHANNELS_CMD,
      async (cmd) => {
        if (!this.isLeader) {
          throw Object.assign(new Error("Replica is not the channel leader"), {
            code: "not_leader",
          });
        }
        await this.lease.verify();
        switch (cmd.action) {
          case "refreshConnection":
            await this.refreshConnectionLocal(cmd.connectionId);
            return { ok: true };
          case "stopConnection":
            await this.stopConnectionLocal(cmd.connectionId);
            return { ok: true };
          case "sendToConnection":
            return this.sendToConnectionLocal(cmd.connectionId, cmd.outbound, undefined, cmd.audience);
        }
      },
    );
  }

  private unbindLeaderRpc(): void {
    if (this.rpcUnsubscribe) {
      this.rpcUnsubscribe();
      this.rpcUnsubscribe = null;
    }
  }

  private async launchAllEnabledConnections(term: string): Promise<void> {
    const rows = await db.select().from(channelConnections);
    await this.lease.verify(term);
    for (const row of rows) {
      if (this.lease.current !== term) return;
      if (!row.encryptedCredentials || row.configJson?.enabled === false || !isChannelKind(row.channelType)) continue;
      try {
        const credentials = decryptConnectionCredentials(row.encryptedCredentials);
        if (hasRequiredCredentials(row.channelType, credentials)) this.launch(row, credentials);
      } catch (error) {
        console.warn("[channels] invalid connection configuration", row.id, error instanceof Error ? error.name : "unknown");
      }
    }
  }

  async start(): Promise<void> {
    await this.lease.start();
  }

  private launch(
    connection: ChannelConnectionRow,
    credentials: Record<string, unknown>,
  ): void {
    const channelType = connection.channelType;
    const term = this.lease.current;
    if (!term || !isChannelKind(channelType)) return;
    const existing = this.entries.get(connection.id);
    if (existing) {
      existing.abort.abort();
      this.entries.delete(connection.id);
    }
    const adapter = this.adapters[channelType];
    const abort = new AbortController();
    const entry: RuntimeEntry = {
      term, connectionId: connection.id,
      connection: { ...connection, channelType },
      credentials: { ...credentials },
      adapter,
      abort,
      promise: Promise.resolve(),
    };
    entry.promise = this.runConnection(entry).catch((error) => {
      console.warn(
        `[channels] ${channelType} connection ${connection.id} loop exited: ${sanitizeErrorMessage(error)}`,
      );
    });
    this.entries.set(connection.id, entry);
    void this.setStatus(connection.id, "connected");
  }

  private async runConnection(entry: RuntimeEntry): Promise<void> {
    const signal = entry.abort.signal;
    let backoffMs = 2_000;
    while (!signal.aborted && entry.term === this.lease.current) {
      try {
        await this.lease.verify(entry.term);
        if (signal.aborted) break;
        await entry.adapter.start?.({
          connectionId: entry.connectionId,
          credentials: {
            ...entry.credentials,
            ...(entry.connection.configJson.botUsername ? { bot_username: entry.connection.configJson.botUsername } : {}),
            ...(entry.connection.configJson.botUserId ? { bot_user_id: entry.connection.configJson.botUserId } : {}),
          },
          signal,
          onEvent: async event => {
            await this.lease.verify(entry.term);
            if (signal.aborted) throw new Error("Channel stopped before receipt");
            if (await receiveChannelEvent(entry.connection, entry.credentials, event)) this.inbox.wake();
          },
          updateCredentials: patch => this.persistCredentials(entry, patch),
        });
        if (signal.aborted) break;
        await sleepAbortable(backoffMs, signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      } catch (error) {
        if (signal.aborted) break;
        if (error instanceof ChannelFatalError) {
          console.warn(
            `[channels] ${entry.connection.channelType} connection ${entry.connectionId} stopped: ${sanitizeErrorMessage(error)}`,
          );
          await this.setStatus(entry.connectionId, "disconnected");
          break;
        }
        console.warn(
          `[channels] ${entry.connection.channelType} connection ${entry.connectionId} error: ${sanitizeErrorMessage(error)}`,
        );
        await sleepAbortable(backoffMs, signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
  }

  private async stopConnectionLocal(connectionId: string): Promise<void> {
    const entry = this.entries.get(connectionId);
    if (!entry) return;
    this.entries.delete(connectionId);
    entry.abort.abort();
    await Promise.race([
      entry.promise.catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3_000);
        timer.unref?.();
      }),
    ]);
  }

  private async forwardToLeader<T>(
    cmd: ChannelManagerRpcCommand,
    opts: {
      action: string;
      swallowNoListener?: boolean;
      fallback?: () => Promise<T>;
    },
  ): Promise<T | undefined> {
    try {
      return await sendRpcToChannel<ChannelManagerRpcCommand, T>(
        REDIS_CHANNELS.CHANNELS_CMD,
        cmd,
      );
    } catch (error) {
      if (opts.fallback) {
        if (isRpcNoListenerError(error)) return opts.fallback();
        // A timeout can mean the leader already sent the message.
        throw new Error("Unknown IM delivery outcome. Verify before retrying.");
      }
      if (!(opts.swallowNoListener && isRpcNoListenerError(error))) {
        console.warn(
          `[channels] forward ${opts.action} failed: ${sanitizeErrorMessage(error)}`,
        );
      }
      return undefined;
    }
  }

  async stopConnection(connectionId: string): Promise<void> {
    if (!this.isLeader) {
      await this.forwardToLeader(
        { action: "stopConnection", connectionId },
        { action: "stopConnection", swallowNoListener: true },
      );
      return;
    }
    await this.stopConnectionLocal(connectionId);
  }

  private async refreshConnectionLocal(connectionId: string): Promise<void> {
    const term = this.lease.current;
    if (!term) return;
    await this.stopConnectionLocal(connectionId);
    try {
      const [row] = await db
        .select()
        .from(channelConnections)
        .where(eq(channelConnections.id, connectionId))
        .limit(1);
      if (this.lease.current !== term || !row || !row.encryptedCredentials) return;
      if (row.configJson?.enabled === false) return;
      const channelType = row.channelType;
      if (!isChannelKind(channelType)) return;
      const credentials = decryptConnectionCredentials(row.encryptedCredentials);
      if (!hasRequiredCredentials(channelType, credentials)) return;
      this.launch(row, credentials);
    } catch (error) {
      console.warn(
        `[channels] failed to refresh connection ${connectionId}: ${sanitizeErrorMessage(error)}`,
      );
    }
  }

  async refreshConnection(connectionId: string): Promise<void> {
    if (!this.isLeader) {
      await this.forwardToLeader(
        { action: "refreshConnection", connectionId },
        { action: "refreshConnection", swallowNoListener: true },
      );
      return;
    }
    await this.refreshConnectionLocal(connectionId);
  }

  private async stopLocalAdapters(): Promise<void> {
    const entries = [...this.entries.values()];
    this.entries.clear();
    for (const entry of entries) entry.abort.abort();
    await Promise.race([
      Promise.all(entries.map((entry) => entry.promise.catch(() => undefined))),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 5_000);
        timer.unref?.();
      }),
    ]);
  }

  async stop(): Promise<void> {
    await this.lease.stop();
  }

  async getCredentials(
    connectionId: string,
  ): Promise<Record<string, unknown> | null> {
    const entry = this.entries.get(connectionId);
    if (entry) return entry.credentials;
    const [row] = await db
      .select()
      .from(channelConnections)
      .where(eq(channelConnections.id, connectionId))
      .limit(1);
    if (!row) return null;
    return decryptConnectionCredentials(row.encryptedCredentials);
  }

  private async sendToConnectionLocal(
    connectionId: string, outbound: ChannelOutbound, expected?: Record<string, unknown>,
    audience?: ChannelAudience, standalone = false,
  ): Promise<ChannelSendResult> {
    const term = this.lease.current;
    const cleaned = sanitizeImOutbound(outbound.text);
    if (!cleaned) return { ok: true, skipped: true };
    const [connection] = await db.select().from(channelConnections).where(eq(channelConnections.id, connectionId));
    if (!connection || !isChannelKind(connection.channelType) || connection.configJson.enabled === false) {
      return { ok: false, error: "connection_not_found" };
    }
    const kind = connection.channelType;
    const credentials = decryptConnectionCredentials(connection.encryptedCredentials);
    if (!hasRequiredCredentials(kind, credentials)
      || (expected && requiredCredentialsForKind(kind).some(key => credentials[key] !== expected[key]))) {
      return { ok: false, error: "channel_credentials_changed" };
    }
    if (kind === "wechat_ilink" && !outbound.contextToken && credentials.last_context_user_id !== outbound.chatId) {
      delete credentials.last_context_token;
    }
    if (!expected && (!audience || !await isChannelMemberAuthorized(audience.conversationId, audience.userId,
      { connectionId, chatId: outbound.chatId }))) return { ok: false, error: "no_channel_binding" };
    if (!standalone) {
      if (!term) throw new Error("Channel leadership changed");
      await this.lease.verify(term);
    }
    return this.adapters[kind].send(credentials, { ...outbound, text: cleaned }, { connectionId });
  }

  private async sendToConnection(connectionId: string, outbound: ChannelOutbound, audience: ChannelAudience): Promise<ChannelSendResult> {
    if (this.isLeader) return this.sendToConnectionLocal(connectionId, outbound, undefined, audience);
    return (await this.forwardToLeader<ChannelSendResult>(
      { action: "sendToConnection", connectionId, outbound, audience }, { action: "sendToConnection",
        fallback: () => this.sendToConnectionLocal(connectionId, outbound, undefined, audience, true) },
    ))!;
  }

  async sendToConversation(
    conversationId: string,
    text: string,
    userId: string,
  ): Promise<ChannelSendResult> {
    const [binding] = await db
      .select()
      .from(channelConversationBindings)
      .where(eq(channelConversationBindings.conversationId, conversationId))
      .orderBy(desc(channelConversationBindings.createdAt))
      .limit(1);
    if (!binding) {
      return { ok: false, error: "no_channel_binding" };
    }
    return this.sendToConnection(binding.channelConnectionId, {
      chatId: binding.platformConversationId,
      text,
    }, { userId, conversationId });
  }

  async notifyApproval(approval: PendingApproval): Promise<ChannelSendResult> {
    if (!await isChannelMemberAuthorized(approval.conversationId, approval.requiredApproverUserId)) {
      return { ok: false, error: "no_channel_binding" };
    }
    // Forward only the rendered notice. Approval arguments and credentials
    // must never be serialized into channel RPC requests.
    return this.sendToConversation(approval.conversationId, buildApprovalCardText({ approval }), approval.requiredApproverUserId);
  }
}

export const channelManager = new ChannelManager();
