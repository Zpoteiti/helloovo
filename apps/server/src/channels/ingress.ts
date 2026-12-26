import { and, eq, inArray, or } from "drizzle-orm";
import type { GroupPolicy, ModelRef } from "@helloovo/shared";
import { config } from "../config.js";
import { db, type Database } from "../db/index.js";
import {
  channelConversationBindings,
  channelIdentities,
  conversations,
  members,
  messages,
  modelEndpoints,
  pendingApprovals,
  providerCredentials,
  type Conversation,
  type MessageRow,
  type PendingApproval,
} from "../db/schema.js";
import {
  appendMessage,
  findConversationById,
  listMessages,
} from "../db/conversation-repo.js";
import { compactConversation } from "../agent/compaction.js";
import { eventBus } from "../agent/event-bus.js";
import { startChannelRun } from "../agent/runtime.js";
import { pickDefaultModelIdForCredential } from "../agent/run-resources.js";
import { createLanguageModel } from "../models/registry.js";
import { generateText, Output } from "ai";
import { z } from "zod";
import { requireOrgMember } from "../security/access.js";
import { workspaceStorage, type WorkspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { buildBindUrl, createBindToken } from "./bind-token.js";
import {
  buildAttachmentParts,
  buildChannelMetaPart,
  extractAttachmentRefs,
  findReferencedAttachmentParts,
  ingestInboundAttachments,
  type AttachmentRefPart,
  type ChannelMetaPart,
} from "./attachments.js";
import {
  approvalDecisionConfirmation,
  parseApprovalCallbackData,
  parseApprovalDecisionText,
  resolveApprovalFromChannel,
} from "./approval-adapter.js";
import {
  buildChannelMirrorTitle,
  chunkText,
  sanitizeImOutbound,
  wrapUntrustedExternalSpeaker,
} from "./formatting.js";
import {
  NO_MODEL_VISIBLE_MESSAGE,
  buildModelsMenuService,
  getLastUsedModelForUser,
  listCallableModelsForUser,
  setUserDefaultModel,
  type ModelsMenuService,
} from "./models-menu.js";
import {
  getNumber,
  getString,
  sanitizeErrorMessage,
  type ChannelConnectionLike,
  type ChannelInboundEvent,
  type ChannelKind,
  type ChannelOutbound,
  type ChannelSendResult,
  type InboundAttachment,
} from "./types.js";

export const STATIC_UNLINKED_GROUP_HINT =
  "Please link your HelloOvO account first — DM me /bind to connect your account, then mention me again.";

export const UNLINKED_SPEAKER_TAG = "untrusted_external_speaker";

export class CooldownGate {
  private readonly last = new Map<string, number>();

  isCoolingDown(key: string, nowMs: number, windowMs: number): boolean {
    if (windowMs <= 0) return false;
    const previous = this.last.get(key);
    if (previous === undefined) return false;
    return nowMs - previous < windowMs;
  }

  mark(key: string, nowMs: number): void {
    this.last.set(key, nowMs);
  }

  tryAcquire(key: string, nowMs: number, windowMs: number): boolean {
    if (this.isCoolingDown(key, nowMs, windowMs)) return false;
    this.mark(key, nowMs);
    return true;
  }

  reset(): void {
    this.last.clear();
  }
}

/**
 * Copy attachment refs from the quoted/replied-to earlier message into the new
 * user message parts so the model can see the referenced image again.
 */
export function applyQuotedAttachments(
  parts: unknown[],
  previousRows: Array<Pick<MessageRow, "partsJson" | "id" | "role">>,
  replyToMessageId: string | null | undefined,
): unknown[] {
  if (!replyToMessageId) return parts;
  const refs = findReferencedAttachmentParts(previousRows, replyToMessageId, {
    imagesOnly: true,
  });
  if (refs.length === 0) return parts;
  const existing = new Set(
    extractAttachmentRefs(parts).map((ref) => ref.storageKey),
  );
  const additions: unknown[] = [];
  for (const rawRef of refs) {
    const ref = rawRef as AttachmentRefPart;
    if (existing.has(ref.storageKey)) continue;
    existing.add(ref.storageKey);
    additions.push({
      type: "text",
      text: `[Quoted image from earlier message: ${ref.filename}]`,
    });
    additions.push(ref);
  }
  if (additions.length === 0) return parts;
  return [...parts, ...additions];
}

export interface ChannelOutcome {
  handled: boolean;
  reason: string;
  conversationId?: string;
  linkedUserId?: string | null;
  messageId?: string;
  runId?: string;
  reply?: string | null;
}

export interface ChannelIngressSendInput {
  connection: ChannelConnectionLike;
  credentials: Record<string, unknown>;
  channelKind: ChannelKind;
  outbound: ChannelOutbound;
  event?: ChannelInboundEvent;
}

export interface ChannelIngressDeps {
  send: (input: ChannelIngressSendInput) => Promise<ChannelSendResult>;
  sendTyping?: (input: ChannelIngressSendInput) => Promise<void>;
  sendAck?: (input: ChannelIngressSendInput) => Promise<void>;
  smartAutoDecider?: (input: {
    connection: ChannelConnectionLike;
    conversation: Conversation;
    event: ChannelInboundEvent;
    linkedUserId: string;
    text: string;
  }) => Promise<boolean>;
  storage?: WorkspaceStorage;
  fetchImpl?: typeof fetch;
  clock?: () => number;
  pageSize?: number;
  database?: Database;
}

function resolveGroupPolicy(connection: ChannelConnectionLike): GroupPolicy {
  const raw = getString(connection.configJson, "groupPolicy");
  return raw === "smart_auto" ? "smart_auto" : "mention_only";
}

function isMenuNavigationText(text: string): boolean {
  const lowered = text.trim().toLowerCase();
  if (!lowered) return false;
  if (["0", "back", "返回", "n", "next", "下一页", "p", "prev", "previous", "上一页"].includes(lowered)) {
    return true;
  }
  return /^\d{1,3}$/.test(lowered);
}

function extractTextFromParts(parts: unknown[]): string {
  const texts: string[] = [];
  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const record = part as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string") {
      texts.push(record.text);
    }
  }
  return texts.join("\n").trim();
}

function attachmentResolver(
  connection: ChannelConnectionLike,
  credentials: Record<string, unknown>,
  event: ChannelInboundEvent,
): ((attachment: InboundAttachment) => Promise<{
  url: string;
  filename?: string;
  contentType?: string;
} | null>) | undefined {
  if (connection.channelType !== "telegram") return undefined;
  return async (attachment) => {
    if (!attachment.fileId) return null;
    const token = getString(credentials, "bot_token");
    if (!token) return null;
    try {
      const response = await fetch(
        `https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(attachment.fileId)}`,
      );
      if (!response.ok) return null;
      const json = (await response.json()) as {
        result?: { file_path?: string };
      };
      const filePath = json.result?.file_path;
      if (!filePath) return null;
      return {
        url: `https://api.telegram.org/file/bot${token}/${filePath}`,
        filename: attachment.filename,
        contentType: attachment.contentType,
      };
    } catch {
      return null;
    }
  };
}

export class ChannelIngressService {
  private readonly deps: ChannelIngressDeps;
  private readonly storage: WorkspaceStorage;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly unlinkedHintCooldown = new CooldownGate();
  private readonly smartAutoCooldown = new CooldownGate();
  private readonly menus = new Map<string, ModelsMenuService>();

  constructor(deps: ChannelIngressDeps) {
    this.deps = deps;
    this.storage = deps.storage ?? workspaceStorage;
    this.fetchImpl = deps.fetchImpl;
    this.now = deps.clock ?? (() => Date.now());
  }

  private menuKey(connection: ChannelConnectionLike, event: ChannelInboundEvent): string {
    return `${connection.id}:${event.externalChatId}:${event.externalUserId}`;
  }

  private getMenu(
    connection: ChannelConnectionLike,
    event: ChannelInboundEvent,
  ): ModelsMenuService {
    const kind = connection.channelType;
    let menu = this.menus.get(kind);
    if (!menu) {
      menu = buildModelsMenuService({
        channelKind: kind,
        pageSize: this.deps.pageSize,
      });
      this.menus.set(kind, menu);
    }
    // Page size override is fixed at service creation; channel kind instances
    // are cached per kind to keep pending menu state consistent.
    void event;
    return menu;
  }

  private async sendText(
    connection: ChannelConnectionLike,
    credentials: Record<string, unknown>,
    event: ChannelInboundEvent,
    text: string | null | undefined,
    options: {
      replyMarkup?: Record<string, unknown>;
      components?: unknown[];
      replyToMessageId?: string;
    } = {},
  ): Promise<void> {
    const cleaned = sanitizeImOutbound(text);
    if (!cleaned) return;
    const maxLength =
      connection.channelType === "discord"
        ? 1900
        : connection.channelType === "slack"
          ? 3500
          : 4000;
    const chunks = chunkText(cleaned, maxLength);
    const replyTo =
      options.replyToMessageId ??
      (event.isGroup ? event.platformMessageId || undefined : undefined);
    for (let i = 0; i < chunks.length; i += 1) {
      const outbound: ChannelOutbound = {
        chatId: event.externalChatId,
        text: chunks[i]!,
        ...(replyTo ? { replyToMessageId: replyTo } : {}),
        ...(connection.channelType === "slack" && event.isGroup && replyTo
          ? { threadTs: replyTo }
          : {}),
        ...(i === 0 && options.replyMarkup
          ? { replyMarkup: options.replyMarkup }
          : {}),
        ...(i === 0 && options.components
          ? { components: options.components }
          : {}),
        ...(connection.channelType === "wechat_ilink" &&
        typeof event.raw?.contextToken === "string"
          ? { contextToken: event.raw.contextToken }
          : {}),
      };
      try {
        await this.deps.send({
          connection,
          credentials,
          channelKind: connection.channelType,
          outbound,
          event,
        });
      } catch (error) {
        console.warn(
          `[channels] outbound send failed (${connection.channelType}): ${sanitizeErrorMessage(error)}`,
        );
        break;
      }
    }
  }

  private async resolveBinding(
    connection: ChannelConnectionLike,
    event: ChannelInboundEvent,
  ): Promise<{
    binding: typeof channelConversationBindings.$inferSelect;
    conversation: Conversation;
  }> {
    const [existing] = await db
      .select()
      .from(channelConversationBindings)
      .where(
        and(
          eq(channelConversationBindings.channelConnectionId, connection.id),
          eq(
            channelConversationBindings.platformConversationId,
            event.externalChatId,
          ),
        ),
      )
      .limit(1);
    if (existing) {
      const conversation = await findConversationById(existing.conversationId);
      if (conversation) return { binding: existing, conversation };
    }

    let ownerUserId = connection.userId;
    if (!ownerUserId && connection.orgId) {
      const [member] = await db
        .select({ userId: channelIdentities.userId })
        .from(channelIdentities)
        .where(eq(channelIdentities.channelConnectionId, connection.id))
        .limit(1);
      ownerUserId = member?.userId ?? null;
    }
    if (!ownerUserId) {
      throw new Error("channel connection has no owner user");
    }
    const [conversation] = await db
      .insert(conversations)
      .values({
        ownerUserId,
        kind: "channel_mirror",
        title: buildChannelMirrorTitle({
          connectionName: connection.name,
          isGroup: event.isGroup,
          externalChatId: event.externalChatId,
        }),
        orgId: connection.orgId,
        channelType: connection.channelType,
        permissionMode: "ask",
        allowOthersPersonalResources: false,
      })
      .returning();
    const [createdBinding] = await db
      .insert(channelConversationBindings)
      .values({
        conversationId: conversation!.id,
        channelConnectionId: connection.id,
        channelType: connection.channelType,
        platformConversationId: event.externalChatId,
        orgId: connection.orgId,
        groupPolicy: resolveGroupPolicy(connection),
      })
      .onConflictDoNothing()
      .returning();
    if (createdBinding) {
      return { binding: createdBinding, conversation: conversation! };
    }
    const [raced] = await db
      .select()
      .from(channelConversationBindings)
      .where(
        and(
          eq(channelConversationBindings.channelConnectionId, connection.id),
          eq(
            channelConversationBindings.platformConversationId,
            event.externalChatId,
          ),
        ),
      )
      .limit(1);
    const racedConversation = raced
      ? await findConversationById(raced.conversationId)
      : null;
    if (!raced || !racedConversation) {
      throw new Error("failed to create channel conversation binding");
    }
    return { binding: raced, conversation: racedConversation };
  }

  private async resolveIdentity(
    connection: ChannelConnectionLike,
    event: ChannelInboundEvent,
    isPersonal: boolean,
  ): Promise<{ userId: string | null }> {
    const [existing] = await db
      .select()
      .from(channelIdentities)
      .where(
        and(
          eq(channelIdentities.channelConnectionId, connection.id),
          eq(channelIdentities.platformUserId, event.externalUserId),
        ),
      )
      .limit(1);
    let userId = existing?.userId ?? null;
    if (!userId && isPersonal && connection.userId) {
      userId = connection.userId;
    }
    if (existing) {
      await db
        .update(channelIdentities)
        .set({
          displayName: event.displayName.slice(0, 200),
          ...(userId && !existing.userId ? { userId } : {}),
          updatedAt: new Date(),
        })
        .where(eq(channelIdentities.id, existing.id));
      return { userId };
    }
    await db
      .insert(channelIdentities)
      .values({
        channelConnectionId: connection.id,
        platformUserId: event.externalUserId,
        displayName: event.displayName.slice(0, 200),
        userId,
        metadataJson: {},
      })
      .onConflictDoNothing();
    return { userId };
  }

  private async findPendingApproval(
    conversationId: string,
  ): Promise<PendingApproval | null> {
    const [row] = await db
      .select()
      .from(pendingApprovals)
      .where(
        and(
          eq(pendingApprovals.conversationId, conversationId),
          eq(pendingApprovals.status, "pending"),
        ),
      )
      .limit(1);
    return row ?? null;
  }

  private async appendContextMessage(
    conversationId: string,
    userId: string | null,
    text: string,
    event: ChannelInboundEvent,
    unlinked = false,
  ): Promise<MessageRow> {
    const parts: unknown[] = [
      { type: "text", text },
      buildChannelMetaPart({
        type: "channel-meta",
        platformMessageId: event.platformMessageId,
        channelType: event.kind,
        externalUserId: event.externalUserId,
        displayName: event.displayName,
        isGroup: event.isGroup,
        unlinked,
      }),
    ];
    const row = await appendMessage({
      conversationId,
      role: "user",
      partsJson: parts,
      userId,
    });
    await db
      .update(conversations)
      .set({ updatedAt: new Date() })
      .where(eq(conversations.id, conversationId));
    return row;
  }

  private async canManageGroupConversation(
    conversation: Conversation,
    linkedUserId: string,
  ): Promise<boolean> {
    if (conversation.ownerUserId === linkedUserId) return true;
    if (!conversation.orgId) return false;
    const [member] = await db
      .select({ role: members.role })
      .from(members)
      .where(
        and(
          eq(members.userId, linkedUserId),
          eq(members.organizationId, conversation.orgId),
        ),
      )
      .limit(1);
    return Boolean(member && ["owner", "admin"].includes(member.role));
  }

  private async handleCommand(
    conversation: Conversation,
    linkedUserId: string,
    command: string,
    args: string,
    isGroup: boolean,
  ): Promise<string | null> {
    switch (command) {
      case "help":
        return [
          "Available commands:",
          "• /models — choose a model (3-tier menu; /models <query> searches)",
          "• /perm [read_only|ask|turbo] — show or switch permission mode",
          "• /new [label] — start a fresh topic",
          "• /compact — compact conversation history",
          "• /undo — rewind the last turn",
          "• /status — show current model and permission mode",
          "• /help — show this help",
        ].join("\n");
      case "perm":
      case "permissions": {
        const raw = args.trim().toLowerCase();
        const current = conversation.permissionMode;
        if (!raw) {
          return [
            `Current permission mode: ${current}`,
            "Reply /perm read_only, /perm ask, or /perm turbo to switch.",
          ].join("\n");
        }
        const map: Record<string, "read_only" | "ask" | "turbo"> = {
          read_only: "read_only",
          readonly: "read_only",
          ro: "read_only",
          只读: "read_only",
          ask: "ask",
          review: "ask",
          request_review: "ask",
          审批: "ask",
          turbo: "turbo",
          auto: "turbo",
          极速: "turbo",
        };
        const next = map[raw];
        if (!next) {
          return "Unknown permission mode. Use read_only, ask, or turbo.";
        }
        if (isGroup && !(await this.canManageGroupConversation(conversation, linkedUserId))) {
          return "⛔ Only the conversation owner or organization admins can change permission mode in a group chat.";
        }
        await db
          .update(conversations)
          .set({ permissionMode: next, updatedAt: new Date() })
          .where(eq(conversations.id, conversation.id));
        return `✅ Permission mode set to ${next}.`;
      }
      case "new": {
        if (isGroup && !(await this.canManageGroupConversation(conversation, linkedUserId))) {
          return "⛔ Only the conversation owner or organization admins can start a new topic in a group chat.";
        }
        const divider = await appendMessage({
          conversationId: conversation.id,
          role: "system_divider",
          partsJson: [{ type: "text", text: args.trim() || "New topic" }],
          userId: linkedUserId,
        });
        await db
          .update(conversations)
          .set({ topicStartSeq: divider.seq, updatedAt: new Date() })
          .where(eq(conversations.id, conversation.id));
        return "✨ Started a new topic.";
      }
      case "compact": {
        if (isGroup && !(await this.canManageGroupConversation(conversation, linkedUserId))) {
          return "⛔ Only the conversation owner or organization admins can compact a group chat.";
        }
        try {
          const result = await compactConversation(
            conversation.id,
            conversation.ownerUserId,
          );
          return result.compacted
            ? "🧹 Compacted the conversation history."
            : "🧹 Nothing to compact yet.";
        } catch {
          return "🧹 Compaction failed. Please try again later.";
        }
      }
      case "undo": {
        if (isGroup && !(await this.canManageGroupConversation(conversation, linkedUserId))) {
          return "⛔ Only the conversation owner or organization admins can undo turns in a group chat.";
        }
        const rows = await listMessages(conversation.id);
        const active = rows.filter((row) => row.supersededBySeq === null);
        let lastUserIndex = -1;
        for (let i = active.length - 1; i >= 0; i -= 1) {
          if (active[i]!.role === "user") {
            lastUserIndex = i;
            break;
          }
        }
        const target = active[lastUserIndex];
        if (!target) return "↩️ Nothing to undo.";
        const nextSeq = (rows[rows.length - 1]?.seq ?? 0) + 1;
        const toUndo = active.slice(lastUserIndex);
        await db
          .update(messages)
          .set({ supersededBySeq: nextSeq, updatedAt: new Date() })
          .where(
            inArray(
              messages.id,
              toUndo.map((row) => row.id),
            ),
          );
        return "↩️ Undid the last turn.";
      }
      case "status": {
        const lastUsed = await getLastUsedModelForUser(linkedUserId);
        return [
          `Model: ${lastUsed ? lastUsed.modelId : "default (auto)"}`,
          `Permission mode: ${conversation.permissionMode}`,
        ].join("\n");
      }
      default:
        return "Unknown command. Send /help to list available commands.";
    }
  }

  private async resolveSmartAutoModel(
    linkedUserId: string,
    orgId: string | null,
  ): Promise<Awaited<ReturnType<typeof createLanguageModel>> | null> {
    try {
      const conditions = [eq(providerCredentials.userId, linkedUserId)];
      if (orgId) conditions.push(eq(providerCredentials.orgId, orgId));
      const [credential] = await db
        .select()
        .from(providerCredentials)
        .where(
          and(
            eq(providerCredentials.capability, "chat"),
            or(...conditions),
          ),
        )
        .limit(1);
      if (!credential) return null;
      let modelId = credential.modelIdsJson.find((id) => Boolean(id?.trim()));
      if (!modelId) {
        const [endpoint] = await db
          .select({ modelId: modelEndpoints.modelId })
          .from(modelEndpoints)
          .where(eq(modelEndpoints.credentialId, credential.id))
          .limit(1);
        if (endpoint?.modelId && endpoint.modelId !== "*") {
          modelId = endpoint.modelId;
        }
      }
      if (!modelId) {
        try {
          modelId = pickDefaultModelIdForCredential(credential);
        } catch {
          return null;
        }
      }
      return createLanguageModel(
        {
          id: credential.id,
          provider: credential.provider,
          capability: credential.capability,
          baseUrl: credential.baseUrl,
          encryptedApiKey: credential.encryptedApiKey,
        },
        modelId,
        { capability: "chat" },
      );
    } catch {
      return null;
    }
  }

  private async decideSmartAuto(input: {
    connection: ChannelConnectionLike;
    conversation: Conversation;
    event: ChannelInboundEvent;
    linkedUserId: string;
    text: string;
  }): Promise<boolean> {
    if (this.deps.smartAutoDecider) {
      try {
        return await this.deps.smartAutoDecider(input);
      } catch {
        return false;
      }
    }
    try {
      const model = await this.resolveSmartAutoModel(
        input.linkedUserId,
        input.connection.orgId,
      );
      if (!model) return false;
      const { output } = await generateText({
        model,
        reasoning: "none",
        output: Output.object({
          schema: z.object({
            reply: z.boolean(),
            reason: z.string(),
          }),
        }),
        prompt: [
          "You are the group-chat engagement gate for OvO, a helpful assistant.",
          "Decide whether OvO should reply to this unmentioned group message.",
          "Reply true only when the message is clearly addressed to OvO, asks a question OvO can help with, or needs a concise clarification.",
          "Never reply to idle chatter, bot-to-bot messages, or messages between other people.",
          `Speaker: ${input.event.displayName ?? "unknown"}`,
          input.conversation.title ? `Recent context: ${input.conversation.title.slice(0, 1500)}` : "",
          `Message: ${input.text.slice(0, 2000)}`,
        ]
          .filter(Boolean)
          .join("\n"),
      });
      return output.reply;
    } catch {
      return false;
    }
  }

  private async waitForRunDone(
    runId: string,
    timeoutMs = 15 * 60_000,
  ): Promise<{ status: string } | null> {
    return new Promise((resolve) => {
      let settled = false;
      let unsubscribe: (() => void) | null = null;
      const finish = (value: { status: string } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        unsubscribe?.();
        resolve(value);
      };
      const existing = eventBus.getSince(runId, 0).events;
      const done = existing.find((event) => event.type === "done");
      if (done && done.type === "done") {
        resolve({ status: done.status });
        return;
      }
      const timer = setTimeout(() => finish(null), timeoutMs);
      timer.unref?.();
      unsubscribe = eventBus.subscribe(runId, (event) => {
        if (event.type === "done") finish({ status: event.status });
      });
      const refreshed = eventBus.getSince(runId, 0).events;
      const lateDone = refreshed.find((event) => event.type === "done");
      if (lateDone && lateDone.type === "done") {
        finish({ status: lateDone.status });
      }
    });
  }

  private async deliverRunReply(
    connection: ChannelConnectionLike,
    credentials: Record<string, unknown>,
    event: ChannelInboundEvent,
    conversationId: string,
    runId: string,
    baselineSeq: number,
  ): Promise<void> {
    const terminal = await this.waitForRunDone(runId);
    if (!terminal) return;
    if (terminal.status === "cancelled" || terminal.status === "interrupted") {
      return;
    }
    const rows = await listMessages(conversationId);
    let finalText = "";
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const row = rows[i]!;
      if (row.seq <= baselineSeq) break;
      if (row.role !== "assistant") continue;
      const text = extractTextFromParts(
        Array.isArray(row.partsJson) ? row.partsJson : [],
      );
      if (text) {
        finalText = text;
        break;
      }
    }
    if (!finalText && terminal.status === "failed") {
      const errorEvent = [...eventBus.getSince(runId, 0).events]
        .reverse()
        .find((ev) => ev.type === "error");
      if (errorEvent && errorEvent.type === "error" && errorEvent.message) {
        const detail = errorEvent.message.trim().slice(0, 300);
        finalText = `Sorry, I hit an error (${errorEvent.code}): ${detail}`;
      } else {
        finalText =
          "Sorry, I couldn't complete that request. Please check the model configuration and try again.";
      }
    }
    if (finalText) {
      await this.sendText(connection, credentials, event, finalText);
    }
  }

  async handle(
    connection: ChannelConnectionLike,
    event: ChannelInboundEvent,
    credentials: Record<string, unknown>,
  ): Promise<ChannelOutcome> {
    const now = this.now();
    try {
      const { binding, conversation } = await this.resolveBinding(
        connection,
        event,
      );
      const isPersonal =
        !connection.orgId && connection.channelType === "wechat_ilink";
      const identity = await this.resolveIdentity(connection, event, isPersonal);
      const linkedUserId = identity.userId;
      const text = event.text ?? "";

      // 1) Approval callback buttons / model menu callbacks.
      if (event.callbackData) {
        const approvalCallback = parseApprovalCallbackData(event.callbackData);
        if (approvalCallback) {
          const resolved = await resolveApprovalFromChannel({
            connectionId: connection.id,
            platformConversationId: event.externalChatId,
            platformUserId: event.externalUserId,
            approvalId: approvalCallback.approvalId,
            decision: approvalCallback.decision,
            nowMs: now,
          });
          if (resolved.allowed) {
            const confirmation = approvalDecisionConfirmation(resolved.outcome);
            if (confirmation) {
              await this.sendText(connection, credentials, event, confirmation);
            }
          }
          return {
            handled: true,
            reason: resolved.allowed
              ? "approval_resolved"
              : `approval_${resolved.outcome}`,
            conversationId: conversation.id,
            linkedUserId,
          };
        }
        if (
          linkedUserId &&
          event.callbackData.startsWith("ovo:menu:") &&
          !event.isGroup
        ) {
          const menuText = event.callbackData.slice("ovo:menu:".length);
          const menu = this.getMenu(connection, event);
          const result = await menu.handlePendingInput({
            key: this.menuKey(connection, event),
            userId: linkedUserId,
            text: menuText,
            activeOrgId: connection.orgId,
          });
          if (result) {
            if (result.selectedModel) {
              await setUserDefaultModel(linkedUserId, result.selectedModel, {
                conversationId: conversation.id,
              });
            }
            await this.sendText(connection, credentials, event, result.reply, {
              replyMarkup: result.replyMarkup,
              components: result.components,
            });
            return {
              handled: true,
              reason: "model_menu",
              conversationId: conversation.id,
              linkedUserId,
              reply: result.reply,
            };
          }
        }
        return {
          handled: true,
          reason: "callback_ignored",
          conversationId: conversation.id,
          linkedUserId,
        };
      }

      // 2) DM /bind and unlinked org-bot DMs.
      if (!event.isGroup) {
        const dmCmd = text.trim().toLowerCase();
        if (dmCmd === "/bind" || dmCmd === "bind") {
          if (linkedUserId) {
            const msg = "Your account is already linked to HelloOvO.";
            await this.sendText(connection, credentials, event, msg);
            return {
              handled: true,
              reason: "already_linked",
              conversationId: conversation.id,
              linkedUserId,
              reply: msg,
            };
          }
          const token = createBindToken({
            connectionId: connection.id,
            platformUserId: event.externalUserId,
            orgId: connection.orgId,
            channelType: connection.channelType,
            displayName: event.displayName,
          });
          const url = buildBindUrl(config.publicBaseUrl, token);
          const msg = `Hi ${event.displayName}! Open this link to connect your HelloOvO account (expires in 15 minutes): ${url}`;
          await this.sendText(connection, credentials, event, msg);
          return {
            handled: true,
            reason: "bind_link_sent",
            conversationId: conversation.id,
            linkedUserId: null,
            reply: msg,
          };
        }
        if (!isPersonal && connection.orgId && !linkedUserId) {
          const token = createBindToken({
            connectionId: connection.id,
            platformUserId: event.externalUserId,
            orgId: connection.orgId,
            channelType: connection.channelType,
            displayName: event.displayName,
          });
          const url = buildBindUrl(config.publicBaseUrl, token);
          const msg = `Hi ${event.displayName}! To use this bot, link your HelloOvO account first (expires in 15 minutes): ${url}`;
          await this.sendText(connection, credentials, event, msg);
          return {
            handled: true,
            reason: "bind_link_sent",
            conversationId: conversation.id,
            linkedUserId: null,
            reply: msg,
          };
        }
      }

      // 3) Text reply to a pending approval (DM or group; anti-hijack enforced).
      if (linkedUserId && text.trim()) {
        const pending = await this.findPendingApproval(conversation.id);
        if (pending) {
          const decision = parseApprovalDecisionText(text);
          if (decision) {
            const resolved = await resolveApprovalFromChannel({
              connectionId: connection.id,
              platformConversationId: event.externalChatId,
              platformUserId: event.externalUserId,
              decision,
              nowMs: now,
            });
            if (resolved.allowed) {
              const confirmation = approvalDecisionConfirmation(resolved.outcome);
              if (confirmation) {
                await this.sendText(
                  connection,
                  credentials,
                  event,
                  confirmation,
                );
              }
              return {
                handled: true,
                reason: "approval_resolved",
                conversationId: conversation.id,
                linkedUserId,
                reply: confirmation,
              };
            }
            return {
              handled: true,
              reason: "approval_forbidden",
              conversationId: conversation.id,
              linkedUserId,
            };
          }
          if (pending.requiredApproverUserId === linkedUserId) {
            const notice =
              "There is a pending approval for this conversation. Reply 'approve' or 'reject' to decide.";
            await this.sendText(connection, credentials, event, notice);
            return {
              handled: true,
              reason: "approval_pending_notice",
              conversationId: conversation.id,
              linkedUserId,
              reply: notice,
            };
          }
        }
      }

      // 4) Unlinked strangers in group chats: background context only, no runs/tools.
      if (event.isGroup && !linkedUserId) {
        const wrapped = wrapUntrustedExternalSpeaker(event.displayName, text);
        const stored = await this.appendContextMessage(
          conversation.id,
          null,
          wrapped,
          event,
          true,
        );
        if (event.mentionedBot) {
          const hintKey = `${connection.id}:${event.externalChatId}:${event.externalUserId}`;
          const cooldownMs =
            getNumber(connection.configJson, "bindHintCooldownSeconds", 300) *
            1000;
          if (this.unlinkedHintCooldown.tryAcquire(hintKey, now, cooldownMs)) {
            await this.sendText(
              connection,
              credentials,
              event,
              STATIC_UNLINKED_GROUP_HINT,
              { replyToMessageId: event.platformMessageId },
            );
          }
          return {
            handled: true,
            reason: "unlinked_hint",
            conversationId: conversation.id,
            linkedUserId: null,
            messageId: stored.id,
          };
        }
        return {
          handled: false,
          reason: "unlinked_context_only",
          conversationId: conversation.id,
          linkedUserId: null,
          messageId: stored.id,
        };
      }

      if (!linkedUserId) {
        return {
          handled: false,
          reason: "unlinked_ignored",
          conversationId: conversation.id,
          linkedUserId: null,
        };
      }

      // 4b) Org-bound group chats require active membership in that organization.
      if (event.isGroup && binding.orgId) {
        const isOrgMember = await requireOrgMember(linkedUserId, binding.orgId, db);
        if (!isOrgMember) {
          const wrapped = wrapUntrustedExternalSpeaker(event.displayName, text);
          const stored = await this.appendContextMessage(
            conversation.id,
            null,
            wrapped,
            event,
            true,
          );
          if (event.mentionedBot) {
            const hintKey = `${connection.id}:${event.externalChatId}:${event.externalUserId}`;
            const cooldownMs =
              getNumber(connection.configJson, "bindHintCooldownSeconds", 300) *
              1000;
            if (this.unlinkedHintCooldown.tryAcquire(hintKey, now, cooldownMs)) {
              await this.sendText(
                connection,
                credentials,
                event,
                STATIC_UNLINKED_GROUP_HINT,
                { replyToMessageId: event.platformMessageId },
              );
            }
            return {
              handled: true,
              reason: "non_org_member_hint",
              conversationId: conversation.id,
              linkedUserId: null,
              messageId: stored.id,
            };
          }
          return {
            handled: false,
            reason: "non_org_member_context_only",
            conversationId: conversation.id,
            linkedUserId: null,
            messageId: stored.id,
          };
        }
      }

      // 5) Group gating for linked speakers.
      if (event.isGroup) {
        const policy = binding.groupPolicy ?? "mention_only";
        const menu = this.getMenu(connection, event);
        const menuKey = this.menuKey(connection, event);
        const bypassForMenu =
          menu.hasPending(menuKey) && isMenuNavigationText(text);
        if (policy === "mention_only" && !event.mentionedBot && !bypassForMenu) {
          const stored = await this.appendContextMessage(
            conversation.id,
            linkedUserId,
            `[${event.displayName}]: ${text}`,
            event,
          );
          return {
            handled: false,
            reason: "gated_not_mentioned",
            conversationId: conversation.id,
            linkedUserId,
            messageId: stored.id,
          };
        }
        if (policy === "smart_auto" && !event.mentionedBot && !bypassForMenu) {
          const gateKey = `${connection.id}:${event.externalChatId}`;
          const cooldownSeconds = getNumber(
            connection.configJson,
            "smartAutoCooldownSeconds",
            getNumber(connection.configJson, "cooldownSeconds", 60),
          );
          const cooldownMs = cooldownSeconds * 1000;
          if (this.smartAutoCooldown.isCoolingDown(gateKey, now, cooldownMs)) {
            const stored = await this.appendContextMessage(
              conversation.id,
              linkedUserId,
              `[${event.displayName}]: ${text}`,
              event,
            );
            return {
              handled: false,
              reason: "gated_cooldown",
              conversationId: conversation.id,
              linkedUserId,
              messageId: stored.id,
            };
          }
          const shouldReply = await this.decideSmartAuto({
            connection,
            conversation,
            event,
            linkedUserId,
            text,
          });
          if (!shouldReply) {
            const stored = await this.appendContextMessage(
              conversation.id,
              linkedUserId,
              `[${event.displayName}]: ${text}`,
              event,
            );
            return {
              handled: false,
              reason: "gated_not_selected",
              conversationId: conversation.id,
              linkedUserId,
              messageId: stored.id,
            };
          }
          this.smartAutoCooldown.mark(gateKey, now);
        }
      }

      // 6) Commands and stateful /models menu for linked users.
      {
        const menu = this.getMenu(connection, event);
        const menuKey = this.menuKey(connection, event);
        const pendingResult = await menu.handlePendingInput({
          key: menuKey,
          userId: linkedUserId,
          text,
          activeOrgId: connection.orgId,
        });
        if (pendingResult) {
          if (pendingResult.selectedModel) {
            await setUserDefaultModel(linkedUserId, pendingResult.selectedModel, {
              conversationId: conversation.id,
            });
          }
          await this.sendText(connection, credentials, event, pendingResult.reply, {
            replyMarkup: pendingResult.replyMarkup,
            components: pendingResult.components,
          });
          return {
            handled: true,
            reason: "model_menu",
            conversationId: conversation.id,
            linkedUserId,
            reply: pendingResult.reply,
          };
        }
        const modelsResult = await menu.handleSlashCommand({
          key: menuKey,
          userId: linkedUserId,
          text: text.trim(),
          activeOrgId: connection.orgId,
        });
        if (modelsResult) {
          if (modelsResult.selectedModel) {
            await setUserDefaultModel(linkedUserId, modelsResult.selectedModel, {
              conversationId: conversation.id,
            });
          }
          await this.sendText(connection, credentials, event, modelsResult.reply, {
            replyMarkup: modelsResult.replyMarkup,
            components: modelsResult.components,
          });
          return {
            handled: true,
            reason: "model_menu",
            conversationId: conversation.id,
            linkedUserId,
            reply: modelsResult.reply,
          };
        }
        const commandMatch = text
          .trim()
          .match(/^\/([a-zA-Z]+)(?:@[A-Za-z0-9_]+)?(?:\s+([\s\S]*))?$/);
        if (commandMatch) {
          const command = commandMatch[1]!.toLowerCase();
          const args = commandMatch[2] ?? "";
          const reply = await this.handleCommand(
            conversation,
            linkedUserId,
            command,
            args,
            event.isGroup,
          );
          if (reply !== null) {
            await this.sendText(connection, credentials, event, reply);
            return {
              handled: true,
              reason: "command_handled",
              conversationId: conversation.id,
              linkedUserId,
              reply,
            };
          }
        }
      }

      // 7) Linked speaker turn: ingest attachments, quoted images, then run.
      const workspace = await getOrCreateDefaultWorkspace(linkedUserId);
      const storedAttachments = await ingestInboundAttachments({
        attachments: event.attachments ?? [],
        storage: this.storage,
        workspacePrefix: workspace.storagePrefix,
        channelType: connection.channelType,
        connectionId: connection.id,
        fetchImpl: this.fetchImpl,
        resolveAttachmentUrl: attachmentResolver(connection, credentials, event),
      });
      let parts: unknown[] = [];
      const speakerPrefix = event.isGroup ? `[${event.displayName}]: ` : "";
      if (text || storedAttachments.length === 0) {
        parts.push({ type: "text", text: `${speakerPrefix}${text}` });
      }
      parts.push(...buildAttachmentParts(storedAttachments));

      if (event.quotedMessage?.attachments?.length) {
        const quotedStored = await ingestInboundAttachments({
          attachments: event.quotedMessage.attachments,
          storage: this.storage,
          workspacePrefix: workspace.storagePrefix,
          channelType: connection.channelType,
          connectionId: connection.id,
          fetchImpl: this.fetchImpl,
        });
        if (quotedStored.length > 0) {
          parts.push({ type: "text", text: "[Quoted message attachments]" });
          parts.push(...buildAttachmentParts(quotedStored));
        }
      }
      if (event.replyToMessageId) {
        const previousRows = await listMessages(conversation.id);
        parts = applyQuotedAttachments(
          parts,
          previousRows,
          event.replyToMessageId,
        );
      }
      const metaPart: ChannelMetaPart = buildChannelMetaPart({
        type: "channel-meta",
        platformMessageId: event.platformMessageId,
        ...(event.replyToMessageId
          ? { replyToMessageId: event.replyToMessageId }
          : {}),
        channelType: connection.channelType,
        externalUserId: event.externalUserId,
        displayName: event.displayName,
        isGroup: event.isGroup,
        unlinked: false,
      });
      parts.push(metaPart);

      const candidates = await listCallableModelsForUser(linkedUserId, {
        activeOrgId: connection.orgId,
      });
      const messageRow = await appendMessage({
        conversationId: conversation.id,
        role: "user",
        partsJson: parts,
        userId: linkedUserId,
      });
      await db
        .update(conversations)
        .set({ updatedAt: new Date() })
        .where(eq(conversations.id, conversation.id));

      if (candidates.length === 0) {
        await this.sendText(
          connection,
          credentials,
          event,
          NO_MODEL_VISIBLE_MESSAGE,
        );
        return {
          handled: true,
          reason: "no_model_configured",
          conversationId: conversation.id,
          linkedUserId,
          messageId: messageRow.id,
          reply: NO_MODEL_VISIBLE_MESSAGE,
        };
      }

      const lastUsed = await getLastUsedModelForUser(linkedUserId);
      let model: ModelRef | null = null;
      if (lastUsed) {
        const match = candidates.find(
          (candidate) =>
            candidate.credentialId === lastUsed.credentialId &&
            candidate.modelId === lastUsed.modelId,
        );
        if (match) {
          model = {
            credentialId: match.credentialId,
            modelId: match.modelId,
            reasoning: lastUsed.reasoning ?? "provider-default",
          };
        }
      }
      if (!model && candidates[0]) {
        model = {
          credentialId: candidates[0].credentialId,
          modelId: candidates[0].modelId,
          reasoning: "provider-default",
        };
      }

      // Best-effort emoji ack / typing before the model turn.
      try {
        if (this.deps.sendAck) {
          await this.deps.sendAck({
            connection,
            credentials,
            channelKind: connection.channelType,
            outbound: { chatId: event.externalChatId, text: "" },
            event,
          });
        }
        if (this.deps.sendTyping) {
          await this.deps.sendTyping({
            connection,
            credentials,
            channelKind: connection.channelType,
            outbound: { chatId: event.externalChatId, text: "" },
            event,
          });
        }
      } catch {
        // Ack/typing is best-effort.
      }

      const run = await startChannelRun({
        conversationId: conversation.id,
        userId: linkedUserId,
        messageId: messageRow.id,
        model,
        permissionMode: conversation.permissionMode,
        triggerSource: "im",
      });
      void this.deliverRunReply(
        connection,
        credentials,
        event,
        conversation.id,
        run.runId,
        messageRow.seq,
      ).catch((error) => {
        console.warn(
          `[channels] failed to deliver run reply: ${sanitizeErrorMessage(error)}`,
        );
      });
      return {
        handled: true,
        reason: "run_started",
        conversationId: conversation.id,
        linkedUserId,
        messageId: messageRow.id,
        runId: run.runId,
      };
    } catch (error) {
      console.error(
        `[channels] ingress error (${connection.channelType}): ${sanitizeErrorMessage(error)}`,
      );
      return { handled: false, reason: "ingress_error" };
    }
  }
}
