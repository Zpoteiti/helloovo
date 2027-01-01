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
  buildUrlAttachment,
  randomRequestId,
  runChannelWebSocket,
} from "./transport.js";

export const WECOM_WS_URL = "wss://openws.work.weixin.qq.com";

export function buildWeComSubscribeFrame(
  credentials: Record<string, unknown>,
  reqId = randomRequestId("subscribe"),
): Record<string, unknown> {
  return {
    cmd: "aibot_subscribe",
    headers: { req_id: reqId },
    body: {
      bot_id: getString(credentials, "bot_id"),
      secret: getString(credentials, "secret") || getString(credentials, "bot_secret"),
    },
  };
}

export function buildWeComSendFrame(
  outbound: ChannelOutbound,
  reqId = randomRequestId("send"),
): Record<string, unknown> {
  return {
    cmd: "aibot_send_msg",
    headers: { req_id: reqId },
    body: {
      chatid: outbound.chatId,
      msgtype: "markdown",
      markdown: { content: outbound.text },
    },
  };
}

function extractWeComAttachments(body: Record<string, unknown>): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  const image = asRecord(body.image);
  if (Object.keys(image).length > 0) {
    const url = asString(image.url) || asString(image.pic_url);
    if (url) {
      out.push({
        kind: "image",
        url,
        filename: asString(image.filename) || "image",
        contentType: asString(image.content_type) || "image/jpeg",
      });
    }
  }
  const file = asRecord(body.file);
  if (Object.keys(file).length > 0) {
    const url = asString(file.url);
    if (url) {
      out.push({
        kind: "file",
        url,
        filename: asString(file.filename) || asString(file.name) || "file",
        contentType: asString(file.content_type) || "application/octet-stream",
      });
    }
  }
  for (const raw of asArray(body.attachments)) {
    const att = asRecord(raw);
    const url = asString(att.url);
    if (!url) continue;
    out.push(
      buildUrlAttachment(
        url,
        asString(att.filename) || "attachment",
        asString(att.content_type) || "application/octet-stream",
      ),
    );
  }
  return out;
}

export class WeComAdapter implements ChannelAdapter {
  readonly kind = "wecom" as const;
  private readonly sockets = new Map<string, WebSocket>();

  parseFrame(
    rawFrame: unknown,
    _credentials: Record<string, unknown> = {},
  ): ChannelInboundEvent | null {
    let frame: Record<string, unknown>;
    if (typeof rawFrame === "string") {
      try {
        frame = asRecord(JSON.parse(rawFrame));
      } catch {
        return null;
      }
    } else {
      frame = asRecord(rawFrame);
    }
    const cmd = asString(frame.cmd);
    if (cmd !== "aibot_msg_callback" && cmd !== "aibot_event_callback") return null;
    if (cmd === "aibot_event_callback") return null;
    const body = asRecord(frame.body);
    const from = asRecord(body.from);
    const externalUserId =
      asString(from.userid) || asString(from.user_id) || asString(body.userid);
    if (!externalUserId) return null;
    const chatId = asString(body.chatid) || externalUserId;
    const chatType = asString(body.chattype) || asString(body.chat_type);
    const isGroup = chatType === "group" || chatType === "group_chat" || (!chatType && chatId !== externalUserId);
    const textObj = asRecord(body.text);
    const text = asString(textObj.content) || asString(body.content);
    const attachments = extractWeComAttachments(body);
    if (!text && attachments.length === 0) return null;
    return {
      kind: "wecom",
      externalChatId: chatId,
      isGroup,
      externalUserId,
      displayName: asString(from.name) || asString(from.alias) || externalUserId,
      text,
      mentionedBot: true,
      platformMessageId: asString(body.msgid) || asString(body.msg_id) || asString(asRecord(frame.headers).req_id),
      attachments,
      raw: { frame, reqId: asString(asRecord(frame.headers).req_id) },
    };
  }

  parseInbound(
    payload: unknown,
    credentials: Record<string, unknown> = {},
  ): ChannelInboundEvent | null {
    return this.parseFrame(payload, credentials);
  }

  async send(
    credentials: Record<string, unknown>,
    outbound: ChannelOutbound,
    options: { transport?: ChannelHttpTransport; connectionId?: string } = {},
  ): Promise<ChannelSendResult> {
    if (options.connectionId) {
      const socket = this.sockets.get(options.connectionId);
      if (socket && socket.readyState === WebSocket.OPEN) {
        try {
          socket.send(JSON.stringify(buildWeComSendFrame(outbound)));
          return { ok: true, status: 200 };
        } catch {
          return { ok: false, error: "wecom_socket_send_failed" };
        }
      }
    }
    if (!getString(credentials, "bot_id")) {
      return { ok: false, error: "wecom_bot_id_missing" };
    }
    return { ok: false, error: "wecom_socket_not_connected" };
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    const botId = getString(ctx.credentials, "bot_id");
    const secret =
      getString(ctx.credentials, "secret") || getString(ctx.credentials, "bot_secret");
    if (!botId || !secret) return;

    let pingTimer: ReturnType<typeof setInterval> | null = null;
    await runChannelWebSocket({
      url: WECOM_WS_URL,
      signal: ctx.signal,
      onCleanup: () => {
        if (pingTimer) {
          clearInterval(pingTimer);
          pingTimer = null;
        }
        this.sockets.delete(ctx.connectionId);
      },
      onOpen: (ws) => {
        this.sockets.set(ctx.connectionId, ws);
        ws.send(JSON.stringify(buildWeComSubscribeFrame(ctx.credentials)));
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.ping();
            } catch {
              // ignore
            }
          }
        }, 30_000);
        pingTimer.unref?.();
      },
      onMessage: (raw, _ws, closeAndFinish) => {
        let frame: Record<string, unknown>;
        try {
          frame = asRecord(JSON.parse(raw.toString()));
        } catch {
          return;
        }
        const cmd = asString(frame.cmd);
        if (cmd === "aibot_subscribe") {
          const errcode = Number(asRecord(frame.body).errcode ?? 0);
          if (Number.isFinite(errcode) && errcode !== 0) {
            closeAndFinish();
          }
          return;
        }
        if (cmd === "pong" || cmd === "ping") return;
        const event = this.parseFrame(frame, ctx.credentials);
        if (event) return ctx.onEvent(event);
      },
    });
  }
}

export const wecomAdapter = new WeComAdapter();
