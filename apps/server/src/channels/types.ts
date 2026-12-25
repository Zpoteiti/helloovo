import type { GroupPolicy, ModelRef } from "@helloovo/shared";
import type { Conversation, PendingApproval } from "../db/schema.js";

export type ChannelKind = "wechat_ilink" | "wecom" | "slack" | "telegram" | "discord";

export class ChannelFatalError extends Error {
  readonly fatal = true;
  constructor(message: string) {
    super(message);
    this.name = "ChannelFatalError";
  }
}

export const ORG_CHANNEL_KINDS: readonly ChannelKind[] = [
  "discord",
  "telegram",
  "slack",
  "wecom",
] as const;

export interface InboundAttachment {
  kind: "image" | "file";
  url?: string;
  fileId?: string;
  filename?: string;
  contentType?: string;
}

export interface QuotedMessageInfo {
  messageId?: string;
  text?: string;
  attachments?: InboundAttachment[];
}

export interface ChannelInboundEvent {
  kind: ChannelKind;
  externalChatId: string;
  isGroup: boolean;
  externalUserId: string;
  displayName: string;
  text: string;
  mentionedBot: boolean;
  platformMessageId: string;
  attachments: InboundAttachment[];
  callbackData?: string;
  callbackQueryId?: string;
  replyToMessageId?: string;
  quotedMessage?: QuotedMessageInfo;
  raw?: Record<string, unknown>;
}

export interface ChannelOutbound {
  chatId: string;
  text: string;
  replyToMessageId?: string;
  replyMarkup?: Record<string, unknown>;
  components?: unknown[];
  threadTs?: string;
  quoteText?: string;
  contextToken?: string;
}

export interface ChannelSendResult {
  ok: boolean;
  status?: number;
  messageId?: string;
  error?: string;
  skipped?: boolean;
}

export interface ChannelHttpRequest {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface ChannelHttpResponse {
  status: number;
  json?: unknown;
  text?: string;
}

export type ChannelHttpTransport = (
  request: ChannelHttpRequest,
) => Promise<ChannelHttpResponse>;

export interface AdapterStartContext {
  connectionId: string;
  credentials: Record<string, unknown>;
  signal: AbortSignal;
  onEvent: (event: ChannelInboundEvent) => Promise<void> | void;
  updateCredentials: (
    patch: Record<string, unknown>,
  ) => Promise<Record<string, unknown>>;
  transport?: ChannelHttpTransport;
}

export interface ChannelAdapter {
  readonly kind: ChannelKind;
  parseInbound?(
    payload: unknown,
    credentials?: Record<string, unknown>,
  ): ChannelInboundEvent | null;
  send(
    credentials: Record<string, unknown>,
    outbound: ChannelOutbound,
    options?: { transport?: ChannelHttpTransport; connectionId?: string },
  ): Promise<ChannelSendResult>;
  sendTyping?(
    credentials: Record<string, unknown>,
    chatId: string,
    options?: { transport?: ChannelHttpTransport },
  ): Promise<void>;
  sendAck?(
    credentials: Record<string, unknown>,
    event: ChannelInboundEvent,
    options?: { transport?: ChannelHttpTransport },
  ): Promise<void>;
  buildApprovalMarkup?(
    approvalId: string,
  ): { replyMarkup?: Record<string, unknown>; components?: unknown[] } | null;
  start?(ctx: AdapterStartContext): Promise<void>;
}

export interface ChannelConnectionLike {
  id: string;
  userId: string | null;
  orgId: string | null;
  channelType: ChannelKind;
  name: string;
  status: string;
  configJson: Record<string, unknown>;
  encryptedCredentials: string | null;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ChannelBindingLike {
  id: string;
  conversationId: string;
  channelConnectionId: string;
  channelType: ChannelKind;
  platformConversationId: string;
  orgId: string | null;
  groupPolicy: GroupPolicy;
}

export interface ChannelConversationLike extends Conversation {}

export interface ApprovalCardInput {
  approval: Pick<
    PendingApproval,
    | "id"
    | "runId"
    | "conversationId"
    | "toolCallId"
    | "toolName"
    | "targetDevice"
    | "argumentsJson"
    | "requiredApproverUserId"
    | "expiresAt"
  >;
  conversationTitle?: string | null;
  channelType?: ChannelKind;
}

export interface ChannelModelRefSelection {
  model: ModelRef;
  credentialLabel?: string;
  sourceLabel?: string;
}

export function isChannelKind(value: unknown): value is ChannelKind {
  return (
    value === "wechat_ilink" ||
    value === "wecom" ||
    value === "slack" ||
    value === "telegram" ||
    value === "discord"
  );
}

export function getString(
  record: Record<string, unknown> | null | undefined,
  key: string,
): string {
  const value = record?.[key];
  return typeof value === "string" ? value.trim() : "";
}

export function getBoolean(
  record: Record<string, unknown> | null | undefined,
  key: string,
  fallback = false,
): boolean {
  const value = record?.[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "true", "yes", "on"].includes(normalized)) return true;
    if (["0", "false", "no", "off"].includes(normalized)) return false;
  }
  return fallback;
}

export function getNumber(
  record: Record<string, unknown> | null | undefined,
  key: string,
  fallback: number,
): number {
  const value = record?.[key];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function requiredCredentialsForKind(
  kind: ChannelKind,
): readonly string[] {
  switch (kind) {
    case "discord":
      return ["bot_token"];
    case "telegram":
      return ["bot_token"];
    case "slack":
      return ["bot_token", "app_token"];
    case "wecom":
      return ["bot_id", "secret"];
    case "wechat_ilink":
      return ["bot_token"];
  }
}

export function hasRequiredCredentials(
  kind: ChannelKind,
  credentials: Record<string, unknown> | null | undefined,
): boolean {
  if (!credentials) return false;
  return requiredCredentialsForKind(kind).every(
    (key) => getString(credentials, key).length > 0,
  );
}

/**
 * Redact common secret shapes from error/log text. Tokens must never reach
 * logs or API responses.
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot<redacted>")
    .replace(/xox[abprs]-[A-Za-z0-9-]+/g, "xox<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer <redacted>")
    .replace(/([?&](?:token|secret|key|access_token)=)[^&\s]+/gi, "$1<redacted>")
    .replace(/((?:bot_token|app_token|secret|api_key|token)"\s*:\s*")[^"]+/gi, '$1<redacted>');
}

export function sanitizeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error ?? "unknown error");
  return redactSecrets(raw).slice(0, 300);
}

export function safeJsonParse<T = Record<string, unknown>>(
  raw: string | null | undefined,
): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}
