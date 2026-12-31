import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { and, asc, desc, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ErrorCodes,
  PermissionModeSchema,
  SendMessageInputSchema,
  type RunStreamEvent,
} from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  agentRuns,
  backgroundTasks,
  channelConversationBindings,
  conversations,
  messages,
  pendingApprovals,
  pendingMessages,
  userPreferences,
} from "../db/schema.js";
import {
  appendMessage,
  appendMessagesAtomic,
  type AppendMessageInput,
  cloneConversationMessages,
  findActiveRun,
  findConversationForUser,
  getOrCreateMainConversation,
  listMessages,
} from "../db/conversation-repo.js";
import {
  cancelRun,
  dispatchUserMessage,
  toPendingMessageItem,
} from "../agent/runtime.js";
import {
  killBackgroundTask,
  listBackgroundTasksForConversation,
} from "../agent/background-tasks.js";
import { compactConversation } from "../agent/compaction.js";
import { withLangfuseOperationSpan } from "../observability/langfuse.js";
import { eventBus } from "../agent/event-bus.js";
import { getMemoryDocuments, updateMemoryDocument } from "../memory/service.js";
import {
  ApiHttpError,
  parseJsonBody,
  parseQueryInt,
  requireUser,
  sanitizeApproval,
} from "./helpers.js";

export const conversationRoutes = new Hono();

const sideQuestSchema = z.object({
  parentConversationId: z.string().optional(),
  title: z.string().max(200).optional(),
});

const patchConversationSchema = z.object({
  permissionMode: PermissionModeSchema.optional(),
  allowOthersPersonalResources: z.boolean().optional(),
});

const patchPendingMessageSchema = z
  .object({
    content: z.string().trim().min(1).max(100_000).optional(),
    steer: z.boolean().optional(),
  })
  .refine((data) => data.content !== undefined || data.steer !== undefined, {
    message: "At least one of content or steer is required",
  });

const commandSchema = z.object({
  command: z.enum(["/new", "/compact", "/undo", "/help"]),
  args: z.string().optional(),
  instruction: z.string().trim().max(2_000).optional(),
});

const onboardingSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("seed"),
    language: z.enum(["en", "zh"]).optional(),
  }),
  z.object({
    action: z.literal("soul_reply"),
    nickname: z.string().max(80).optional(),
    note: z.string().max(2000).optional(),
    skipped: z.boolean().optional(),
    language: z.enum(["en", "zh"]).optional(),
  }),
]);

function firstNameOf(raw: string | null | undefined, isZh: boolean): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return isZh ? "朋友" : "there";
  return trimmed.split(/\s+/)[0] || trimmed;
}

export function assertConversationWritable(conversation: { kind: string }): void {
  if (conversation.kind === "subagent") {
    throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Direct subagent messages are disabled. Use the parent conversation.");
  }
  if (conversation.kind === "channel_mirror") {
    throw new ApiHttpError(
      403,
      ErrorCodes.CHANNEL_MIRROR_READONLY,
      "channel_mirror conversations are read-only in Web",
    );
  }
}

conversationRoutes.get("/api/conversations", async (c) => {
  const user = await requireUser(c);
  const [sorted, subagents] = await Promise.all([
    db.select().from(conversations)
      .where(and(eq(conversations.ownerUserId, user.id), ne(conversations.kind, "subagent")))
      .orderBy(desc(conversations.updatedAt)),
    db.select({
      id: conversations.id, title: conversations.title, kind: conversations.kind, updatedAt: conversations.updatedAt,
      parentConversationId: conversations.parentConversationId, taskId: backgroundTasks.id, status: backgroundTasks.status,
    }).from(conversations).leftJoin(backgroundTasks, and(
      eq(backgroundTasks.subagentConversationId, conversations.id), eq(backgroundTasks.userId, user.id),
      eq(backgroundTasks.kind, "subagent"),
    )).where(and(eq(conversations.ownerUserId, user.id), eq(conversations.kind, "subagent")))
      .orderBy(desc(sql`coalesce(${backgroundTasks.status} = 'running', false)`), desc(conversations.updatedAt)).limit(100),
  ]);
  const main = sorted.find((row) => row.kind === "main") ?? await getOrCreateMainConversation(user.id);
  const sideQuests = sorted.filter((row) => row.kind === "side_quest");
  const automations = sorted.filter((row) => row.kind === "automation");
  const channelMirrors = sorted.filter((row) => row.kind === "channel_mirror");
  const unreadAutomations = automations.filter((row) => row.unread).length;
  const mirrorIds = channelMirrors.map((row) => row.id);
  const bindings =
    mirrorIds.length > 0
      ? await db
          .select()
          .from(channelConversationBindings)
          .where(
            inArray(channelConversationBindings.conversationId, mirrorIds),
          )
      : [];
  const bindingByConversation = new Map(
    bindings.map((binding) => [binding.conversationId, binding]),
  );
  const enrichedMirrors = channelMirrors.map((row) => {
    const binding = bindingByConversation.get(row.id);
    return {
      ...row,
      isGroup: (row.title ?? "").startsWith("Group: "),
      groupPolicy: binding?.groupPolicy ?? null,
      channelConnectionId: binding?.channelConnectionId ?? null,
      platformConversationId: binding?.platformConversationId ?? null,
    };
  });
  return c.json({
    main,
    sideQuests,
    subagents,
    automations,
    channelMirrors: enrichedMirrors,
    unreadAutomations,
  });
});

conversationRoutes.post("/api/conversations/side-quest", async (c) => {
  const user = await requireUser(c);
  const body = await parseJsonBody(c, sideQuestSchema);
  let parent = null;
  if (body.parentConversationId) {
    parent = await findConversationForUser(body.parentConversationId, user.id);
    if (!parent) {
      throw new ApiHttpError(404, "not_found", "Parent conversation not found");
    }
  }
  const created = await db.transaction(async (tx) => {
    const [conv] = await tx
      .insert(conversations)
      .values({
        ownerUserId: user.id,
        kind: "side_quest",
        parentConversationId: parent?.id ?? null,
        title: body.title ?? "Side quest",
        permissionMode: parent?.permissionMode ?? "build",
        allowOthersPersonalResources: false,
        lastUsedModelJson: parent?.lastUsedModelJson ?? null,
        topicStartSeq: parent?.topicStartSeq ?? 0,
      })
      .returning();
    if (parent && conv) {
      // Clone the exact parent prefix (including tool-call / tool-result) so /btw
      // hits the parent's prompt cache while remaining fully isolated.
      await cloneConversationMessages(parent.id, conv.id, tx);
    }
    return conv;
  });
  return c.json(created);
});

conversationRoutes.get("/api/conversations/:id/messages", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const conversation = await findConversationForUser(id, user.id);
  if (!conversation) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  const [activeRun, rows, approvals, [binding]] = await Promise.all([
    findActiveRun(id),
    listMessages(id),
    db.select().from(pendingApprovals).where(and(
      eq(pendingApprovals.conversationId, id),
      eq(pendingApprovals.status, "pending"),
    )),
    conversation.kind === "channel_mirror"
      ? db.select().from(channelConversationBindings).where(eq(channelConversationBindings.conversationId, id)).limit(1)
      : [],
  ]);
  return c.json({
    messages: rows,
    pendingApprovals: approvals.map(sanitizeApproval),
    activeRunId: activeRun?.id ?? null,
    lastUsedModel: conversation.lastUsedModelJson ?? null,
    permissionMode: conversation.permissionMode,
    allowOthersPersonalResources: conversation.allowOthersPersonalResources,
    kind: conversation.kind,
    conversation,
    channelBinding: binding
      ? {
          id: binding.id,
          channelConnectionId: binding.channelConnectionId,
          channelType: binding.channelType,
          platformConversationId: binding.platformConversationId,
          orgId: binding.orgId,
          groupPolicy: binding.groupPolicy,
        }
      : null,
  });
});

conversationRoutes.patch("/api/conversations/:id", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const conversation = await findConversationForUser(id, user.id);
  if (!conversation) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  assertConversationWritable(conversation);
  const body = await parseJsonBody(c, patchConversationSchema);
  const updates: Record<string, unknown> = { updatedAt: new Date() };
  if (body.permissionMode) updates.permissionMode = body.permissionMode;
  if (body.allowOthersPersonalResources !== undefined) {
    updates.allowOthersPersonalResources = body.allowOthersPersonalResources;
  }
  const [updated] = await db
    .update(conversations)
    .set(updates)
    .where(eq(conversations.id, id))
    .returning();
  return c.json(updated);
});

conversationRoutes.post("/api/conversations/:id/messages", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const conversation = await findConversationForUser(id, user.id);
  if (!conversation) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  assertConversationWritable(conversation);
  const body = await parseJsonBody(c, SendMessageInputSchema);
  const result = await dispatchUserMessage({
    conversationId: id,
    userId: user.id,
    content: body.content,
    attachments: body.attachments,
    model: body.model,
    permissionMode: body.permissionMode,
    steer: body.steer,
    interrupt: body.interrupt,
    triggerSource: "web",
  });
  return c.json({
    runId: result.runId,
    messageId: result.messageId,
    queued: result.queued,
  });
});

conversationRoutes.get("/api/conversations/:id/pending-messages", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  // An owned conversation with an empty queue still produces one row.
  const rows = await db
    .select({ item: pendingMessages })
    .from(conversations)
    .leftJoin(
      pendingMessages,
      and(
        eq(pendingMessages.conversationId, conversations.id),
        ne(conversations.kind, "channel_mirror"),
        eq(pendingMessages.userId, user.id),
        eq(pendingMessages.status, "pending"),
      ),
    )
    .where(and(eq(conversations.id, id), eq(conversations.ownerUserId, user.id)))
    .orderBy(asc(pendingMessages.createdAt), asc(pendingMessages.id));
  if (!rows.length) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  return c.json({ items: rows.flatMap(({ item }) => item ? [toPendingMessageItem(item)] : []) });
});

conversationRoutes.patch(
  "/api/conversations/:id/pending-messages/:pendingId",
  async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const pendingId = c.req.param("pendingId");
    const conversation = await findConversationForUser(id, user.id);
    if (!conversation) {
      throw new ApiHttpError(404, "not_found", "Conversation not found");
    }
    assertConversationWritable(conversation);
    const body = await parseJsonBody(c, patchPendingMessageSchema);
    const updates: Record<string, unknown> = { updatedAt: new Date() };
    if (body.content !== undefined) updates.content = body.content;
    if (body.steer !== undefined) updates.steer = body.steer;
    const [updated] = await db
      .update(pendingMessages)
      .set(updates)
      .where(
        and(
          eq(pendingMessages.id, pendingId),
          eq(pendingMessages.conversationId, id),
          eq(pendingMessages.userId, user.id),
          eq(pendingMessages.status, "pending"),
        ),
      )
      .returning();
    if (!updated) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pending message not found");
    }
    return c.json({ item: toPendingMessageItem(updated) });
  },
);

conversationRoutes.delete(
  "/api/conversations/:id/pending-messages/:pendingId",
  async (c) => {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const pendingId = c.req.param("pendingId");
    const conversation = await findConversationForUser(id, user.id);
    if (!conversation) {
      throw new ApiHttpError(404, "not_found", "Conversation not found");
    }
    assertConversationWritable(conversation);
    const [deleted] = await db
      .delete(pendingMessages)
      .where(
        and(
          eq(pendingMessages.id, pendingId),
          eq(pendingMessages.conversationId, id),
          eq(pendingMessages.userId, user.id),
          eq(pendingMessages.status, "pending"),
        ),
      )
      .returning({ id: pendingMessages.id });
    if (!deleted) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pending message not found");
    }
    return c.json({ ok: true });
  },
);

conversationRoutes.post("/api/conversations/:id/commands", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const conversation = await findConversationForUser(id, user.id);
  if (!conversation) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  assertConversationWritable(conversation);
  const body = await parseJsonBody(c, commandSchema);
  switch (body.command) {
    case "/compact": {
      const [pref] = await db
        .select({ telemetryOptIn: userPreferences.telemetryOptIn })
        .from(userPreferences)
        .where(eq(userPreferences.userId, user.id))
        .limit(1);
      const result = await withLangfuseOperationSpan(
        {
          userId: user.id,
          sessionId: id,
          traceName: `compact:${id}`,
          tags: ["manual_compact"],
          detachContext: true,
          optIn: Boolean(pref?.telemetryOptIn),
        },
        "compact_conversation",
        { "helloovo.compact.source": "manual" },
        () =>
          compactConversation(id, user.id, {
            ...(body.instruction ? { instruction: body.instruction } : {}),
          }),
      );
      return c.json({ ok: true, command: body.command, ...result });
    }
    case "/new": {
      const divider = await appendMessage({
        conversationId: id,
        role: "system_divider",
        partsJson: [{ type: "text", text: "New topic" }],
        userId: user.id,
      });
      await db
        .update(conversations)
        .set({ topicStartSeq: divider.seq, updatedAt: new Date() })
        .where(eq(conversations.id, id));
      return c.json({ ok: true, command: body.command, topicStartSeq: divider.seq });
    }
    case "/undo": {
      const all = await listMessages(id, { minSeq: conversation.topicStartSeq });
      const activeMessages = all.filter((row) => row.supersededBySeq === null);
      if (activeMessages.length === 0) {
        return c.json({ ok: true, command: body.command, undone: 0 });
      }
      let lastUserIndex = -1;
      for (let i = activeMessages.length - 1; i >= 0; i -= 1) {
        if (activeMessages[i]!.role === "user") {
          lastUserIndex = i;
          break;
        }
      }
      const target = activeMessages[lastUserIndex];
      if (!target) {
        return c.json({ ok: true, command: body.command, undone: 0 });
      }
      const nextSeq =
        (all[all.length - 1]?.seq ?? 0) + 1;
      const toUndo = activeMessages.slice(lastUserIndex);
      await db
        .update(messages)
        .set({ supersededBySeq: nextSeq, updatedAt: new Date() })
        .where(
          inArray(
            messages.id,
            toUndo.map((row) => row.id),
          ),
        );
      return c.json({ ok: true, command: body.command, undone: toUndo.length });
    }
    case "/help":
      return c.json({
        ok: true,
        command: body.command,
        help: [
          "/new - start a fresh topic divider",
          "/compact - manually compact earlier context",
          "/undo - remove the last user turn and replies",
          "/help - show available commands",
        ],
      });
    default:
      return c.json({ ok: true, command: body.command });
  }
});

conversationRoutes.get("/api/conversations/:id/tasks", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const conversation = await findConversationForUser(id, user.id);
  if (!conversation) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  const tasks = await listBackgroundTasksForConversation(id, user.id, 30);
  return c.json({ tasks });
});

conversationRoutes.post("/api/tasks/:taskId/kill", async (c) => {
  const user = await requireUser(c);
  const taskId = c.req.param("taskId");
  const result = await killBackgroundTask(taskId, user.id);
  if (!result.ok) {
    return c.json(
      { error: result.error ?? { code: "not_found", message: "Task not found" } },
      404,
    );
  }
  return c.json(result);
});

conversationRoutes.post("/api/runs/:runId/cancel", async (c) => {
  const user = await requireUser(c);
  const runId = c.req.param("runId");
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!run || run.userId !== user.id) {
    throw new ApiHttpError(404, "not_found", "Run not found");
  }
  await cancelRun(runId);
  return c.json({ ok: true });
});

conversationRoutes.post("/api/conversations/:id/onboarding", async (c) => {
  const user = await requireUser(c);
  const id = c.req.param("id");
  const conversation = await findConversationForUser(id, user.id);
  if (!conversation) {
    throw new ApiHttpError(404, "not_found", "Conversation not found");
  }
  if (conversation.kind !== "main") {
    return c.json(
      { error: { code: ErrorCodes.VALIDATION_ERROR, message: "Onboarding only applies to main conversation" } },
      400,
    );
  }
  const body = await parseJsonBody(c, onboardingSchema);
  const isZh = body.language === "zh";
  await getMemoryDocuments(user.id);

  if (body.action === "seed") {
    const existing = await listMessages(id, { limit: 1 });
    if (existing.length > 0) {
      return c.json({ seeded: false, messages: [] });
    }
    const name = firstNameOf(user.name, isZh);
    const greeting1 = isZh
      ? `嘿，${name}，我是你的个人助理，我可以帮你分担不少事情噢。`
      : `Hey ${name}, I'm your personal assistant. I can help take a lot off your plate.`;
    const greeting2 = isZh
      ? "你想叫我什么名字，或者希望我是什么风格？随时可以在 设置 → 记忆 里改我的人设噢。"
      : "What would you like to call me, or how should I sound? You can always update my persona later in Settings → Memory.";
    const messages = await appendMessagesAtomic(id, [greeting1, greeting2].map((text) => ({
      role: "assistant",
      partsJson: [{ type: "text", text }],
      userId: user.id,
    })));
    return c.json({ seeded: true, messages });
  }

  const existing = await listMessages(id, { limit: 3 });
  if (existing.length > 2) {
    return c.json({ ok: true, soulSaved: false, messages: [] });
  }

  const nickname = (body.nickname ?? "").trim();
  const note = (body.note ?? "").trim();
  const skipped = Boolean(body.skipped) || (!nickname && !note);
  const replies: AppendMessageInput[] = [];

  if (!skipped) {
    const soulLines: string[] = [];
    if (nickname) soulLines.push(`Name: ${nickname}`);
    if (note) soulLines.push(note);
    await updateMemoryDocument({
      userId: user.id,
      docKey: "SOUL.md",
      content: soulLines.join("\n"),
      createdBy: "user",
    });
    const userParts: string[] = [];
    if (nickname) {
      userParts.push(isZh ? `以后叫你「${nickname}」。` : `You can call yourself ${nickname}.`);
    }
    if (note) userParts.push(note);
    replies.push({
      role: "user",
      partsJson: [{ type: "text", text: userParts.join("\n") }],
      userId: user.id,
    });
  }

  const ackText = skipped
    ? isZh
      ? "没问题，我们先继续叫我 OvO 吧，之后随时可以改。"
      : "No problem — we'll stick with OvO for now. You can change this anytime."
    : isZh
      ? `记下来啦${nickname ? `，以后我就叫 ${nickname}` : ""}，已经写入你的 Soul 人设里了。`
      : `Got it${nickname ? ` — I'll go by ${nickname}` : ""}. I've saved that to your Soul note.`;
  const introText = isZh
    ? "我想让你知道我能帮你不少忙呢：我有自己的云端工作区，所以你电脑关机了我也可以帮忙；另外经过你的同意，我还能连接并控制你的电脑做不少事。\n\n想先试试看连接 Gmail 或 Google 日历吗？通过 Composio 可以连接很多应用，或者也可以先配对一台设备。"
    : "A quick intro: I have my own cloud workspace, so I can keep helping even when your computer is off. With your permission, I can also connect to and operate your paired devices.\n\nWant to start by connecting Gmail or Google Calendar via Composio, or pairing a device?";

  for (const text of [ackText, introText]) {
    replies.push({ role: "assistant", partsJson: [{ type: "text", text }], userId: user.id });
  }
  const created = await appendMessagesAtomic(id, replies);
  return c.json({ ok: true, soulSaved: !skipped, messages: created });
});

conversationRoutes.get("/api/runs/:runId/stream", async (c) => {
  const user = await requireUser(c);
  const runId = c.req.param("runId");
  const [run] = await db
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId))
    .limit(1);
  if (!run || run.userId !== user.id) {
    throw new ApiHttpError(404, "not_found", "Run not found");
  }
  const afterSeq = Math.max(0, parseQueryInt(c.req.query("after_seq"), 0));
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    await stream.write(": connected\n\n");
    let lastSeq = afterSeq;
    const writeEvents = async (events: RunStreamEvent[]) => {
      for (const event of events) {
        await stream.writeSSE({
          event: event.type,
          id: String(event.seq),
          data: JSON.stringify(event),
        });
        lastSeq = event.seq;
        if (event.type === "done") return true;
      }
      return false;
    };
    const initial = await eventBus.getSinceAsync(runId, afterSeq);
    if (await writeEvents(initial.events)) {
      await stream.close();
      return;
    }
    if (
      initial.events.length === 0 &&
      ["completed", "failed", "cancelled", "interrupted"].includes(run.status)
    ) {
      const terminalStatus = run.status as
        | "completed"
        | "failed"
        | "cancelled"
        | "interrupted";
      await writeEvents([
        {
          seq: lastSeq + 1,
          runId,
          type: "done",
          status: terminalStatus,
        },
      ]);
      await stream.close();
      return;
    }
    while (!stream.aborted) {
      const batch = await eventBus.waitForEvents(
        runId,
        lastSeq,
        5_000,
        c.req.raw.signal,
      );
      if (stream.aborted) break;
      if (!batch || batch.events.length === 0) {
        if (await eventBus.isDoneAsync(runId)) {
          // A timeout can race the final Redis append. Flush the tail before closing.
          const remaining = await eventBus.getSinceAsync(runId, lastSeq);
          if (!await writeEvents(remaining.events)) {
            const status = await eventBus.getDoneStatusAsync(runId);
            if (status) await writeEvents([{ runId, seq: lastSeq + 1, type: "done", status }]);
          }
          break;
        }
        await stream.write(": ping\n\n");
        continue;
      }
      // The writer may already be done while this batch only contains the
      // first token of its last burst. Keep draining up to the actual done event.
      if (await writeEvents(batch.events)) break;
    }
    await stream.close();
  });
});
