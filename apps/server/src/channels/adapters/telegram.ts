import type {
  AdapterStartContext,
  ChannelAdapter,
  ChannelHttpTransport,
  ChannelInboundEvent,
  ChannelOutbound,
  ChannelSendResult,
  InboundAttachment,
} from "../types.js";
import { ChannelFatalError, getString } from "../types.js";
import {
  asArray,
  asRecord,
  asString,
  defaultHttpTransport,
  sleepAbortable,
} from "./transport.js";

function mapTelegramAttachments(message: Record<string, unknown>): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  const photos = asArray(message.photo);
  if (photos.length > 0) {
    const best = asRecord(photos[photos.length - 1]);
    const fileId = asString(best.file_id);
    if (fileId) {
      out.push({
        kind: "image",
        fileId,
        filename: `photo_${fileId}.jpg`,
        contentType: "image/jpeg",
      });
    }
  }
  const document = asRecord(message.document);
  if (asString(document.file_id)) {
    out.push({
      kind: asString(document.mime_type).startsWith("image/") ? "image" : "file",
      fileId: asString(document.file_id),
      filename: asString(document.file_name) || `doc_${asString(document.file_id)}`,
      contentType: asString(document.mime_type) || "application/octet-stream",
    });
  }
  return out;
}

export class TelegramAdapter implements ChannelAdapter {
  readonly kind = "telegram" as const;

  parseInbound(
    payload: unknown,
    credentials: Record<string, unknown> = {},
  ): ChannelInboundEvent | null {
    const update = asRecord(payload);
    const botUsername = getString(credentials, "bot_username").replace(/^@/, "");

    const callback = asRecord(update.callback_query);
    if (Object.keys(callback).length > 0) {
      const cbData = asString(callback.data);
      const cbId = asString(callback.id);
      if (!cbData && !cbId) return null;
      const cbMessage = asRecord(callback.message);
      const cbChat = asRecord(cbMessage.chat);
      const cbFrom = asRecord(callback.from);
      const chatType = asString(cbChat.type) || "private";
      return {
        kind: "telegram",
        externalChatId: asString(cbChat.id),
        isGroup: chatType !== "private",
        externalUserId: asString(cbFrom.id),
        displayName:
          asString(cbFrom.first_name) ||
          asString(cbFrom.username) ||
          "user",
        text: "",
        mentionedBot: true,
        platformMessageId: asString(cbMessage.message_id),
        attachments: [],
        callbackData: cbData,
        callbackQueryId: cbId,
        raw: update,
      };
    }

    const message = asRecord(update.message ?? update.channel_post);
    if (Object.keys(message).length === 0) return null;
    const chat = asRecord(message.chat);
    const from = asRecord(message.from);
    const chatType = asString(chat.type) || "private";
    const isGroup = chatType !== "private";
    const text = asString(message.text) || asString(message.caption);

    const entities = asArray(message.entities);
    let mentionedBot = entities.some((entity) => {
      const rec = asRecord(entity);
      const type = asString(rec.type);
      if (type === "mention") {
        if (!botUsername) return true;
        const offset = typeof rec.offset === "number" ? rec.offset : -1;
        const length = typeof rec.length === "number" ? rec.length : 0;
        if (offset >= 0 && length > 0) {
          const handle = text.slice(offset, offset + length).toLowerCase();
          return handle === `@${botUsername.toLowerCase()}`;
        }
        return true;
      }
      if (type === "text_mention") {
        if (!botUsername) return true;
        const userRec = asRecord(rec.user);
        return asString(userRec.username).toLowerCase() === botUsername.toLowerCase();
      }
      return false;
    });
    if (!mentionedBot && botUsername) {
      const escapedUsername = botUsername.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      mentionedBot = new RegExp(`@${escapedUsername}\\b`, "i").test(text);
    }
    if (!mentionedBot && isGroup && /@OvO\b/i.test(text)) {
      mentionedBot = true;
    }
    const replyTo = asRecord(message.reply_to_message);
    const replyToId = asString(replyTo.message_id);
    const quotedAttachments = Object.keys(replyTo).length
      ? mapTelegramAttachments(replyTo)
      : [];
    const quotedText = Object.keys(replyTo).length
      ? asString(replyTo.text) || asString(replyTo.caption)
      : "";

    return {
      kind: "telegram",
      externalChatId: asString(chat.id),
      isGroup,
      externalUserId: asString(from.id),
      displayName:
        asString(from.first_name) || asString(from.username) || "user",
      text,
      mentionedBot,
      platformMessageId: asString(message.message_id),
      attachments: mapTelegramAttachments(message),
      ...(replyToId
        ? {
            replyToMessageId: replyToId,
            quotedMessage: {
              messageId: replyToId,
              text: quotedText || undefined,
              attachments: quotedAttachments,
            },
          }
        : {}),
      raw: update,
    };
  }

  buildSendMessagePayload(
    outbound: ChannelOutbound,
  ): Record<string, unknown> {
    const body: Record<string, unknown> = {
      chat_id: outbound.chatId,
      text: outbound.text,
    };
    if (outbound.replyToMessageId) {
      const numeric = Number(outbound.replyToMessageId);
      body.reply_to_message_id = Number.isFinite(numeric)
        ? numeric
        : outbound.replyToMessageId;
      body.allow_sending_without_reply = true;
    }
    if (outbound.replyMarkup) {
      body.reply_markup = outbound.replyMarkup;
    }
    return body;
  }

  buildApprovalMarkup(
    approvalId: string,
  ): { replyMarkup: Record<string, unknown> } {
    return {
      replyMarkup: {
        inline_keyboard: [
          [
            {
              text: "✅ Approve",
              callback_data: `ovo:approval:${approvalId}:approved`,
            },
            {
              text: "❌ Reject",
              callback_data: `ovo:approval:${approvalId}:rejected`,
            },
          ],
        ],
      },
    };
  }

  async send(
    credentials: Record<string, unknown>,
    outbound: ChannelOutbound,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<ChannelSendResult> {
    const token = getString(credentials, "bot_token");
    if (!token) return { ok: false, error: "telegram_bot_token_missing" };
    const transport = options.transport ?? defaultHttpTransport;
    try {
      const response = await transport({
        url: `https://api.telegram.org/bot${token}/sendMessage`,
        method: "POST",
        body: this.buildSendMessagePayload(outbound),
        timeoutMs: 15_000,
      });
      const json = asRecord(response.json);
      if (response.status >= 200 && response.status < 300 && json.ok !== false) {
        const result = asRecord(json.result);
        return {
          ok: true,
          status: response.status,
          messageId: asString(result.message_id) || undefined,
        };
      }
      return {
        ok: false,
        status: response.status,
        error: asString(json.description) || `telegram_http_${response.status}`,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.name : "telegram_send_failed",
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
        url: `https://api.telegram.org/bot${token}/sendChatAction`,
        method: "POST",
        body: { chat_id: chatId, action: "typing" },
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
        url: `https://api.telegram.org/bot${token}/setMessageReaction`,
        method: "POST",
        body: {
          chat_id: event.externalChatId,
          message_id: Number(event.platformMessageId) || event.platformMessageId,
          reaction: [{ type: "emoji", emoji: "👀" }],
        },
        timeoutMs: 5_000,
      });
    } catch {
      // Best-effort emoji ack; typing indicator is the fallback.
      await this.sendTyping(credentials, event.externalChatId, options);
    }
  }

  async answerCallbackQuery(
    credentials: Record<string, unknown>,
    callbackQueryId: string,
    text: string,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<void> {
    const token = getString(credentials, "bot_token");
    if (!token || !callbackQueryId) return;
    const transport = options.transport ?? defaultHttpTransport;
    try {
      await transport({
        url: `https://api.telegram.org/bot${token}/answerCallbackQuery`,
        method: "POST",
        body: { callback_query_id: callbackQueryId, text: text.slice(0, 190) },
        timeoutMs: 5_000,
      });
    } catch {
      // Best-effort toast.
    }
  }

  async resolveFileUrl(
    credentials: Record<string, unknown>,
    fileId: string,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<string | null> {
    const token = getString(credentials, "bot_token");
    if (!token || !fileId) return null;
    const transport = options.transport ?? defaultHttpTransport;
    try {
      const res = await transport({
        url: `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`,
        timeoutMs: 10_000,
      });
      const json = asRecord(res.json);
      const filePath = asString(asRecord(json.result).file_path);
      if (!filePath) return null;
      return `https://api.telegram.org/file/bot${token}/${filePath}`;
    } catch {
      return null;
    }
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    const token = getString(ctx.credentials, "bot_token");
    if (!token) return;
    const transport = ctx.transport ?? defaultHttpTransport;
    let offset = 0;
    let backoffMs = 2_000;
    while (!ctx.signal.aborted) {
      try {
        const response = await transport({
          url: `https://api.telegram.org/bot${token}/getUpdates`,
          method: "POST",
          body: {
            offset: offset || undefined,
            timeout: 25,
            allowed_updates: ["message", "channel_post", "callback_query"],
          },
          signal: ctx.signal,
          timeoutMs: 35_000,
        });
        const json = asRecord(response.json);
        if (response.status === 401 || response.status === 404) {
          // Invalid/revoked bot token: stop polling instead of spin-looping.
          throw new ChannelFatalError("Telegram bot token was rejected");
        }
        if (response.status === 409) {
          await sleepAbortable(5_000, ctx.signal);
          continue;
        }
        if (response.status >= 400 || json.ok === false) {
          await sleepAbortable(backoffMs, ctx.signal);
          backoffMs = Math.min(30_000, backoffMs * 2);
          continue;
        }
        backoffMs = 2_000;
        const updates = asArray(json.result);
        for (const rawUpdate of updates) {
          const update = asRecord(rawUpdate);
          const updateId = Number(update.update_id);
          if (Number.isFinite(updateId) && updateId >= offset) {
            offset = updateId + 1;
          }
          const event = this.parseInbound(update, ctx.credentials);
          if (!event) continue;
          await ctx.onEvent(event);
        }
      } catch (error) {
        if (ctx.signal.aborted) return;
        if (error instanceof Error && error.name === "AbortError") return;
        await sleepAbortable(backoffMs, ctx.signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
      }
    }
  }
}

export const telegramAdapter = new TelegramAdapter();
