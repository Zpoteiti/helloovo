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

function slackFiles(message: Record<string, unknown>): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  for (const raw of asArray(message.files)) {
    const file = asRecord(raw);
    const url = asString(file.url_private_download) || asString(file.url_private);
    if (!url) continue;
    const mimetype = asString(file.mimetype) || "application/octet-stream";
    out.push({
      kind: mimetype.startsWith("image/") ? "image" : "file",
      url,
      filename: asString(file.name) || "file",
      contentType: mimetype,
    });
  }
  return out;
}

function parseBlockActions(
  payload: Record<string, unknown>,
  envelopeId?: string,
): ChannelInboundEvent | null {
  const actions = asArray(payload.actions);
  const action = asRecord(actions[0]);
  const actionId = asString(action.action_id);
  const value = asString(action.value);
  if (!actionId && !value) return null;
  let callbackData = "";
  if (actionId === "ovo_approval_approved" && value) {
    callbackData = `ovo:approval:${value}:approved`;
  } else if (actionId === "ovo_approval_rejected" && value) {
    callbackData = `ovo:approval:${value}:rejected`;
  } else if (actionId.startsWith("ovo:approval:")) {
    callbackData = actionId;
  } else if (value.startsWith("ovo:approval:")) {
    callbackData = value;
  } else {
    callbackData = value || actionId;
  }
  const user = asRecord(payload.user);
  const channel = asRecord(payload.channel ?? payload.container);
  const channelId =
    asString(channel.id) || asString(channel.channel_id) || asString(payload.channel_id);
  if (!channelId) return null;
  const message = asRecord(payload.message);
  const isGroup = !channelId.startsWith("D");
  return {
    kind: "slack",
    externalChatId: channelId,
    isGroup,
    externalUserId: asString(user.id) || asString(payload.user_id),
    displayName: asString(user.name) || asString(user.username) || asString(user.id) || "user",
    text: "",
    mentionedBot: true,
    platformMessageId: asString(message.ts) || asString(payload.message_ts),
    attachments: [],
    callbackData,
    callbackQueryId: envelopeId,
    raw: payload,
  };
}

function parseMessageEvent(
  payload: Record<string, unknown>,
  event: Record<string, unknown>,
  credentials: Record<string, unknown>,
): ChannelInboundEvent | null {
  if (asString(event.type) !== "message") return null;
  const subtype = asString(event.subtype);
  if (subtype && subtype !== "file_share") return null;
  const channelId = asString(event.channel);
  if (!channelId) return null;
  const botUserId = getString(credentials, "bot_user_id");
  const text = asString(event.text);
  let mentionedBot = false;
  if (botUserId) {
    if (text.includes(`<@${botUserId}>`)) mentionedBot = true;
  } else if (/<@[A-Z0-9]+>/.test(text)) {
    mentionedBot = true;
  }
  if (!mentionedBot && /@OvO\b/i.test(text)) mentionedBot = true;
  const channelType = asString(event.channel_type);
  const isGroup = channelType ? channelType !== "im" : !channelId.startsWith("D");
  const threadTs = asString(event.thread_ts);
  const ts = asString(event.ts);
  const replyToMessageId = threadTs && threadTs !== ts ? threadTs : undefined;
  return {
    kind: "slack",
    externalChatId: channelId,
    isGroup,
    externalUserId: asString(event.user),
    displayName:
      asString(event.user_name) || asString(event.user) || "user",
    text,
    mentionedBot,
    platformMessageId: ts,
    attachments: slackFiles(event),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    raw: payload,
  };
}

function parseSlashCommand(
  payload: Record<string, unknown>,
  credentials: Record<string, unknown>,
): ChannelInboundEvent | null {
  const command = asString(payload.command);
  const channelId = asString(payload.channel_id);
  if (!command || !channelId) return null;
  const text = `${command} ${asString(payload.text)}`.trim();
  return {
    kind: "slack",
    externalChatId: channelId,
    isGroup: !channelId.startsWith("D"),
    externalUserId: asString(payload.user_id),
    displayName: asString(payload.user_name) || asString(payload.user_id) || "user",
    text,
    mentionedBot: true,
    platformMessageId: asString(payload.trigger_id),
    attachments: [],
    raw: payload,
  };
}

export class SlackAdapter implements ChannelAdapter {
  readonly kind = "slack" as const;

  parseInbound(
    payload: unknown,
    credentials: Record<string, unknown> = {},
  ): ChannelInboundEvent | null {
    const root = asRecord(payload);
    const rootType = asString(root.type);
    // Socket Mode envelope.
    if (
      rootType === "events_api" ||
      rootType === "interactive" ||
      rootType === "slash_commands"
    ) {
      const envelopeId = asString(root.envelope_id);
      const inner = asRecord(root.payload);
      if (rootType === "events_api") {
        const event = asRecord(inner.event);
        const parsed = parseMessageEvent(inner, event, credentials);
        if (!parsed) return null;
        return { ...parsed, callbackQueryId: envelopeId || parsed.callbackQueryId };
      }
      if (rootType === "interactive") {
        if (asString(inner.type) === "block_actions") {
          return parseBlockActions(inner, envelopeId);
        }
        return null;
      }
      return parseSlashCommand(inner, credentials);
    }
    if (rootType === "block_actions") {
      return parseBlockActions(root);
    }
    if (rootType === "event_callback") {
      const event = asRecord(root.event);
      return parseMessageEvent(root, event, credentials);
    }
    if (rootType === "url_verification") return null;
    if (rootType === "message") {
      return parseMessageEvent(root, root, credentials);
    }
    if (asString(root.command)) {
      return parseSlashCommand(root, credentials);
    }
    return null;
  }

  buildPostMessagePayload(outbound: ChannelOutbound): Record<string, unknown> {
    const body: Record<string, unknown> = {
      channel: outbound.chatId,
      text: outbound.text,
    };
    const threadTs = outbound.threadTs ?? outbound.replyToMessageId;
    if (threadTs) body.thread_ts = threadTs;
    const blocks =
      (outbound.replyMarkup?.blocks as unknown[] | undefined) ??
      (Array.isArray(outbound.components) ? outbound.components : undefined);
    if (blocks && blocks.length > 0) {
      body.blocks = blocks;
    }
    body.mrkdwn = true;
    return body;
  }

  buildApprovalMarkup(approvalId: string): {
    replyMarkup: Record<string, unknown>;
  } {
    return {
      replyMarkup: {
        blocks: [
          {
            type: "actions",
            block_id: `ovo_approval_${approvalId}`,
            elements: [
              {
                type: "button",
                text: { type: "plain_text", text: "✅ Approve" },
                style: "primary",
                action_id: "ovo_approval_approved",
                value: approvalId,
              },
              {
                type: "button",
                text: { type: "plain_text", text: "❌ Reject" },
                style: "danger",
                action_id: "ovo_approval_rejected",
                value: approvalId,
              },
            ],
          },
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
    if (!token) return { ok: false, error: "slack_bot_token_missing" };
    const transport = options.transport ?? defaultHttpTransport;
    try {
      const response = await transport({
        url: "https://slack.com/api/chat.postMessage",
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: this.buildPostMessagePayload(outbound),
        timeoutMs: 15_000,
      });
      const json = asRecord(response.json);
      if (response.status >= 200 && response.status < 300 && json.ok === true) {
        return {
          ok: true,
          status: response.status,
          messageId: asString(json.ts) || undefined,
        };
      }
      return {
        ok: false,
        status: response.status,
        error: asString(json.error) || `slack_http_${response.status}`,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.name : "slack_send_failed",
      };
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
        url: "https://slack.com/api/reactions.add",
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: {
          channel: event.externalChatId,
          timestamp: event.platformMessageId,
          name: "eyes",
        },
        timeoutMs: 5_000,
      });
    } catch {
      // Best-effort emoji ack.
    }
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    const appToken = getString(ctx.credentials, "app_token");
    if (!appToken) return;
    const transport = ctx.transport ?? defaultHttpTransport;
    let wsUrl = "";
    try {
      const openRes = await transport({
        url: "https://slack.com/api/apps.connections.open",
        method: "POST",
        headers: {
          Authorization: `Bearer ${appToken}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "",
        signal: ctx.signal,
        timeoutMs: 10_000,
      });
      const openJson = asRecord(openRes.json);
      wsUrl = asString(openJson.url);
      if (openJson.ok !== true || !wsUrl) return;
    } catch (error) {
      if (ctx.signal.aborted) return;
      throw error;
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        ctx.signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const ws = new WebSocket(wsUrl);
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
        let envelope: Record<string, unknown>;
        try {
          envelope = asRecord(JSON.parse(raw.toString()));
        } catch {
          return;
        }
        const envelopeId = asString(envelope.envelope_id);
        const type = asString(envelope.type);
        if (envelopeId && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ envelope_id: envelopeId }));
        }
        if (type === "disconnect") {
          try {
            ws.close();
          } catch {
            // ignore
          }
          finish();
          return;
        }
        if (type === "hello" || type === "pong") return;
        if (type === "ping") {
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: "pong" }));
          }
          return;
        }
        const event = this.parseInbound(envelope, ctx.credentials);
        if (event) void Promise.resolve(ctx.onEvent(event)).catch(() => undefined);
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

export const slackAdapter = new SlackAdapter();
