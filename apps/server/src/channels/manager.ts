import { desc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import {
  channelConnections,
  channelConversationBindings,
  type ChannelConnection as ChannelConnectionRow,
  type PendingApproval,
} from "../db/schema.js";
import { encryptAtRest } from "../lib/crypto.js";
import {
  buildApprovalCardText,
  buildApprovalMarkupForChannel,
} from "./approval-adapter.js";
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
  isChannelKind,
  sanitizeErrorMessage,
  type ChannelAdapter,
  type ChannelInboundEvent,
  type ChannelKind,
  type ChannelOutbound,
  type ChannelSendResult,
} from "./types.js";

interface RuntimeEntry {
  connectionId: string;
  connection: ChannelConnectionRow & { channelType: ChannelKind };
  credentials: Record<string, unknown>;
  adapter: ChannelAdapter;
  abort: AbortController;
  promise: Promise<void>;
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
  private started = false;
  readonly ingress: ChannelIngressService;

  constructor(deps?: Partial<ChannelIngressDeps>) {
    this.ingress = new ChannelIngressService({
      send: async (input) => {
        const result = await this.sendToConnection(
          input.connection.id,
          input.outbound,
          { event: input.event, credentials: input.credentials },
        );
        return result;
      },
      sendTyping: async (input) => {
        const adapter = this.adapters[input.channelKind];
        if (!adapter.sendTyping) return;
        await adapter.sendTyping(
          input.credentials,
          input.outbound.chatId,
          {},
        );
      },
      sendAck: async (input) => {
        const adapter = this.adapters[input.channelKind];
        if (!adapter.sendAck || !input.event) return;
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
    } catch {
      // Status updates are best-effort.
    }
  }

  private async persistCredentials(
    connectionId: string,
    credentials: Record<string, unknown>,
  ): Promise<void> {
    const encrypted = encryptAtRest(JSON.stringify(credentials));
    await db
      .update(channelConnections)
      .set({ encryptedCredentials: encrypted, updatedAt: new Date() })
      .where(eq(channelConnections.id, connectionId));
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    try {
      const rows = await db.select().from(channelConnections);
      for (const row of rows) {
        if (!row.encryptedCredentials) continue;
        const channelType = row.channelType;
        if (!isChannelKind(channelType)) continue;
        const credentials = decryptConnectionCredentials(row.encryptedCredentials);
        if (!hasRequiredCredentials(channelType, credentials)) continue;
        this.launch(row, credentials);
      }
    } catch (error) {
      // Never crash boot when no channels are configured or DB is unavailable.
      console.warn(
        `[channels] startup skipped: ${sanitizeErrorMessage(error)}`,
      );
    }
  }

  private launch(
    connection: ChannelConnectionRow,
    credentials: Record<string, unknown>,
  ): void {
    const channelType = connection.channelType;
    if (!isChannelKind(channelType)) return;
    const existing = this.entries.get(connection.id);
    if (existing) {
      existing.abort.abort();
      this.entries.delete(connection.id);
    }
    const adapter = this.adapters[channelType];
    const abort = new AbortController();
    const entry: RuntimeEntry = {
      connectionId: connection.id,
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
    while (!signal.aborted) {
      try {
        await entry.adapter.start?.({
          connectionId: entry.connectionId,
          credentials: entry.credentials,
          signal,
          onEvent: async (event: ChannelInboundEvent) => {
            await this.ingress.handle(
              entry.connection,
              event,
              entry.credentials,
            );
          },
          updateCredentials: async (patch) => {
            entry.credentials = { ...entry.credentials, ...patch };
            await this.persistCredentials(
              entry.connectionId,
              entry.credentials,
            );
            return entry.credentials;
          },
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

  async stopConnection(connectionId: string): Promise<void> {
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

  async refreshConnection(connectionId: string): Promise<void> {
    await this.stopConnection(connectionId);
    try {
      const [row] = await db
        .select()
        .from(channelConnections)
        .where(eq(channelConnections.id, connectionId))
        .limit(1);
      if (!row || !row.encryptedCredentials) return;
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

  async stop(): Promise<void> {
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
    this.started = false;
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

  async sendToConnection(
    connectionId: string,
    outbound: ChannelOutbound,
    options: {
      event?: ChannelInboundEvent;
      credentials?: Record<string, unknown>;
    } = {},
  ): Promise<ChannelSendResult> {
    const cleaned = sanitizeImOutbound(outbound.text);
    if (!cleaned) {
      return { ok: true, skipped: true };
    }
    const entry = this.entries.get(connectionId);
    let row: ChannelConnectionRow | undefined;
    if (!entry) {
      const [found] = await db
        .select()
        .from(channelConnections)
        .where(eq(channelConnections.id, connectionId))
        .limit(1);
      row = found;
    }
    const connection = entry?.connection ?? row;
    if (!connection) {
      return { ok: false, error: "connection_not_found" };
    }
    const channelType = connection.channelType;
    if (!isChannelKind(channelType)) {
      return { ok: false, error: "connection_not_found" };
    }
    const credentials = {
      ...(options.credentials ??
        entry?.credentials ??
        decryptConnectionCredentials(connection.encryptedCredentials)),
    };
    if (
      channelType === "wechat_ilink" &&
      typeof options.event?.raw?.contextToken === "string" &&
      options.event.raw.contextToken
    ) {
      credentials.last_context_token = options.event.raw.contextToken;
    }
    const adapter = this.adapters[channelType];
    return adapter.send(
      credentials,
      { ...outbound, text: cleaned },
      { connectionId },
    );
  }

  async sendToConversation(
    conversationId: string,
    text: string,
    _channel?: string,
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
    });
  }

  async notifyApproval(approval: PendingApproval): Promise<ChannelSendResult> {
    try {
      const [binding] = await db
        .select()
        .from(channelConversationBindings)
        .where(
          eq(channelConversationBindings.conversationId, approval.conversationId),
        )
        .limit(1);
      if (!binding) {
        return { ok: false, error: "no_channel_binding" };
      }
      const [connection] = await db
        .select()
        .from(channelConnections)
        .where(eq(channelConnections.id, binding.channelConnectionId))
        .limit(1);
      if (!connection) {
        return { ok: false, error: "connection_not_found" };
      }
      const channelType = connection.channelType;
      if (!isChannelKind(channelType)) {
        return { ok: false, error: "connection_not_found" };
      }
      const credentials = decryptConnectionCredentials(
        connection.encryptedCredentials,
      );
      const text = buildApprovalCardText({
        approval,
        channelType,
      });
      const markup = buildApprovalMarkupForChannel(
        channelType,
        approval.id,
      );
      return this.sendToConnection(
        connection.id,
        {
          chatId: binding.platformConversationId,
          text,
          ...markup,
          ...(channelType === "wechat_ilink" &&
          typeof credentials.last_context_token === "string" &&
          credentials.last_context_token
            ? { contextToken: credentials.last_context_token }
            : {}),
        },
        { credentials },
      );
    } catch (error) {
      return {
        ok: false,
        error: sanitizeErrorMessage(error),
      };
    }
  }
}

export const channelManager = new ChannelManager();
