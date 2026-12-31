import { and, eq, inArray, sql } from "drizzle-orm";
import type { ModelRef } from "@helloovo/shared";
import { config } from "../config.js";
import { db } from "../db/index.js";
import {
  channelConversationBindings,
  conversations,
  members,
  messages,
  pendingApprovals,
  type Conversation,
  type MessageRow,
  type PendingApproval,
} from "../db/schema.js";
import {
  appendMessage,
  listMessages,
} from "../db/conversation-repo.js";
import { compactConversation } from "../agent/compaction.js";
import { startChannelRun } from "../agent/runtime.js";
import { buildApprovalDeepLink } from "../notifications/web-push.js";
import { workspaceStorage, type WorkspaceStorage } from "../storage/index.js";
import { getOrCreateDefaultWorkspace } from "../workspaces/default.js";
import { getRedisClient } from "../infra/redis.js";
import { sha256Hex } from "../lib/crypto.js";
import { telegramAdapter } from "./adapters/telegram.js";
import type { InboxOrigin } from "./inbox.js";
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
  buildChannelMirrorTitle,
  chunkText,
  isGroupChannelConversation,
  sanitizeImOutbound,
  wrapUntrustedExternalSpeaker,
} from "./formatting.js";
import {
  NO_MODEL_VISIBLE_MESSAGE,
  buildModelsMenuService,
  getLastUsedModelForUser,
  listCallableModelsForUser,
  type ModelsMenuService,
} from "./models-menu.js";
import {
  getNumber,
  getString,
  type ChannelConnectionLike,
  type ChannelInboundEvent,
  type ChannelKind,
  type ChannelOutbound,
  type ChannelSendResult,
  type InboundAttachment,
} from "./types.js";

export const STATIC_UNLINKED_GROUP_HINT =
  "Please link your HelloOvO account first — DM me /bind to connect your account, then mention me again.";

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

  async tryAcquireShared(key: string, nowMs: number, windowMs: number) {
    if (windowMs <= 0) return true;
    if (this.isCoolingDown(key, nowMs, windowMs)) return false;
    const result = await getRedisClient().set("ovo:channels:hint:" + sha256Hex(key), "1", "NX", "PX", Math.ceil(windowMs));
    if (result !== "OK") return false;
    if (this.last.size >= 1024) this.reset();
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
  storage?: WorkspaceStorage;
  fetchImpl?: typeof fetch;
  clock?: () => number;
  pageSize?: number;
}

export class ChannelIngressService {
  private readonly deps: ChannelIngressDeps;
  private readonly storage: WorkspaceStorage;
  private readonly fetchImpl?: typeof fetch;
  private readonly now: () => number;
  private readonly unlinkedHintCooldown = new CooldownGate();
  private readonly menus = new Map<string, ModelsMenuService>();

  constructor(deps: ChannelIngressDeps) {
    this.deps = deps;
    this.storage = deps.storage ?? workspaceStorage;
    this.fetchImpl = deps.fetchImpl;
    this.now = deps.clock ?? (() => Date.now());
  }

  private menuKey(connection: ChannelConnectionLike, event: ChannelInboundEvent): string {
    return JSON.stringify([connection.id, event.externalChatId, event.externalUserId]);
  }

  private getMenu(connection: ChannelConnectionLike): ModelsMenuService {
    const kind = connection.channelType;
    let menu = this.menus.get(kind);
    if (!menu) {
      menu = buildModelsMenuService({
        channelKind: kind,
        pageSize: this.deps.pageSize,
      });
      this.menus.set(kind, menu);
    }
    return menu;
  }

  async sendText(
    connection: ChannelConnectionLike,
    credentials: Record<string, unknown>,
    event: ChannelInboundEvent,
    text: string | null | undefined,
    options: {
      replyMarkup?: Record<string, unknown>;
      components?: unknown[];
      replyToMessageId?: string;
    } = {},
  ): Promise<string | undefined> {
    let messageId: string | undefined;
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
      const result = await this.deps.send({ connection, credentials, channelKind: connection.channelType, outbound, event });
      if (!result.ok) throw new Error("IM message delivery failed");
      if (!i) messageId = result.messageId;
    }
    return messageId;
  }

  private async resolveBinding(
    connection: ChannelConnectionLike, event: ChannelInboundEvent, linkedUserId: string | null,
  ): Promise<Conversation | null> {
    return db.transaction(async tx => {
      const key = JSON.stringify([connection.id, event.externalChatId]);
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${key}))`);
      const [existing] = await tx.select({ conversation: conversations, binding: channelConversationBindings })
        .from(channelConversationBindings)
        .innerJoin(conversations, eq(conversations.id, channelConversationBindings.conversationId))
        .where(and(eq(channelConversationBindings.channelConnectionId, connection.id),
          eq(channelConversationBindings.platformConversationId, event.externalChatId)));
      if (existing) {
        const { conversation, binding } = existing;
        if (conversation.kind !== "channel_mirror" || isGroupChannelConversation(conversation) !== event.isGroup
          || binding.channelType !== connection.channelType || binding.orgId !== connection.orgId) {
          throw new Error("Channel audience changed");
        }
        if (event.isGroup || conversation.ownerUserId === linkedUserId) return conversation;
      }
      // Never let an unlinked sender allocate a chat in an arbitrary admin's account.
      if (!linkedUserId) return null;
      const [created] = await tx.insert(conversations).values({
        ownerUserId: linkedUserId, kind: "channel_mirror", orgId: connection.orgId, channelType: connection.channelType,
        title: buildChannelMirrorTitle({
          connectionName: connection.name, isGroup: event.isGroup, externalChatId: event.externalChatId,
        }),
      }).returning();
      if (existing) {
        // Legacy org DMs could be owned by the connection creator. A fresh
        // binding prevents private history being inherited in either direction.
        await tx.update(channelConversationBindings).set({ conversationId: created!.id, updatedAt: new Date() })
          .where(eq(channelConversationBindings.id, existing.binding.id));
      } else {
        await tx.insert(channelConversationBindings).values({
          conversationId: created!.id, channelConnectionId: connection.id, channelType: connection.channelType,
          platformConversationId: event.externalChatId, orgId: connection.orgId, groupPolicy: "mention_only",
        });
      }
      return created!;
    });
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
          "• /perm [plan|build|unrestricted] — show or switch permission mode",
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
            "Reply /perm plan, /perm build, or /perm unrestricted to switch.",
          ].join("\n");
        }
        const map: Record<string, "plan" | "build" | "unrestricted"> = {
          plan: "plan",
          readonly: "plan",
          ro: "plan",
          只读: "plan",
          build: "build",
          review: "build",
          request_review: "build",
          审批: "build",
          unrestricted: "unrestricted",
          full: "unrestricted",
          auto: "unrestricted",
          极速: "unrestricted",
        };
        const next = map[raw];
        if (!next) {
          return "Unknown permission mode. Use plan, build, or unrestricted.";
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
        if (conversation.ownerUserId !== linkedUserId) {
          return "Only the conversation owner can compact this chat.";
        }
        try {
          const result = await compactConversation(
            conversation.id,
            linkedUserId,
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
        const rows = await listMessages(conversation.id, {
          minSeq: conversation.topicStartSeq,
        });
        const active = rows.filter((row) => row.supersededBySeq === null);
        const lastUserIndex = active.findLastIndex((row) => row.role === "user");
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
      case "models":
        return "DM me /models to choose a model privately.";
      case "status": {
        if (isGroup) return `Permission mode: ${conversation.permissionMode}`;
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

  async handle(
    connection: ChannelConnectionLike,
    event: ChannelInboundEvent,
    credentials: Record<string, unknown>,
    origin: InboxOrigin,
  ): Promise<ChannelOutcome> {
    const linkedUserId = origin.userId;
    const text = event.text ?? "";
    const menuKey = this.menuKey(connection, event);
    const dmCmd = text.trim().toLowerCase();
    const bindingRequested = dmCmd === "/bind" || dmCmd === "bind";
    if (!linkedUserId && !event.isGroup) {
      const paired = getString(credentials, "ilink_user_id");
      if (event.callbackData || (connection.channelType === "wechat_ilink" && paired && event.externalUserId !== paired)) {
        return { handled: false, reason: "unlinked_ignored" };
      }
      const token = createBindToken({
        connectionId: connection.id, platformUserId: event.externalUserId, orgId: connection.orgId,
        channelType: connection.channelType, displayName: event.displayName,
      });
      const url = buildBindUrl(config.publicBaseUrl, token);
      const prompt = bindingRequested
        ? "Open this link to connect your HelloOvO account"
        : "To use this bot, link your HelloOvO account first";
      const reply = `Hi ${event.displayName}! ${prompt} (expires in 15 minutes): ${url}`;
      await this.sendText(connection, credentials, event, reply);
      return { handled: true, reason: "bind_link_sent", linkedUserId: null };
    }
    const conversation = await this.resolveBinding(connection, event, linkedUserId);
    if (conversation) await origin.bind(conversation.id);
    // An unlinked or former member can add explicitly untrusted group context,
    // but cannot launch a run, use menus or inspect pending approvals.
    if (!linkedUserId || !conversation) {
      const stored = conversation && !event.callbackData && await this.appendContextMessage(
        conversation.id, null, wrapUntrustedExternalSpeaker(event.displayName, text), event, true,
      );
      const cooldown = getNumber(connection.configJson, "bindHintCooldownSeconds", 300) * 1000;
      if (!event.callbackData && event.mentionedBot && await this.unlinkedHintCooldown.tryAcquireShared(menuKey, this.now(), cooldown)) {
        await this.sendText(connection, credentials, event, STATIC_UNLINKED_GROUP_HINT);
      }
      return { handled: false, reason: "unlinked", conversationId: conversation?.id, messageId: stored ? stored.id : undefined };
    }
    if (!event.isGroup && bindingRequested && !event.callbackData) {
      await this.sendText(connection, credentials, event, "Your account is already linked to HelloOvO.");
      return { handled: true, reason: "already_linked", conversationId: conversation.id, linkedUserId };
    }

    const handleMenu = async (userId: string, value: string, callback = false): Promise<ChannelOutcome | null> => {
      const menu = this.getMenu(connection);
      const input = {
        key: menuKey, userId, text: value, activeOrgId: connection.orgId, conversationId: conversation.id,
      };
      const result = await menu.handleChannelInput(input, callback ? event.platformMessageId : undefined,
        selection => this.sendText(connection, credentials, event, selection.reply, selection));
      if (!result) return null;
      return {
        handled: true, reason: "model_menu", conversationId: conversation.id, linkedUserId: userId, reply: result.reply,
      };
    };

    // Only direct messages may activate menu callbacks. Approvals stay in the web UI.
    if (event.callbackData) {
      if (linkedUserId && !event.isGroup && event.callbackData.startsWith("ovo:menu:")) {
        const outcome = await handleMenu(linkedUserId, event.callbackData.slice("ovo:menu:".length), true);
        if (outcome) return outcome;
      }
      return { handled: true, reason: "callback_ignored", conversationId: conversation.id, linkedUserId };
    }

    // Remind the requester to confirm pending approvals via the web/PWA link.
    if (!event.isGroup && text.trim()) {
      const pending = await this.findPendingApproval(conversation.id);
      if (pending && pending.requiredApproverUserId === linkedUserId) {
        const confirmLink = buildApprovalDeepLink(conversation.id, pending.id);
        const notice = `There is a pending approval for this conversation. Open helloovo to review and approve or reject:\n${confirmLink}`;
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

    if (event.isGroup && !event.mentionedBot) {
      const stored = await this.appendContextMessage(
        conversation.id, linkedUserId, `[${event.displayName}]: ${text}`, event,
      );
      return { handled: false, reason: "gated_not_mentioned", conversationId: conversation.id, linkedUserId, messageId: stored.id };
    }

    // Commands and stateful /models menu for linked users.
    {
      const outcome = !event.isGroup && await handleMenu(linkedUserId, text);
      if (outcome) return outcome;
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

    // Linked speaker turn: ingest attachments, quoted images, then run.
    const ingest = async (attachments: InboundAttachment[]) => {
      if (!attachments.length) return [];
      const workspace = await getOrCreateDefaultWorkspace(linkedUserId);
      return ingestInboundAttachments({
        attachments, storage: this.storage, workspacePrefix: workspace.storagePrefix,
        root: { ownerUserId: linkedUserId, workspaceId: workspace.id, storagePrefix: workspace.storagePrefix },
        channelType: connection.channelType, connectionId: connection.id, fetchImpl: this.fetchImpl,
        slackToken: connection.channelType === "slack" ? getString(credentials, "bot_token") : undefined,
        resolveAttachmentUrl: async attachment => {
          if (!attachment.fileId || connection.channelType !== "telegram") return null;
          const url = await telegramAdapter.resolveFileUrl(credentials, attachment.fileId);
          return url ? { url } : null;
        },
      });
    };
    const storedAttachments = await ingest(event.attachments);
    let parts: unknown[] = [];
    const speakerPrefix = event.isGroup ? `[${event.displayName}]: ` : "";
    if (text || storedAttachments.length === 0) {
      parts.push({ type: "text", text: `${speakerPrefix}${text}` });
    }
    parts.push(...buildAttachmentParts(storedAttachments));
    if (storedAttachments.length < event.attachments.length) {
      parts.push({ type: "text", text: "[Some attachments could not be saved. Check file size, access or storage quota.]" });
    }

    if (event.quotedMessage?.attachments?.length) {
      const quotedStored = await ingest(event.quotedMessage.attachments);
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

    await origin.bind(conversation.id);
    const run = await startChannelRun({
      conversationId: conversation.id, userId: linkedUserId, messageId: messageRow.id,
      inboxId: origin.id, model, permissionMode: conversation.permissionMode, triggerSource: "im",
    });
    return {
      handled: true, reason: "run_started", conversationId: conversation.id, linkedUserId,
      messageId: messageRow.id, runId: run.runId,
    };
  }
}
