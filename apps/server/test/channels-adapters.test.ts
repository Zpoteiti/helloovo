import { describe, expect, it, vi } from "vitest";
import {
  buildBindUrl,
  createBindToken,
  verifyBindToken,
} from "../src/channels/bind-token.js";
import { renderQrDataUri, renderQrSvg } from "../src/channels/qr-svg.js";
import { TelegramAdapter } from "../src/channels/adapters/telegram.js";
import { DiscordAdapter } from "../src/channels/adapters/discord.js";
import { SlackAdapter } from "../src/channels/adapters/slack.js";
import {
  WeComAdapter,
  buildWeComSendFrame,
  buildWeComSubscribeFrame,
} from "../src/channels/adapters/wecom.js";
import {
  WeChatILinkAdapter,
  WeChatILinkClient,
  buildIlinkSendPayload,
  parseIlinkInboundMessage,
  parseIlinkUpdatesResponse,
} from "../src/channels/adapters/wechat-ilink.js";
import { sanitizeChannelConfig } from "../src/routes/channels.js";
import { hasRequiredCredentials } from "../src/channels/types.js";
import type { ChannelHttpTransport } from "../src/channels/types.js";

describe("bind tokens & QR helper", () => {
  it("creates and verifies short-lived HMAC-signed bind tokens and rejects tamper/expiry", () => {
    const secret = "test-bind-secret";
    const nowMs = 1_700_000_000_000;
    const token = createBindToken(
      {
        connectionId: "conn-1",
        platformUserId: "platform-user-42",
        orgId: "org-1",
        channelType: "telegram",
        displayName: "Alice",
        expiresInSeconds: 900,
      },
      { secret, nowMs, nonce: "fixed-nonce" },
    );
    const verified = verifyBindToken(token, { secret, nowMs: nowMs + 1000 });
    expect(verified.valid).toBe(true);
    expect(verified.payload?.connectionId).toBe("conn-1");
    expect(verified.payload?.platformUserId).toBe("platform-user-42");
    expect(verified.payload?.orgId).toBe("org-1");
    expect(verified.payload?.displayName).toBe("Alice");

    expect(
      verifyBindToken(`${token.slice(0, -2)}xx`, { secret, nowMs }).reason,
    ).toBe("bad_signature");
    expect(
      verifyBindToken(token, { secret: "wrong-secret", nowMs }).valid,
    ).toBe(false);
    expect(
      verifyBindToken(token, { secret, nowMs: nowMs + 901_000 }).reason,
    ).toBe("expired");
    expect(verifyBindToken("not-a-token", { secret, nowMs }).valid).toBe(false);
    expect(buildBindUrl("https://ovo.example/", token)).toBe(
      `https://ovo.example/bind?token=${encodeURIComponent(token)}`,
    );
  });

  it("renders a pure-TS SVG QR code and data URI", () => {
    const svg = renderQrSvg("https://ovo.example/bind?token=abc123");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).toContain("</svg>");
    expect(svg).toMatch(/<path\b[^>]*\bd="/);
    expect(svg).toContain("viewBox=");
    expect(renderQrSvg("https://ovo.example/bind?token=abc123")).toBe(svg);
    expect(renderQrSvg("different content")).not.toBe(svg);

    const dataUri = renderQrDataUri("https://ovo.example/wechat-qr");
    expect(dataUri.startsWith("data:image/svg+xml;utf8,")).toBe(true);
    expect(decodeURIComponent(dataUri.split(",")[1] ?? "")).toContain("<svg");
    const passthrough = "data:image/png;base64,AAAA";
    expect(renderQrDataUri(passthrough)).toBe(passthrough);
    // Larger payload still encodes within supported versions.
    const long = renderQrSvg("https://ovo.example/" + "a".repeat(300));
    expect(long).toContain("<svg");
  });
});

describe("adapter payload formatting/parsing (no network)", () => {
  it("Telegram parses updates/attachments/replies and formats send payloads", () => {
    const adapter = new TelegramAdapter();
    const event = adapter.parseInbound(
      {
        update_id: 10,
        message: {
          message_id: 55,
          chat: { id: -1001, type: "supergroup" },
          from: { id: 99, first_name: "Alice" },
          text: "look at this",
          entities: [{ type: "mention" }],
          photo: [{ file_id: "small" }, { file_id: "big" }],
          reply_to_message: {
            message_id: 44,
            text: "earlier",
            photo: [{ file_id: "old" }],
          },
        },
      },
      { bot_token: "t", bot_username: "OvOBot" },
    );
    expect(event).not.toBeNull();
    expect(event?.isGroup).toBe(true);
    expect(event?.mentionedBot).toBe(true);
    expect(event?.externalChatId).toBe("-1001");
    expect(event?.externalUserId).toBe("99");
    expect(event?.attachments[0]).toMatchObject({
      kind: "image",
      fileId: "big",
    });
    expect(event?.replyToMessageId).toBe("44");
    expect(event?.quotedMessage?.attachments?.[0]?.fileId).toBe("old");

    const callback = adapter.parseInbound(
      {
        update_id: 11,
        callback_query: {
          id: "cb-1",
          data: "ovo:approval:ap-1:approved",
          from: { id: 99, first_name: "Alice" },
          message: { message_id: 56, chat: { id: 99, type: "private" } },
        },
      },
      {},
    );
    expect(callback?.callbackData).toBe("ovo:approval:ap-1:approved");
    expect(callback?.isGroup).toBe(false);

    const payload = adapter.buildSendMessagePayload({
      chatId: "-1001",
      text: "reply",
      replyToMessageId: "55",
      replyMarkup: adapter.buildApprovalMarkup("ap-1").replyMarkup,
    });
    expect(payload.chat_id).toBe("-1001");
    expect(payload.reply_to_message_id).toBe(55);
    expect(payload.allow_sending_without_reply).toBe(true);
    expect(JSON.stringify(payload.reply_markup)).toContain(
      "ovo:approval:ap-1:approved",
    );
  });

  it("Discord parses MESSAGE_CREATE and component interactions and formats payloads", () => {
    const adapter = new DiscordAdapter();
    const messageEvent = adapter.parseInbound(
      {
        t: "MESSAGE_CREATE",
        d: {
          id: "msg-1",
          channel_id: "chan-1",
          guild_id: "guild-1",
          author: { id: "u-1", username: "alice", bot: false },
          content: "<@bot-1> hello",
          mentions: [{ id: "bot-1" }],
          attachments: [
            {
              url: "https://cdn.example/img.png",
              filename: "img.png",
              content_type: "image/png",
            },
          ],
          message_reference: { message_id: "prev-1" },
          referenced_message: { id: "prev-1", content: "earlier" },
        },
      },
      { bot_user_id: "bot-1" },
    );
    expect(messageEvent?.isGroup).toBe(true);
    expect(messageEvent?.mentionedBot).toBe(true);
    expect(messageEvent?.externalChatId).toBe("chan-1");
    expect(messageEvent?.attachments[0]?.kind).toBe("image");
    expect(messageEvent?.replyToMessageId).toBe("prev-1");

    const component = adapter.parseInbound(
      {
        t: "INTERACTION_CREATE",
        d: {
          id: "inter-1",
          type: 3,
          channel_id: "chan-1",
          guild_id: "guild-1",
          member: { user: { id: "u-2", username: "bob" } },
          data: { custom_id: "ovo:approval:ap-2:rejected" },
          message: { id: "msg-2" },
        },
      },
      {},
    );
    expect(component?.callbackData).toBe("ovo:approval:ap-2:rejected");
    expect(component?.externalUserId).toBe("u-2");

    const payload = adapter.buildSendMessagePayload({
      chatId: "chan-1",
      text: "hello",
      replyToMessageId: "msg-1",
      components: adapter.buildApprovalMarkup("ap-2").components,
    });
    expect(payload.content).toBe("hello");
    expect(payload.message_reference).toEqual({
      message_id: "msg-1",
      fail_if_not_exists: false,
    });
    expect(JSON.stringify(payload.components)).toContain(
      "ovo:approval:ap-2:approved",
    );
  });

  it("Slack parses Socket Mode envelopes and Block Kit approval actions", () => {
    const adapter = new SlackAdapter();
    const messageEvent = adapter.parseInbound(
      {
        type: "events_api",
        envelope_id: "env-1",
        payload: {
          type: "event_callback",
          event: {
            type: "message",
            channel: "C123",
            channel_type: "channel",
            user: "U1",
            user_name: "alice",
            text: "<@UBOT> hi",
            ts: "1700000000.000100",
            thread_ts: "1699999999.000001",
            files: [
              {
                url_private_download: "https://files.slack.com/a.png",
                name: "a.png",
                mimetype: "image/png",
              },
            ],
          },
        },
      },
      { bot_user_id: "UBOT" },
    );
    expect(messageEvent?.isGroup).toBe(true);
    expect(messageEvent?.mentionedBot).toBe(true);
    expect(messageEvent?.externalChatId).toBe("C123");
    expect(messageEvent?.attachments[0]?.kind).toBe("image");
    expect(messageEvent?.replyToMessageId).toBe("1699999999.000001");

    const actionEvent = adapter.parseInbound(
      {
        type: "interactive",
        envelope_id: "env-2",
        payload: {
          type: "block_actions",
          user: { id: "U1", name: "alice" },
          channel: { id: "C123" },
          message: { ts: "1700000000.000100" },
          actions: [
            {
              action_id: "ovo_approval_approved",
              value: "ap-3",
            },
          ],
        },
      },
      {},
    );
    expect(actionEvent?.callbackData).toBe("ovo:approval:ap-3:approved");

    const payload = adapter.buildPostMessagePayload({
      chatId: "C123",
      text: "reply",
      threadTs: "1700000000.000100",
      replyMarkup: adapter.buildApprovalMarkup("ap-3").replyMarkup,
    });
    expect(payload.channel).toBe("C123");
    expect(payload.thread_ts).toBe("1700000000.000100");
    expect(JSON.stringify(payload.blocks)).toContain("ovo_approval_rejected");
  });

  it("WeCom builds subscribe/send frames and parses AI Bot WS message callbacks", () => {
    const adapter = new WeComAdapter();
    const subscribe = buildWeComSubscribeFrame({
      bot_id: "bot-123",
      secret: "sec-456",
    });
    expect(subscribe.cmd).toBe("aibot_subscribe");
    expect(subscribe.body).toMatchObject({
      bot_id: "bot-123",
      secret: "sec-456",
    });
    const sendFrame = buildWeComSendFrame({
      chatId: "chat-1",
      text: "hello",
    });
    expect(sendFrame.cmd).toBe("aibot_send_msg");
    expect(sendFrame.body).toMatchObject({
      chatid: "chat-1",
      msgtype: "markdown",
      markdown: { content: "hello" },
    });

    const event = adapter.parseFrame(
      JSON.stringify({
        cmd: "aibot_msg_callback",
        headers: { req_id: "req-1" },
        body: {
          msgid: "m-1",
          chatid: "chat-1",
          chattype: "group",
          from: { userid: "wx-user-1", name: "Alice" },
          text: { content: "@OvO help" },
          image: { url: "https://example.com/pic.jpg" },
        },
      }),
      {},
    );
    expect(event).not.toBeNull();
    expect(event?.kind).toBe("wecom");
    expect(event?.isGroup).toBe(true);
    expect(event?.externalChatId).toBe("chat-1");
    expect(event?.externalUserId).toBe("wx-user-1");
    expect(event?.text).toBe("@OvO help");
    expect(event?.attachments[0]?.kind).toBe("image");
    expect(event?.platformMessageId).toBe("m-1");
  });

  it("WeChat iLink parses messages, builds send payload, and uses injected transport without network", async () => {
    const parsed = parseIlinkInboundMessage({
      message_id: "wm-1",
      from_user_id: "wx-u1",
      to_user_id: "wx-bot",
      context_token: "ctx-1",
      item_list: [
        { type: 1, text_item: { text: "hello" } },
        {
          type: 2,
          image_item: { url: "https://example.com/wx.jpg", filename: "wx.jpg" },
        },
      ],
    });
    expect(parsed?.messageId).toBe("wm-1");
    expect(parsed?.text).toBe("hello");
    expect(parsed?.contextToken).toBe("ctx-1");
    expect(parsed?.attachments[0]?.kind).toBe("image");

    const adapter = new WeChatILinkAdapter();
    const event = adapter.parseInbound({
      message_id: "wm-2",
      from_user_id: "wx-u1",
      item_list: [{ type: 1, text_item: { text: "hi" } }],
    });
    expect(event?.kind).toBe("wechat_ilink");
    expect(event?.isGroup).toBe(false);
    expect(event?.externalChatId).toBe("wx-u1");

    const updates = parseIlinkUpdatesResponse(
      {
        get_updates_buf: "cursor-2",
        msgs: [
          {
            message_id: "wm-3",
            from_user_id: "wx-u2",
            item_list: [{ type: 1, text_item: { text: "yo" } }],
          },
        ],
      },
      "cursor-1",
    );
    expect(updates.getUpdatesBuf).toBe("cursor-2");
    expect(updates.messages).toHaveLength(1);

    const sendPayload = buildIlinkSendPayload({
      toUserId: "wx-u1",
      contextToken: "ctx-1",
      text: "reply",
      clientId: "ovo-test",
    });
    expect(JSON.stringify(sendPayload)).toContain("reply");
    expect(JSON.stringify(sendPayload)).toContain("ctx-1");

    const transport = vi.fn<ChannelHttpTransport>(async (request) => {
      if (request.url.includes("get_bot_qrcode")) {
        return {
          status: 200,
          json: { qrcode: "qr-raw", qrcode_img_content: "https://qr.example/x" },
        };
      }
      if (request.url.includes("sendmessage")) {
        return { status: 200, json: { errcode: 0 } };
      }
      return { status: 200, json: {} };
    });
    const client = new WeChatILinkClient({ transport });
    const qr = await client.getBotQrcode();
    expect(qr.qrcode).toBe("qr-raw");
    expect(renderQrDataUri(qr.qrcodeImgContent)).toContain("data:image/svg+xml");
    const sent = await client.sendMessage({
      botToken: "bot-token",
      toUserId: "wx-u1",
      contextToken: "ctx-1",
      text: "hello from test",
    });
    expect(sent).toBeTruthy();
    const sendCall = transport.mock.calls.find(([request]) =>
      request.url.includes("sendmessage"),
    );
    expect(sendCall?.[0].headers?.Authorization).toBe("Bearer bot-token");
    expect(JSON.stringify(sendCall?.[0].body)).toContain("hello from test");
  });

  it("sanitizes channel configs and validates required credentials", () => {
    const sanitized = sanitizeChannelConfig({
      groupPolicy: "smart_auto",
      cooldownSeconds: 45,
      bot_token: "secret-token",
      app_token: "secret-app",
      secret: "secret-wecom",
      api_key: "secret-key",
      bot_username: "OvOBot",
    });
    expect(sanitized).toEqual({
      groupPolicy: "smart_auto",
      cooldownSeconds: 45,
      bot_username: "OvOBot",
    });
    expect(hasRequiredCredentials("telegram", { bot_token: "x" })).toBe(true);
    expect(hasRequiredCredentials("slack", { bot_token: "x" })).toBe(false);
    expect(hasRequiredCredentials("wecom", { bot_id: "b", secret: "s" })).toBe(true);
  });
});
