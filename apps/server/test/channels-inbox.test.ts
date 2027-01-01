import { describe, expect, it } from "vitest";
import { slackAdapter } from "../src/channels/adapters/slack.js";
import { ChannelInbox, isChannelRunAuthorized, matchesPersonalWechat, receiptKey, recordChannelResult } from "../src/channels/inbox.js";
import type { ChannelInboundEvent } from "../src/channels/types.js";

const baseEvent = (overrides: Partial<ChannelInboundEvent> = {}): ChannelInboundEvent => ({
  kind: "slack", externalChatId: "C123", isGroup: true, externalUserId: "U123",
  displayName: "Alice", text: "hello", mentionedBot: true,
  platformMessageId: "1700000000.000100", attachments: [], raw: {}, ...overrides,
});

function mustKey(connectionId: string, event: ChannelInboundEvent) {
  const key = receiptKey(connectionId, event);
  if (!key) throw new Error("Expected non-null receipt key");
  return key;
}
function parseSlack(payload: unknown): ChannelInboundEvent {
  const event = slackAdapter.parseInbound(payload);
  if (!event) throw new Error("Expected Slack inbound event");
  return event;
}

describe("channel inbox receiptKey", () => {
  it("deduplicates Slack Socket Mode messages across envelope_id retries and HTTP delivery", () => {
    const inner = {
      type: "event_callback",
      event: { type: "app_mention", channel: "C123", user: "U123", text: "<@B1> hi", ts: "1700.1" },
    };
    const e1 = parseSlack({ type: "events_api", envelope_id: "env-1", payload: inner });
    const e2 = parseSlack({ type: "events_api", envelope_id: "env-2", payload: inner });
    const http = parseSlack(inner);
    expect(e1.callbackQueryId).toBe("env-1");
    expect(e2.callbackQueryId).toBe("env-2");
    const k1 = mustKey("conn-1", e1);
    expect(k1.id).toMatch(/^[0-9a-f]{64}$/);
    expect(k1.lane).toMatch(/^[0-9a-f]{64}$/);
    expect(k1.id).not.toBe(k1.lane);
    expect(mustKey("conn-1", e2)).toEqual(k1);
    expect(mustKey("conn-1", http)).toEqual(k1);
  });

  it("separates interactions from messages on one lane and dedupes by trigger_id", () => {
    const msgKey = mustKey("conn-1", baseEvent({ platformMessageId: "same-id" }));
    const clickKey = mustKey("conn-1", baseEvent({ platformMessageId: "same-id", callbackData: "ok", callbackQueryId: "same-id" }));
    expect(clickKey.lane).toBe(msgKey.lane);
    expect(clickKey.id).not.toBe(msgKey.id);
    const block = (triggerId: string) => ({
      type: "block_actions", trigger_id: triggerId, user: { id: "U123", name: "alice" },
      channel: { id: "C123" }, message: { ts: "1700.1" }, actions: [{ action_id: "a1", value: "approve" }],
    });
    const ka1 = mustKey("conn-1", parseSlack({ type: "interactive", envelope_id: "env-a", payload: block("trig-1") }));
    const ka1Retry = mustKey("conn-1", parseSlack({ type: "interactive", envelope_id: "env-b", payload: block("trig-1") }));
    const ka2 = mustKey("conn-1", parseSlack({ type: "interactive", envelope_id: "env-c", payload: block("trig-2") }));
    expect(ka1Retry).toEqual(ka1);
    expect(ka2.lane).toBe(ka1.lane);
    expect(ka2.id).not.toBe(ka1.id);
  });

  it("isolates lanes across connection, kind, chat, and delimiter splicing", () => {
    const base = mustKey("conn-1", baseEvent());
    expect(mustKey("conn-2", baseEvent()).lane).not.toBe(base.lane);
    expect(mustKey("conn-1", baseEvent({ kind: "wechat_ilink" })).lane).not.toBe(base.lane);
    expect(mustKey("conn-1", baseEvent({ externalChatId: "C999" })).lane).not.toBe(base.lane);
    const otherMsg = mustKey("conn-1", baseEvent({ externalUserId: "U999", platformMessageId: "1700.2" }));
    expect(otherMsg.lane).toBe(base.lane);
    expect(otherMsg.id).not.toBe(base.id);
    const spliceA = mustKey("a:b", baseEvent({ externalChatId: "c" }));
    const spliceB = mustKey("a", baseEvent({ externalChatId: "b:c" }));
    expect(spliceA.lane).not.toBe(spliceB.lane);
    expect(spliceA.id).not.toBe(spliceB.id);
  });

  it("fails closed when required transport identity fields are missing", () => {
    expect(receiptKey("conn-1", baseEvent({ externalChatId: "" }))).toBeNull();
    expect(receiptKey("conn-1", baseEvent({ externalUserId: "" }))).toBeNull();
    expect(receiptKey("conn-1", baseEvent({ platformMessageId: "", callbackQueryId: "env-1" }))).toBeNull();
    expect(receiptKey("conn-1", baseEvent({ callbackData: "act", callbackQueryId: "" }))).toBeNull();
    expect(receiptKey("conn-1", baseEvent({ callbackData: "", platformMessageId: "1700.1" }))).toBeNull();
    const missingUser = parseSlack({
      type: "events_api", envelope_id: "env-x",
      payload: { type: "event_callback", event: { type: "message", channel: "C123", text: "hi", ts: "1700.9" } },
    });
    expect(receiptKey("conn-1", missingUser)).toBeNull();
  });
});

describe("channel inbox personal WeChat & non-channel guards", () => {
  it("enforces owner, ilink_user_id pinning, identity conflict, and bind_token fallback", () => {
    const paired = { ilink_user_id: "wx-owner" };
    const bindId = { userId: "u1", metadataJson: { linkedVia: "bind_token" } };
    expect(matchesPersonalWechat("u1", paired, "wx-owner")).toBe(true);
    expect(matchesPersonalWechat("u1", paired, "wx-owner", { userId: null, metadataJson: {} })).toBe(true);
    expect(matchesPersonalWechat("u1", paired, "wx-owner", { userId: "u1", metadataJson: { linkedVia: "qr" } })).toBe(true);
    expect(matchesPersonalWechat("u1", paired, "wx-owner", { userId: "u2", metadataJson: { linkedVia: "qr" } })).toBe(false);
    expect(matchesPersonalWechat("u1", paired, "wx-other", bindId)).toBe(false);
    expect(matchesPersonalWechat(null, paired, "wx-owner")).toBe(false);
    expect(matchesPersonalWechat("", paired, "wx-owner")).toBe(false);
    expect(matchesPersonalWechat("u1", paired, "")).toBe(false);
    expect(matchesPersonalWechat("u1", {}, "wx-legacy", bindId)).toBe(true);
    expect(matchesPersonalWechat("u1", { ilink_user_id: "" }, "wx-legacy", bindId)).toBe(true);
    expect(matchesPersonalWechat("u1", {}, "wx-legacy")).toBe(false);
    expect(matchesPersonalWechat("u1", {}, "wx-legacy", { userId: null, metadataJson: { linkedVia: "bind_token" } })).toBe(false);
    expect(matchesPersonalWechat("u1", {}, "wx-legacy", { userId: "u2", metadataJson: { linkedVia: "bind_token" } })).toBe(false);
    expect(matchesPersonalWechat("u1", {}, "wx-legacy", { userId: "u1", metadataJson: { linkedVia: "qr" } })).toBe(false);
    expect(matchesPersonalWechat("u1", {}, "wx-legacy", { userId: "u1", metadataJson: {} })).toBe(false);
    expect(matchesPersonalWechat("u1", { ilink_user_id: "" }, "", bindId)).toBe(false);
  });

  it("bypasses channel receipt checks for non-channel runs and ignores stopped wake()", async () => {
    expect(await isChannelRunAuthorized({ sourceRef: null, userId: "u1", conversationId: "c1" })).toBe(true);
    expect(await isChannelRunAuthorized({ sourceRef: "xchannel:abc", userId: "u1", conversationId: "c1" })).toBe(true);
    const res = recordChannelResult({ id: "r1", sourceRef: "web:channel:1", userId: "u1", conversationId: "c1" }, "completed", "ok");
    await expect(res).resolves.toBeUndefined();
    let calls = 0;
    const worker = new ChannelInbox(async () => { calls += 1; return { reason: "ok" }; });
    worker.wake(); worker.stop(); worker.wake();
    expect(calls).toBe(0);
  });
});
