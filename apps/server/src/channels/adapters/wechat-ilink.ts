import { randomBytes } from "node:crypto";
import { and, desc, eq, isNull } from "drizzle-orm";
import { db } from "../../db/index.js";
import { getRedisClient, withRedisLock } from "../../infra/redis.js";
import { channelConnections, type ChannelConnection } from "../../db/schema.js";
import { decryptAtRest, encryptAtRest, sha256Hex } from "../../lib/crypto.js";
import { renderQrDataUri } from "../qr-svg.js";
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

export const ILINK_BASE_URL = "https://ilinkai.weixin.qq.com";
export const ILINK_BOT_TYPE = "3";

export class ILinkAuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ILinkAuthExpiredError";
  }
}

export class ILinkRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ILinkRequestError";
  }
}

function resolveIlinkBaseUrl(raw?: string | null): string {
  const candidate = (raw ?? ILINK_BASE_URL).trim().replace(/\/+$/, "");
  if (!candidate) return ILINK_BASE_URL;
  try {
    const url = new URL(candidate);
    if (url.protocol !== "https:") return ILINK_BASE_URL;
    const host = url.hostname.toLowerCase();
    if (host === "ilinkai.weixin.qq.com" || host.endsWith(".weixin.qq.com")) {
      return candidate;
    }
  } catch {
    // fall through
  }
  return ILINK_BASE_URL;
}

function wechatUinHeader(): string {
  const value = randomBytes(4).readUInt32BE(0).toString(10);
  return Buffer.from(value, "ascii").toString("base64");
}

export function buildIlinkHeaders(
  botToken?: string | null,
  extra: Record<string, string> = {},
): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "X-WECHAT-UIN": wechatUinHeader(),
    ...extra,
  };
  if (botToken) {
    headers.AuthorizationType = "ilink_bot_token";
    headers.Authorization = `Bearer ${botToken}`;
  }
  return headers;
}

export interface ILinkQrCode {
  qrcode: string;
  qrcodeImgContent: string;
}

export interface ILinkQrStatus {
  status: "wait" | "scaned" | "confirmed" | "expired";
  botToken?: string;
  ilinkBotId?: string;
  ilinkUserId?: string;
  baseUrl?: string;
}

export interface ILinkInboundMessage {
  messageId: string;
  fromUserId: string;
  toUserId?: string;
  contextToken?: string;
  text: string;
  attachments: InboundAttachment[];
}

export interface ILinkUpdatesResult {
  messages: ILinkInboundMessage[];
  getUpdatesBuf: string;
  longpollingTimeoutMs?: number;
}

export function buildIlinkSendPayload(input: {
  toUserId: string;
  contextToken: string;
  text: string;
  clientId?: string;
}): Record<string, unknown> {
  return {
    msg: {
      from_user_id: "",
      to_user_id: input.toUserId,
      client_id: input.clientId ?? `ovo-${crypto.randomUUID().slice(0, 16)}`,
      message_type: 2,
      message_state: 2,
      context_token: input.contextToken,
      item_list: [{ type: 1, text_item: { text: input.text } }],
    },
    base_info: { channel_version: "1.0.0" },
  };
}

function parseIlinkAttachments(item: Record<string, unknown>): InboundAttachment[] {
  const out: InboundAttachment[] = [];
  for (const rawEntry of asArray(item.item_list)) {
    const entry = asRecord(rawEntry);
    const type = Number(entry.type);
    if (type === 1) continue;
    const imageItem = asRecord(entry.image_item);
    if (Object.keys(imageItem).length > 0) {
      const url = asString(imageItem.url) || asString(imageItem.cdn_url);
      if (url) {
        out.push({
          kind: "image",
          url,
          filename: asString(imageItem.filename) || "wechat-image.jpg",
          contentType: asString(imageItem.content_type) || "image/jpeg",
        });
      }
      continue;
    }
    const fileItem = asRecord(entry.file_item);
    if (Object.keys(fileItem).length > 0) {
      const url = asString(fileItem.url);
      if (url) {
        out.push({
          kind: "file",
          url,
          filename: asString(fileItem.filename) || "wechat-file",
          contentType: asString(fileItem.content_type) || "application/octet-stream",
        });
      }
    }
  }
  return out;
}

export function parseIlinkInboundMessage(
  rawItem: unknown, replayScope = "",
): ILinkInboundMessage | null {
  const item = asRecord(rawItem);
  const fromUserId = asString(item.from_user_id);
  if (!fromUserId) return null;
  const texts: string[] = [];
  for (const rawEntry of asArray(item.item_list)) {
    const entry = asRecord(rawEntry);
    if (Number(entry.type) === 1) {
      const textItem = asRecord(entry.text_item);
      const chunk = asString(textItem.text);
      if (chunk) texts.push(chunk);
    }
  }
  const attachments = parseIlinkAttachments(item);
  const text = texts.join("\n").trim();
  if (!text && attachments.length === 0) return null;
  const rawId =
    asString(item.message_id) ||
    asString(item.client_id) ||
    asString(item.seq) ||
    sha256Hex(JSON.stringify([replayScope, item]));
  return {
    messageId: rawId,
    fromUserId,
    toUserId: asString(item.to_user_id) || undefined,
    contextToken: asString(item.context_token) || undefined,
    text,
    attachments,
  };
}

export function parseIlinkUpdatesResponse(
  data: Record<string, unknown>,
  previousCursor: string,
): ILinkUpdatesResult {
  const messages: ILinkInboundMessage[] = [];
  for (const [index, raw] of asArray(data.msgs).entries()) {
    const parsed = parseIlinkInboundMessage(raw, `${previousCursor}:${index}`);
    if (parsed) messages.push(parsed);
  }
  const nextBuf = asString(data.get_updates_buf);
  const timeout = data.longpolling_timeout_ms;
  return {
    messages,
    getUpdatesBuf: nextBuf || previousCursor,
    longpollingTimeoutMs:
      typeof timeout === "number" && Number.isFinite(timeout)
        ? timeout
        : undefined,
  };
}

export class WeChatILinkClient {
  constructor(
    private readonly options: {
      transport?: ChannelHttpTransport;
      baseUrl?: string;
    } = {},
  ) {}

  private get transport(): ChannelHttpTransport {
    return this.options.transport ?? defaultHttpTransport;
  }

  private base(baseUrl?: string | null): string {
    return resolveIlinkBaseUrl(baseUrl ?? this.options.baseUrl);
  }

  async getBotQrcode(baseUrl?: string | null): Promise<ILinkQrCode> {
    const response = await this.transport({
      url: `${this.base(baseUrl)}/ilink/bot/get_bot_qrcode?bot_type=${ILINK_BOT_TYPE}`,
      method: "GET",
      headers: buildIlinkHeaders(),
      timeoutMs: 15_000,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new ILinkRequestError(`get_bot_qrcode failed (${response.status})`);
    }
    const data = asRecord(response.json);
    const qrcode = asString(data.qrcode);
    const qrcodeImgContent = asString(data.qrcode_img_content);
    if (!qrcode || !qrcodeImgContent) {
      throw new ILinkRequestError("get_bot_qrcode returned invalid payload");
    }
    return { qrcode, qrcodeImgContent };
  }

  async getQrcodeStatus(
    qrcode: string,
    baseUrl?: string | null,
  ): Promise<ILinkQrStatus> {
    const response = await this.transport({
      url: `${this.base(baseUrl)}/ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`,
      method: "GET",
      headers: buildIlinkHeaders(null, { "iLink-App-ClientVersion": "1" }),
      timeoutMs: 40_000,
    });
    if (response.status < 200 || response.status >= 300) {
      throw new ILinkRequestError(`get_qrcode_status failed (${response.status})`);
    }
    const data = asRecord(response.json);
    const rawStatus = asString(data.status) || "wait";
    const status =
      rawStatus === "scaned" ||
      rawStatus === "confirmed" ||
      rawStatus === "expired"
        ? rawStatus
        : "wait";
    return {
      status,
      botToken: asString(data.bot_token) || undefined,
      ilinkBotId: asString(data.ilink_bot_id) || undefined,
      ilinkUserId: asString(data.ilink_user_id) || undefined,
      baseUrl: asString(data.baseurl) || undefined,
    };
  }

  private async postIlinkJson(input: {
    path: string;
    label: string;
    botToken: string;
    body: Record<string, unknown>;
    baseUrl?: string | null;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>> {
    const response = await this.transport({
      url: `${this.base(input.baseUrl)}${input.path}`,
      method: "POST",
      headers: buildIlinkHeaders(input.botToken),
      body: input.body,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
    });
    if (response.status === 401 || response.status === 403) {
      throw new ILinkAuthExpiredError(
        `WeChat iLink unauthorized (${response.status})`,
      );
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ILinkRequestError(`${input.label} failed (${response.status})`);
    }
    const data = asRecord(response.json);
    const errcode = data.errcode ?? data.ret;
    if (typeof errcode === "number" && errcode !== 0) {
      if (errcode === -14 || errcode === 401 || errcode === 403) {
        throw new ILinkAuthExpiredError(
          asString(data.errmsg) || `WeChat iLink session expired (${errcode})`,
        );
      }
      throw new ILinkRequestError(
        asString(data.errmsg) || `${input.label} error (${errcode})`,
      );
    }
    return data;
  }

  async getUpdates(input: {
    botToken: string;
    cursor: string;
    baseUrl?: string | null;
    signal?: AbortSignal;
  }): Promise<ILinkUpdatesResult> {
    const data = await this.postIlinkJson({
      path: "/ilink/bot/getupdates",
      label: "getupdates",
      botToken: input.botToken,
      body: {
        get_updates_buf: input.cursor,
        base_info: { channel_version: "1.0.0" },
      },
      baseUrl: input.baseUrl,
      signal: input.signal,
      timeoutMs: 45_000,
    });
    return parseIlinkUpdatesResponse(data, input.cursor);
  }

  async sendMessage(input: {
    botToken: string;
    toUserId: string;
    contextToken: string;
    text: string;
    clientId?: string;
    baseUrl?: string | null;
  }): Promise<string> {
    const payload = buildIlinkSendPayload(input);
    await this.postIlinkJson({
      path: "/ilink/bot/sendmessage",
      label: "sendmessage",
      botToken: input.botToken,
      body: payload,
      baseUrl: input.baseUrl,
      timeoutMs: 20_000,
    });
    const msg = asRecord(payload.msg);
    return asString(msg.client_id);
  }
}

function ilinkMessageToEvent(item: ILinkInboundMessage): ChannelInboundEvent {
  return {
    kind: "wechat_ilink",
    externalChatId: item.fromUserId,
    isGroup: false,
    externalUserId: item.fromUserId,
    displayName: item.fromUserId,
    text: item.text,
    mentionedBot: true,
    platformMessageId: item.messageId,
    attachments: item.attachments,
    raw: { contextToken: item.contextToken ?? "" },
  };
}

export class WeChatILinkAdapter implements ChannelAdapter {
  readonly kind = "wechat_ilink" as const;
  readonly client: WeChatILinkClient;

  constructor(options: { transport?: ChannelHttpTransport; baseUrl?: string } = {}) {
    this.client = new WeChatILinkClient(options);
  }

  parseInbound(
    payload: unknown,
    _credentials: Record<string, unknown> = {},
  ): ChannelInboundEvent | null {
    const item = parseIlinkInboundMessage(payload);
    return item ? ilinkMessageToEvent(item) : null;
  }

  async send(
    credentials: Record<string, unknown>,
    outbound: ChannelOutbound,
    options: { transport?: ChannelHttpTransport } = {},
  ): Promise<ChannelSendResult> {
    const botToken = getString(credentials, "bot_token");
    if (!botToken) return { ok: false, error: "wechat_bot_token_missing" };
    const client = options.transport
      ? new WeChatILinkClient({ transport: options.transport })
      : this.client;
    try {
      const messageId = await client.sendMessage({
        botToken,
        toUserId: outbound.chatId,
        contextToken:
          outbound.contextToken ?? getString(credentials, "last_context_token"),
        text: outbound.text,
        baseUrl: getString(credentials, "base_url") || undefined,
      });
      return { ok: true, status: 200, messageId };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.name : "wechat_send_failed",
      };
    }
  }

  async start(ctx: AdapterStartContext): Promise<void> {
    let credentials = { ...ctx.credentials };
    const botToken = getString(credentials, "bot_token");
    if (!botToken) return;
    let cursor = getString(credentials, "get_updates_buf");
    const baseUrl = getString(credentials, "base_url") || undefined;
    let backoffMs = 2_000;

    while (!ctx.signal.aborted) {
      let result: ILinkUpdatesResult;
      try {
        const client = ctx.transport
          ? new WeChatILinkClient({ transport: ctx.transport })
          : this.client;
        result = await client.getUpdates({
          botToken,
          cursor,
          baseUrl,
          signal: ctx.signal,
        });
      } catch (error) {
        if (ctx.signal.aborted) return;
        if (error instanceof ILinkAuthExpiredError) {
          throw new ChannelFatalError(error.message);
        }
        if (error instanceof Error && error.name === "AbortError") return;
        await sleepAbortable(backoffMs, ctx.signal);
        backoffMs = Math.min(30_000, backoffMs * 2);
        continue;
      }
      backoffMs = 2_000;

      const paired = getString(credentials, "ilink_user_id");
      let context: ILinkInboundMessage | undefined;
      for (const message of result.messages) {
        await ctx.onEvent(ilinkMessageToEvent(message));
        if (message.contextToken && (!paired || message.fromUserId === paired)) context = message;
      }
      const cursorChanged = result.getUpdatesBuf !== cursor;
      if (cursorChanged || (context && (context.contextToken !== credentials.last_context_token
          || context.fromUserId !== credentials.last_context_user_id))) {
        credentials = await ctx.updateCredentials({
          get_updates_buf: result.getUpdatesBuf,
          ...(context ? { last_context_token: context.contextToken, last_context_user_id: context.fromUserId } : {}),
        });
        cursor = result.getUpdatesBuf;
      }

      if (result.messages.length === 0 && !cursorChanged) {
        await sleepAbortable(500, ctx.signal);
      }
    }
  }
}

export interface PersonalWechatConnectionSummary {
  id: string;
  channelType: "wechat_ilink";
  name: string;
  status: string;
  configJson: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

export async function upsertPersonalWechatConnection(
  userId: string,
  credentials: Record<string, unknown>,
): Promise<ChannelConnection> {
  const encryptedCredentials = encryptAtRest(JSON.stringify(credentials));
  const existingRows = await db
    .select()
    .from(channelConnections)
    .where(
      and(
        eq(channelConnections.userId, userId),
        eq(channelConnections.channelType, "wechat_ilink"),
        isNull(channelConnections.orgId),
      ),
    )
    .orderBy(desc(channelConnections.createdAt))
    .limit(1);
  const existing = existingRows[0];
  const configJson = {
    ...(existing?.configJson ?? {}),
    ilink_user_id: getString(credentials, "ilink_user_id") || null,
    ilink_bot_id: getString(credentials, "ilink_bot_id") || null,
  };
  if (existing) {
    const [updated] = await db
      .update(channelConnections)
      .set({
        encryptedCredentials,
        status: "connected",
        configJson,
        updatedAt: new Date(),
      })
      .where(eq(channelConnections.id, existing.id))
      .returning();
    return updated!;
  }
  const [created] = await db
    .insert(channelConnections)
    .values({
      userId,
      orgId: null,
      channelType: "wechat_ilink",
      name: "Personal WeChat",
      status: "connected",
      configJson,
      encryptedCredentials,
    })
    .returning();
  return created!;
}

export function decryptConnectionCredentials(
  encrypted: string | null | undefined,
): Record<string, unknown> {
  if (!encrypted) return {};
  try {
    const parsed = JSON.parse(decryptAtRest(encrypted)) as unknown;
    return parsed && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

interface QrSessionRecord {
  sessionId: string;
  userId: string;
  qrcode: string;
  expiresAt: number;
}

function qrKey(userId: string) {
  return "ovo:channels:wechat:qr:" + sha256Hex(userId);
}

async function qrSessions(userId: string): Promise<QrSessionRecord[]> {
  const value = await getRedisClient().get(qrKey(userId));
  return value ? JSON.parse(decryptAtRest(value)) : [];
}

export class WeChatQrManager {
  private readonly client: WeChatILinkClient;
  private readonly clock: () => number;
  private readonly ttlMs: number;

  constructor(options: {
    client?: WeChatILinkClient;
    transport?: ChannelHttpTransport;
    clock?: () => number;
    ttlMs?: number;
  } = {}) {
    this.client =
      options.client ??
      new WeChatILinkClient({
        transport: options.transport,
      });
    this.clock = options.clock ?? (() => Date.now());
    this.ttlMs = options.ttlMs ?? 5 * 60_000;
  }

  async startQr(userId: string): Promise<{
    sessionId: string;
    qrcodeDataUri: string;
    qrcodeUrl: string;
    expiresAt: string;
  }> {
    const qr = await this.client.getBotQrcode();
    const qrcodeDataUri = renderQrDataUri(qr.qrcodeImgContent);
    const sessionId = crypto.randomUUID();
    const expiresAtMs = this.clock() + this.ttlMs;
    const key = qrKey(userId);
    await withRedisLock(key + ":lock", async () => {
      const active = (await qrSessions(userId)).filter(record => record.expiresAt > this.clock());
      active.push({ sessionId, userId, qrcode: qr.qrcode, expiresAt: expiresAtMs });
      await getRedisClient().set(key, encryptAtRest(JSON.stringify(active)), "PX", this.ttlMs);
    });
    return {
      sessionId,
      qrcodeDataUri,
      qrcodeUrl: qr.qrcodeImgContent,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async pollQr(
    userId: string,
    sessionId: string,
  ): Promise<{
    status: "wait" | "scaned" | "confirmed" | "expired" | "not_found";
    connectionId?: string;
    connection?: PersonalWechatConnectionSummary;
  }> {
    const key = qrKey(userId);
    const find = async () => (await qrSessions(userId)).find(s => s.sessionId === sessionId && s.userId === userId);
    const session = await find();
    if (!session) return { status: "not_found" };
    if (this.clock() >= session.expiresAt) return { status: "expired" };
    const polled = await this.client.getQrcodeStatus(session.qrcode);
    if (polled.status !== "confirmed") return { status: polled.status };
    if (!polled.botToken) throw new ILinkRequestError("Missing confirmation token");
    const credentials: Record<string, unknown> = {
      mode: "ilink",
      bot_token: polled.botToken,
      ilink_bot_id: polled.ilinkBotId ?? null,
      ilink_user_id: polled.ilinkUserId ?? null,
      base_url: resolveIlinkBaseUrl(polled.baseUrl),
      get_updates_buf: "",
      last_context_token: null,
      last_error: null,
    };
    // Do not hold the lock during the provider's long poll. Deleting a
    // connection while the poll is outstanding must invalidate its result.
    return withRedisLock(key + ":lock", async () => {
      const current = await find();
      if (!current) return { status: "not_found" as const };
      if (this.clock() >= current.expiresAt) return { status: "expired" as const };
      const row = await upsertPersonalWechatConnection(userId, credentials);
      await getRedisClient().del(key);
      return {
        status: "confirmed" as const, connectionId: row.id,
        connection: {
          id: row.id, channelType: "wechat_ilink" as const, name: row.name, status: row.status,
          configJson: row.configJson, createdAt: row.createdAt, updatedAt: row.updatedAt,
        },
      };
    }, { renew: true });
  }

  async clearSessionsForUser(userId: string): Promise<void> {
    const key = qrKey(userId);
    await withRedisLock(key + ":lock", () => getRedisClient().del(key));
  }
}

export const wechatIlinkAdapter = new WeChatILinkAdapter();
export const wechatQrManager = new WeChatQrManager();
