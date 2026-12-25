import WebSocket from "ws";
import type {
  AdapterStartContext,
  ChannelAdapter,
  ChannelHttpTransport,
  ChannelInboundEvent,
  ChannelOutbound,
  ChannelSendResult,
  InboundAttachment,
} from "../types.js";
import { getString } from "../types.js";
import {
  asArray,
  asRecord,
  asString,
  defaultHttpTransport,
  sleepAbortable,
} from "./transport.js";

function mapDiscordAttachments(message: Record<string, unknown>): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  for (const raw of asArray(message.attachments)) {
    const att = asRecord(raw);
    const url = asString(att.url);
    if (!url) continue;
    const contentType = asString(att.content_type) || "application/octet-stream";
    out.push({
      kind: contentType.startsWith("image/") ? "image" : "file",
      url,
      filename: asString(att.filename) || "attachment",
      contentType,
    });
  }
  return out;
}

function commandTextFromInteraction(data: Record<string, unknown>): string {
  const name = asString(data.name);
  if (!name) return "";
  const options = asArray(data.options)
    .map((raw) => {
      const option = asRecord(raw);
      const value = option.value;
      if (typeof value === "string" || typeof value === "number") {
        return String(value);
      }
      return "";
    })
    .filter(Boolean);
  return `/${name}${options.length ? ` ${options.join(" ")}` : ""}`;
}

export class DiscordAdapter implements ChannelAdapter {
  readonly kind = "discord" as const;

  parseInbound(
    payload: unknown,
    credentials: Record<string, unknown> = {},
  ): ChannelInboundEvent | null {
    const root = asRecord(payload);
    let eventType = asString(root.t);
    let data = asRecord(root.d);
    if (!eventType) {
      // Raw interaction payload (type 2 = command, 3 = component).
      eventType = asString(root.type);
      data = root;
    }
    const botUserId = getString(credentials, "bot_user_id");

    if (eventType === "INTERACTION_CREATE" || eventType === "2" || eventType === "3") {
      const interactionType = Number(data.type ?? eventType);
      const user = asRecord(asRecord(data.member).user ?? data.user);
      const channelId = asString(data.channel_id);
      const guildId = asString(data.guild_id);
      const isGroup = Boolean(guildId);
      const displayName =
        asString(user.global_name) || asString(user.username) || "user";
      if (interactionType === 3) {
        const componentData = asRecord(data.data);
        const customId = asString(componentData.custom_id);
        if (!customId) return null;
        const message = asRecord(data.message);
        return {
          kind: "discord",
          externalChatId: channelId,
          isGroup,
          externalUserId: asString(user.id),
          displayName,
          text: "",
          mentionedBot: true,
          platformMessageId: asString(message.id) || asString(data.id),
          attachments: [],
          callbackData: customId,
          callbackQueryId: asString(data.id),
          raw: root,
        };
      }
      const text = commandTextFromInteraction(asRecord(data.data));
      return {
        kind: "discord",
        externalChatId: channelId,
        isGroup,
        externalUserId: asString(user.id),
        displayName,
        text,
        mentionedBot: true,
        platformMessageId: asString(data.id),
        attachments: [],
        raw: root,
      };
    }

    const message = eventType === "MESSAGE_CREATE" ? data : asRecord(root.message ?? root);
    if (Object.keys(message).length === 0) return null;
    const author = asRecord(message.author ?? message.user);
    if (author.bot === true) return null;
    const channelId = asString(message.channel_id);
    if (!channelId) return null;
    const guildId = asString(message.guild_id);
    const channelType = Number(message.channel_type ?? 0);
    const isGroup = Boolean(guildId) || (channelType !== 0 && channelType !== 1);
    const content = asString(message.content);
    const mentions = asArray(message.mentions).map((item) => asRecord(item));
    let mentionedBot = false;
    if (botUserId) {
      mentionedBot = mentions.some((m) => asString(m.id) === botUserId);
      if (!mentionedBot && content.includes(`<@${botUserId}>`)) mentionedBot = true;
      if (!mentionedBot && content.includes(`<@!${botUserId}>`)) mentionedBot = true;
    }
    if (!mentionedBot && content.trim().startsWith("/")) mentionedBot = true;
    if (!mentionedBot && /@OvO\b/i.test(content)) mentionedBot = true;

    const reference = asRecord(message.message_reference);
    const referenced = asRecord(message.referenced_message);
    const replyToMessageId =
      asString(reference.message_id) || asString(referenced.id);
    const quotedAttachments = mapDiscordAttachments(referenced);

    return {
      kind: "discord",
      externalChatId: channelId,
      isGroup,
      externalUserId: asString(author.id),
      displayName:
        asString(author.global_name) || asString(author.username) || "user",
      text: content,
      mentionedBot,
      platformMessageId: asString(message.id),
      attachments: mapDiscordAttachments(message),
      ...(replyToMessageId
        ? {
            replyToMessageId,
            quotedMessage: {
              messageId: replyToMessageId,
              text: asString(referenced.content) || undefined,
              attachments: quotedAttachments,
            },
          }
        : {}),
      raw: root,
    };
  }

  buildSendMessagePayload(outbound: ChannelOutbound): Record<string, unknown> {
    const body: Record<string, unknown> = {
      content: outbound.text.slice(0, 2000),
    };
    if (outbound.replyToMessageId) {
      body.message_reference = {
        message_id: outbound.replyToMessageId,
        fail_if_not_exists: false,
      };
    }
    if (outbound.components?.length) {
      body.components = outbound.components;
    }
    return body;
  }

  buildApprovalMarkup(
    approvalId: string,
  ): { components: unknown[] } {
    return {
      components: [
        {
          type: 1,
          components: [
            {
              type: 2,
              style: 3,
              label: "✅ Approve",
              custom_id: `ovo:approval:${approvalId}:approved`,
            },
            {
              type: 2,
              style: 4,
              label: "❌ Reject",
              custom_id: `ovo:approval:${approvalId}:rejected`,
            },
          ],
        },
      ],
    };
  }

  async send(
    credentials: Record<string, unknown>,
    outbound: ChannelOutbound,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<ChannelSendResult> {
    const token = getString(credentials, "bot_token");
    if (!token) return { ok: false, error: "discord_bot_token_missing" };
    const transport = options.transport ?? defaultHttpTransport;
    try {
      const response = await transport({
        url: `https://discord.com/api/v10/channels/${encodeURIComponent(outbound.chatId)}/messages`,
        method: "POST",
        headers: { Authorization: `Bot ${token}` },
        body: this.buildSendMessagePayload(outbound),
        timeoutMs: 15_000,
      });
      if (response.status >= 200 && response.status < 300) {
        return {
          ok: true,
          status: response.status,
          messageId: asString(asRecord(response.json).id) || undefined,
        };
      }
      return {
        ok: false,
        status: response.status,
        error: `discord_http_${response.status}`,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.name : "discord_send_failed",
      };
    }
  }

  async sendTyping(
    credentials: Record<string, unknown>,
    chatId: string,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<void> {
    const token = getString(credentials, "bot_token");
    if (!token || !chatId) return;
    const transport = options.transport ?? defaultHttpTransport;
    try {
      await transport({
        url: `https://discord.com/api/v10/channels/${encodeURIComponent(chatId)}/typing`,
        method: "POST",
        headers: { Authorization: `Bot ${token}` },
        timeoutMs: 5_000,
      });
    } catch {
      // Best-effort typing indicator.
    }
  }

  async sendAck(
    credentials: Record<string, unknown>,
    event: ChannelInboundEvent,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<void> {
    const token = getString(credentials, "bot_token");
    if (!token || !event.platformMessageId) return;
    const transport = options.transport ?? defaultHttpTransport;
    try {
      await transport({
        url: `https://discord.com/api/v10/channels/${encodeURIComponent(event.externalChatId)}/messages/${encodeURIComponent(event.platformMessageId)}/reactions/${encodeURIComponent("👀")}/@me`,
        method: "PUT",
        headers: { Authorization: `Bot ${token}` },
        timeoutMs: 5_000,
      });
    } catch {
      await this.sendTyping(credentials, event.externalChatId, options);
    }
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    const token = getString(ctx.credentials, "bot_token");
    if (!token) return;
    const url = "wss://gateway.discord.gg/?v=10&encoding=json";
    await new Promise<void>((resolve) => {
      let settled = false;
      let heartbeat: ReturnType<typeof setInterval> | null = null;
      let sequence: number | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        if (heartbeat) clearInterval(heartbeat);
        ctx.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const ws = new WebSocket(url);
      const onAbort = () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        finish();
      };
      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener("abort", onAbort, { once: true });
      ws.on("message", (raw) => {
        let payload: Record<string, unknown>;
        try {
          payload = asRecord(JSON.parse(raw.toString()));
        } catch {
          return;
        }
        if (typeof payload.s === "number") sequence = payload.s;
        const op = Number(payload.op);
        if (op === 10) {
          const hello = asRecord(payload.d);
          const interval = Math.max(1000, Number(hello.heartbeat_interval ?? 41_250));
          if (heartbeat) clearInterval(heartbeat);
          heartbeat = setInterval(() => {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ op: 1, d: sequence }));
            }
          }, interval);
          heartbeat.unref?.();
          ws.send(
            JSON.stringify({
              op: 2,
              d: {
                token,
                intents: (1 << 9) | (1 << 12) | (1 << 15),
                properties: {
                  os: "linux",
                  browser: "helloovo",
                  device: "helloovo",
                },
              },
            }),
          );
        } else if (op === 1) {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ op: 1, d: sequence }));
          }
        } else if (op === 0) {
          const eventType = asString(payload.t);
          if (
            eventType === "MESSAGE_CREATE" ||
            eventType === "INTERACTION_CREATE"
          ) {
            const event = this.parseInbound(payload, ctx.credentials);
            if (event) void Promise.resolve(ctx.onEvent(event)).catch(() => undefined);
          }
        } else if (op === 7 || op === 9) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          finish();
        }
      });
      ws.on("close", finish);
      ws.on("error", () => {
        try {
          ws.close();
        } catch {
          // ignore
        }
        finish();
      });
    });
    await sleepAbortable(1_000, ctx.signal);
  }
}

export const discordAdapter = new DiscordAdapter();
