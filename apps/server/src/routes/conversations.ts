import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import { and, eq, inArray } from "drizzle-orm";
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
  conversations,
  messages,
  pendingApprovals,
} from "../db/schema.js";
import {
  appendMessage,
  findActiveRun,
  findConversationForUser,
  getOrCreateMainConversation,
  listMessages,
} from "../db/conversation-repo.js";
import { cancelRun, dispatchUserMessage } from "../agent/runtime.js";
import { compactConversation } from "../agent/compaction.js";
import { eventBus } from "../agent/event-bus.js";
import {
  ApiHttpError,
  handleRouteError,
  parseJsonBody,
  parseQueryInt,
  requireUser,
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

const commandSchema = z.object({
  command: z.enum(["/new", "/compact", "/undo", "/help"]),
  args: z.string().optional(),
});

export function assertConversationWritable(conversation: { kind: string }): void {
  if (conversation.kind === "channel_mirror") {
    throw new ApiHttpError(
      403,
      ErrorCodes.CHANNEL_MIRROR_READONLY,
      "channel_mirror conversations are read-only in Web",
    );
  }
}

conversationRoutes.get("/api/conversations", async (c) => {
  try {
    const user = await requireUser(c);
    await getOrCreateMainConversation(user.id);
    const rows = await db.select().from(conversations).where(
      eq(conversations.ownerUserId, user.id),
    );
    const sorted = [...rows].sort(
      (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime(),
    );
    const main = sorted.find((row) => row.kind === "main") ?? null;
    const sideQuests = sorted.filter((row) => row.kind === "side_quest");
    const automations = sorted.filter((row) => row.kind === "automation");
    const channelMirrors = sorted.filter((row) => row.kind === "channel_mirror");
    const unreadAutomations = automations.filter((row) => row.unread).length;
    return c.json({
      main,
      sideQuests,
      automations,
      channelMirrors,
      unreadAutomations,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.post("/api/conversations/side-quest", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, sideQuestSchema);
    let parent = null;
    if (body.parentConversationId) {
      parent = await findConversationForUser(body.parentConversationId, user.id);
      if (!parent) {
        return c.json({ error: { code: "not_found", message: "Parent conversation not found" } }, 404);
      }
    }
    const [created] = await db
      .insert(conversations)
      .values({
        ownerUserId: user.id,
        kind: "side_quest",
        parentConversationId: parent?.id ?? null,
        title: body.title ?? "Side quest",
        permissionMode: parent?.permissionMode ?? "ask",
        allowOthersPersonalResources: false,
        lastUsedModelJson: parent?.lastUsedModelJson ?? null,
      })
      .returning();
    return c.json(created);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.get("/api/conversations/:id/messages", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const conversation = await findConversationForUser(id, user.id);
    if (!conversation) {
      return c.json({ error: { code: "not_found", message: "Conversation not found" } }, 404);
    }
    const rows = await listMessages(id);
    const approvals = await db
      .select()
      .from(pendingApprovals)
      .where(
        and(
          eq(pendingApprovals.conversationId, id),
          eq(pendingApprovals.status, "pending"),
        ),
      );
    const activeRun = await findActiveRun(id);
    return c.json({
      messages: rows,
      pendingApprovals: approvals,
      activeRunId: activeRun?.id ?? null,
      lastUsedModel: conversation.lastUsedModelJson ?? null,
      permissionMode: conversation.permissionMode,
      allowOthersPersonalResources: conversation.allowOthersPersonalResources,
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.patch("/api/conversations/:id", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const conversation = await findConversationForUser(id, user.id);
    if (!conversation) {
      return c.json({ error: { code: "not_found", message: "Conversation not found" } }, 404);
    }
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
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.post("/api/conversations/:id/messages", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const conversation = await findConversationForUser(id, user.id);
    if (!conversation) {
      return c.json({ error: { code: "not_found", message: "Conversation not found" } }, 404);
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
    return c.json({ runId: result.runId, messageId: result.messageId });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.post("/api/conversations/:id/commands", async (c) => {
  try {
    const user = await requireUser(c);
    const id = c.req.param("id");
    const conversation = await findConversationForUser(id, user.id);
    if (!conversation) {
      return c.json({ error: { code: "not_found", message: "Conversation not found" } }, 404);
    }
    assertConversationWritable(conversation);
    const body = await parseJsonBody(c, commandSchema);
    switch (body.command) {
      case "/compact": {
        const result = await compactConversation(id, user.id);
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
        const all = await listMessages(id);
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
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.post("/api/runs/:runId/cancel", async (c) => {
  try {
    const user = await requireUser(c);
    const runId = c.req.param("runId");
    const [run] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    if (!run || run.userId !== user.id) {
      return c.json({ error: { code: "not_found", message: "Run not found" } }, 404);
    }
    await cancelRun(runId);
    return c.json({ ok: true });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

conversationRoutes.get("/api/runs/:runId/stream", async (c) => {
  try {
    const user = await requireUser(c);
    const runId = c.req.param("runId");
    const [run] = await db
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId))
      .limit(1);
    if (!run || run.userId !== user.id) {
      return c.json({ error: { code: "not_found", message: "Run not found" } }, 404);
    }
    const afterSeq = Math.max(0, parseQueryInt(c.req.query("after_seq"), 0));
    return streamSSE(c, async (stream) => {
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
      const initial = eventBus.getSince(runId, afterSeq);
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
          15_000,
          c.req.raw.signal,
        );
        if (stream.aborted) break;
        if (!batch) {
          await stream.write(": ping\n\n");
          continue;
        }
        if (await writeEvents(batch.events)) break;
        if (eventBus.isDone(runId)) break;
      }
      await stream.close();
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
