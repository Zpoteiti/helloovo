import { Hono } from "hono";
import { and, desc, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { ErrorCodes, PermissionModeSchema } from "@helloovo/shared";
import { db } from "../db/index.js";
import {
  backgroundTasks,
  members,
  organizations,
  providerCredentials,
  userPreferences,
  users,
  voiceCalls,
} from "../db/schema.js";
import {
  appendMessagesAtomic,
  findConversationForUser,
  listMessages,
} from "../db/conversation-repo.js";
import { decryptAtRest } from "../lib/crypto.js";
import {
  canAccessModelCredential,
  listSharedResourceIds,
} from "../security/access.js";
import { clampSubagentMode } from "../security/permission-engine.js";
import { CapabilityMismatchError } from "../models/registry.js";
import { findCatalogEntry } from "../models/catalog.js";
import { getMemoryDocuments } from "../memory/service.js";
import { isGroupChannelConversation } from "../channels/formatting.js";
import {
  formatBackgroundTaskNotice,
  type BackgroundTaskNotice,
  type BackgroundTaskStatus,
} from "../agent/background-tasks.js";
import { triggerBackgroundWakeupRun } from "../agent/runtime.js";
import { issueVoiceSession } from "../voice/adapters.js";
import { buildVoiceSystemInstructions } from "../voice/context.js";
import {
  hasActiveVoiceCallAsync,
  registerActiveVoiceCall,
  touchActiveVoiceCall,
  unregisterActiveVoiceCall,
} from "../voice/registry.js";
import { buildVoiceToolSpecs, executeVoiceToolCall } from "../voice/tools.js";
import type {
  VoiceActiveTask,
  VoiceCallRecord,
  VoiceModelOption,
  VoiceProtocol,
  VoiceTaskNotice,
} from "../voice/types.js";
import { assertConversationWritable } from "./conversations.js";
import {
  ApiHttpError,
  handleRouteError,
  parseJsonBody,
  requireUser,
} from "./helpers.js";

export const voiceRoutes = new Hono();

const SUPPORTED_VOICE_PROVIDERS = new Set(["openai", "google"]);

const DEFAULT_OPENAI_VOICE_MODELS = [
  "gpt-realtime-2.1",
  "gpt-realtime-2.1-mini",
  "gpt-realtime",
  "gpt-realtime-mini",
];
const DEFAULT_GOOGLE_VOICE_MODELS = [
  "gemini-2.5-flash-native-audio-latest",
  "gemini-3.8-live",
  "gemini-live-1",
  "gemini-4-live",
];

const OPENAI_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "sage",
  "shimmer",
  "verse",
];
const GOOGLE_VOICES = ["Puck", "Charon", "Kore", "Fenrir", "Aoede"];

function protocolForProvider(provider: "openai" | "google"): VoiceProtocol {
  return provider === "openai" ? "openai_webrtc" : "gemini_live_ws";
}

function voicesForProvider(provider: "openai" | "google"): {
  defaultVoice: string;
  voices: string[];
} {
  if (provider === "openai") {
    return { defaultVoice: OPENAI_VOICES[0]!, voices: OPENAI_VOICES };
  }
  return { defaultVoice: GOOGLE_VOICES[0]!, voices: GOOGLE_VOICES };
}

function defaultModelsForProvider(provider: "openai" | "google"): string[] {
  return provider === "openai"
    ? DEFAULT_OPENAI_VOICE_MODELS
    : DEFAULT_GOOGLE_VOICE_MODELS;
}

function serializeVoiceCall(
  row: typeof voiceCalls.$inferSelect,
): VoiceCallRecord {
  return {
    id: row.id,
    conversationId: row.conversationId,
    provider: row.provider,
    modelId: row.modelId,
    protocol: row.protocol,
    voice: row.voice ?? null,
    permissionMode: row.permissionMode,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    durationSeconds: row.durationSeconds ?? null,
  };
}

function noticeNeedsApproval(row: typeof backgroundTasks.$inferSelect): boolean {
  if (row.errorCode === "approval_denied") return true;
  const hay = `${row.resultSummary ?? ""}\n${row.errorMessage ?? ""}`.toLowerCase();
  return (
    hay.includes("approval_denied") ||
    hay.includes("cannot prompt for human approval")
  );
}

const startVoiceCallSchema = z.object({
  conversationId: z.string().min(1),
  credentialId: z.string().min(1),
  modelId: z.string().trim().min(1).max(200),
  voice: z.string().trim().min(1).max(80).optional(),
  permissionMode: PermissionModeSchema,
});

const appendTurnsSchema = z.object({
  turns: z
    .array(
      z.object({
        role: z.enum(["user", "assistant"]),
        text: z.string().max(16_000),
      }),
    )
    .min(1)
    .max(50),
});

const voiceToolCallSchema = z.object({
  toolCallId: z.string().trim().min(1).max(200),
  toolName: z.string().trim().min(1).max(120),
  args: z.record(z.string(), z.unknown()).default({}),
  spokenText: z.string().max(8_000).optional(),
});

const endVoiceCallSchema = z.object({
  status: z.enum(["ended", "failed"]).optional(),
});

voiceRoutes.get("/api/voice/models", async (c) => {
  try {
    const user = await requireUser(c);
    const personalRows = await db
      .select()
      .from(providerCredentials)
      .where(
        and(
          eq(providerCredentials.userId, user.id),
          eq(providerCredentials.capability, "voice_realtime"),
        ),
      )
      .orderBy(desc(providerCredentials.createdAt));

    const orgMemberships = await db
      .select({ orgId: organizations.id, orgName: organizations.name })
      .from(members)
      .innerJoin(organizations, eq(organizations.id, members.organizationId))
      .where(eq(members.userId, user.id));
    const orgNameById = new Map(orgMemberships.map((m) => [m.orgId, m.orgName]));
    const orgIds = orgMemberships.map((m) => m.orgId);

    const orgRows =
      orgIds.length > 0
        ? await db
            .select()
            .from(providerCredentials)
            .where(
              and(
                inArray(providerCredentials.orgId, orgIds),
                eq(providerCredentials.capability, "voice_realtime"),
              ),
            )
            .orderBy(desc(providerCredentials.createdAt))
        : [];

    const sharedRoleMap = await listSharedResourceIds(
      user.id,
      "provider_credential",
    );
    const sharedIds = [...sharedRoleMap.keys()];
    const sharedRows =
      sharedIds.length > 0
        ? await db
            .select()
            .from(providerCredentials)
            .where(
              and(
                inArray(providerCredentials.id, sharedIds),
                eq(providerCredentials.capability, "voice_realtime"),
              ),
            )
            .orderBy(desc(providerCredentials.createdAt))
        : [];

    const seen = new Set<string>();
    const models: VoiceModelOption[] = [];
    const pushCred = (
      cred: typeof providerCredentials.$inferSelect,
      scope: "personal" | "org" | "shared",
    ) => {
      if (seen.has(cred.id)) return;
      seen.add(cred.id);
      if (!SUPPORTED_VOICE_PROVIDERS.has(cred.provider)) return;
      const provider = cred.provider as "openai" | "google";
      const protocol = protocolForProvider(provider);
      const { defaultVoice, voices } = voicesForProvider(provider);
      const configured = (cred.modelIdsJson ?? [])
        .map((id) => id.trim())
        .filter((id) => {
          if (!id || id === "*") return false;
          const catalog = findCatalogEntry(id);
          return !catalog || catalog.capabilities.includes("voice_realtime");
        });
      const modelIds =
        configured.length > 0 ? configured : defaultModelsForProvider(provider);
      for (const modelId of modelIds) {
        models.push({
          credentialId: cred.id,
          label: cred.label,
          provider,
          protocol,
          modelId,
          scope,
          orgId: cred.orgId ?? null,
          orgName: cred.orgId ? (orgNameById.get(cred.orgId) ?? null) : null,
          defaultVoice,
          voices,
        });
      }
    };

    for (const row of personalRows) pushCred(row, "personal");
    for (const row of orgRows) pushCred(row, "org");
    for (const row of sharedRows) pushCred(row, "shared");

    return c.json({ models });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

voiceRoutes.post("/api/voice/calls", async (c) => {
  try {
    const user = await requireUser(c);
    const body = await parseJsonBody(c, startVoiceCallSchema);

    const conversation = await findConversationForUser(
      body.conversationId,
      user.id,
    );
    if (!conversation) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Conversation not found");
    }
    assertConversationWritable(conversation);

    const [credential] = await db
      .select()
      .from(providerCredentials)
      .where(eq(providerCredentials.id, body.credentialId))
      .limit(1);
    if (!credential) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Voice credential not found");
    }
    if (credential.capability !== "voice_realtime") {
      throw new CapabilityMismatchError(credential.capability, "voice_realtime");
    }
    if (!(await canAccessModelCredential(user.id, credential))) {
      throw new ApiHttpError(403, ErrorCodes.FORBIDDEN, "Voice credential not accessible");
    }
    if (!SUPPORTED_VOICE_PROVIDERS.has(credential.provider)) {
      throw new ApiHttpError(
        400,
        "unsupported_voice_provider",
        `Voice provider "${credential.provider}" is not supported`,
      );
    }

    const provider = credential.provider as "openai" | "google";
    const protocol = protocolForProvider(provider);
    const clampedMode = clampSubagentMode(
      conversation.permissionMode,
      body.permissionMode,
    );
    const voiceChoice =
      body.voice ?? voicesForProvider(provider).defaultVoice;

    const isGroupChannel = isGroupChannelConversation(conversation);
    const [preference] = await db
      .select()
      .from(userPreferences)
      .where(eq(userPreferences.userId, user.id))
      .limit(1);
    const [userRow] = await db
      .select({ name: users.name })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    const memoryDocs = isGroupChannel
      ? null
      : await getMemoryDocuments(user.id).catch(() => null);
    const recentMessages = await listMessages(conversation.id);
    const runningTasks = await db
      .select()
      .from(backgroundTasks)
      .where(
        and(
          eq(backgroundTasks.conversationId, conversation.id),
          eq(backgroundTasks.userId, user.id),
          eq(backgroundTasks.status, "running"),
        ),
      );

    const instructions = buildVoiceSystemInstructions({
      userName: userRow?.name ?? null,
      timezone: preference?.timezone ?? "UTC",
      language: preference?.language ?? "en",
      soul: isGroupChannel ? null : (memoryDocs?.soul?.content ?? null),
      memory: isGroupChannel ? null : (memoryDocs?.memory?.content ?? null),
      isGroupChannel,
      permissionMode: clampedMode,
      messages: recentMessages,
      activeTasks: runningTasks.map((t) => ({
        id: t.id,
        role: t.role,
        label: t.label,
        modelId: t.modelId,
        status: t.status,
      })),
    });
    const tools = buildVoiceToolSpecs();

    const [call] = await db
      .insert(voiceCalls)
      .values({
        conversationId: conversation.id,
        userId: user.id,
        orgId: credential.orgId ?? null,
        credentialId: credential.id,
        provider,
        modelId: body.modelId,
        protocol,
        voice: voiceChoice,
        permissionMode: clampedMode,
        status: "active",
      })
      .returning();

    registerActiveVoiceCall(conversation.id, call!.id);
    try {
      const apiKey = decryptAtRest(credential.encryptedApiKey);
      const session = await issueVoiceSession({
        provider,
        modelId: body.modelId,
        apiKey,
        baseUrl: credential.baseUrl,
        voice: voiceChoice,
        instructions,
        tools,
      });
      return c.json(
        {
          call: serializeVoiceCall(call!),
          session,
          instructions,
          tools,
        },
        201,
      );
    } catch (error) {
      unregisterActiveVoiceCall(conversation.id, call!.id);
      await db
        .update(voiceCalls)
        .set({
          status: "failed",
          endedAt: new Date(),
          durationSeconds: 0,
          updatedAt: new Date(),
        })
        .where(eq(voiceCalls.id, call!.id))
        .catch(() => undefined);
      throw error;
    }
  } catch (error) {
    return handleRouteError(c, error);
  }
});

voiceRoutes.post("/api/voice/calls/:id/turns", async (c) => {
  try {
    const user = await requireUser(c);
    const callId = c.req.param("id");
    const body = await parseJsonBody(c, appendTurnsSchema);

    const [call] = await db
      .select()
      .from(voiceCalls)
      .where(and(eq(voiceCalls.id, callId), eq(voiceCalls.userId, user.id)))
      .limit(1);
    if (!call) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Voice call not found");
    }
    const endedGraceMs = 10_000;
    if (
      call.status === "failed" ||
      (call.status === "ended" &&
        call.endedAt &&
        Date.now() - call.endedAt.getTime() > endedGraceMs)
    ) {
      throw new ApiHttpError(
        409,
        "voice_call_inactive",
        "Voice call is no longer active",
      );
    }
    const conversation = await findConversationForUser(
      call.conversationId,
      user.id,
    );
    if (!conversation) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Conversation not found");
    }
    assertConversationWritable(conversation);

    if (call.status === "active") {
      touchActiveVoiceCall(call.conversationId, call.id);
      await db
        .update(voiceCalls)
        .set({ updatedAt: new Date() })
        .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "active")))
        .catch(() => undefined);
    }

    const nonEmpty = body.turns
      .map((t) => ({ role: t.role, text: t.text.trim() }))
      .filter((t) => t.text.length > 0);
    if (nonEmpty.length === 0) {
      return c.json({ saved: 0, messageIds: [] });
    }

    const inserted = await appendMessagesAtomic(
      call.conversationId,
      nonEmpty.map((turn) => ({
        role: turn.role,
        partsJson: [
          { type: "voice-meta", voiceCallId: call.id },
          { type: "text", text: turn.text },
        ],
        userId: user.id,
      })),
    );
    return c.json({
      saved: inserted.length,
      messageIds: inserted.map((m) => m.id),
    });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

voiceRoutes.post("/api/voice/calls/:id/tool-call", async (c) => {
  try {
    const user = await requireUser(c);
    const callId = c.req.param("id");
    const body = await parseJsonBody(c, voiceToolCallSchema);

    const [call] = await db
      .select()
      .from(voiceCalls)
      .where(and(eq(voiceCalls.id, callId), eq(voiceCalls.userId, user.id)))
      .limit(1);
    if (!call) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Voice call not found");
    }
    if (call.status !== "active") {
      throw new ApiHttpError(409, "voice_call_inactive", "Voice call is no longer active");
    }

    const conversation = await findConversationForUser(
      call.conversationId,
      user.id,
    );
    if (!conversation) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Conversation not found");
    }
    assertConversationWritable(conversation);

    touchActiveVoiceCall(call.conversationId, call.id);
    await db
      .update(voiceCalls)
      .set({ updatedAt: new Date() })
      .where(and(eq(voiceCalls.id, call.id), eq(voiceCalls.status, "active")))
      .catch(() => undefined);

    const outcome = await executeVoiceToolCall({
      voiceCallId: call.id,
      voiceCallPermissionMode: call.permissionMode,
      conversation,
      userId: user.id,
      toolCallId: body.toolCallId,
      toolName: body.toolName,
      args: body.args,
      spokenText: body.spokenText,
    });
    return c.json(outcome);
  } catch (error) {
    return handleRouteError(c, error);
  }
});

voiceRoutes.get("/api/voice/calls/:id/notices", async (c) => {
  try {
    const user = await requireUser(c);
    const callId = c.req.param("id");

    const [call] = await db
      .select()
      .from(voiceCalls)
      .where(and(eq(voiceCalls.id, callId), eq(voiceCalls.userId, user.id)))
      .limit(1);
    if (!call) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Voice call not found");
    }

    const claimed = await db.transaction(async (tx) => {
      // Lock and re-verify call status inside the transaction so /notices and
      // /end can never race and silently drop a completion notice.
      const [locked] = await tx
        .select({
          id: voiceCalls.id,
          status: voiceCalls.status,
          updatedAt: voiceCalls.updatedAt,
        })
        .from(voiceCalls)
        .where(and(eq(voiceCalls.id, callId), eq(voiceCalls.userId, user.id)))
        .for("update")
        .limit(1);
      if (!locked || locked.status !== "active") {
        return [];
      }
      const now = new Date();
      if (now.getTime() - locked.updatedAt.getTime() > 10_000) {
        await tx
          .update(voiceCalls)
          .set({ updatedAt: now })
          .where(eq(voiceCalls.id, locked.id));
      }
      const updated = await tx
        .update(backgroundTasks)
        .set({ wakePending: false, updatedAt: now })
        .where(
          and(
            eq(backgroundTasks.conversationId, call.conversationId),
            eq(backgroundTasks.userId, user.id),
            eq(backgroundTasks.wakePending, true),
            inArray(backgroundTasks.status, [
              "completed",
              "failed",
              "interrupted",
            ]),
          ),
        )
        .returning();
      if (updated.length > 0) {
        await appendMessagesAtomic(
          call.conversationId,
          [
            {
              role: "system_divider",
              partsJson: updated.map((row) => {
                const notice: BackgroundTaskNotice = {
                  taskId: row.id,
                  kind: row.kind,
                  role: row.role ?? "Subagent",
                  modelId: row.modelId,
                  status: row.status as BackgroundTaskStatus,
                  steps: row.steps,
                  toolCallCount: row.toolCallCount,
                  summary: row.resultSummary ?? "",
                  errorCode: row.errorCode,
                  errorMessage: row.errorMessage,
                };
                return {
                  type: "background-task-notice",
                  taskId: row.id,
                  kind: row.kind,
                  role: notice.role,
                  modelId: row.modelId ?? null,
                  status: row.status,
                  steps: row.steps,
                  toolCallCount: row.toolCallCount,
                  summary: notice.summary.slice(0, 300),
                  errorMessage: row.errorMessage ?? null,
                  text: formatBackgroundTaskNotice(notice),
                };
              }),
              userId: user.id,
            },
          ],
          tx as never,
        );
      }
      return updated;
    });
    if (call.status === "active") {
      touchActiveVoiceCall(call.conversationId, call.id);
    }

    const activeRows = await db
      .select()
      .from(backgroundTasks)
      .where(
        and(
          eq(backgroundTasks.conversationId, call.conversationId),
          eq(backgroundTasks.userId, user.id),
          eq(backgroundTasks.status, "running"),
        ),
      );

    const notices: VoiceTaskNotice[] = claimed.map((row) => ({
      taskId: row.id,
      role: row.role ?? "Subagent",
      status: row.status,
      summary: (row.resultSummary ?? row.errorMessage ?? "").slice(0, 800),
      needsApproval: noticeNeedsApproval(row),
    }));
    const activeTasks: VoiceActiveTask[] = activeRows.map((row) => ({
      id: row.id,
      role: row.role,
      label: row.label,
      modelId: row.modelId,
      status: row.status,
      startedAt: row.startedAt.toISOString(),
    }));

    return c.json({ notices, activeTasks });
  } catch (error) {
    return handleRouteError(c, error);
  }
});

voiceRoutes.post("/api/voice/calls/:id/end", async (c) => {
  try {
    const user = await requireUser(c);
    const callId = c.req.param("id");
    let endStatus: "ended" | "failed" = "ended";
    const rawText = await c.req.text().catch(() => "");
    if (rawText.trim()) {
      let jsonBody: unknown;
      try {
        jsonBody = JSON.parse(rawText);
      } catch {
        throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid JSON body");
      }
      const parsed = endVoiceCallSchema.safeParse(jsonBody);
      if (parsed.success && parsed.data.status) {
        endStatus = parsed.data.status;
      }
    }

    const [existing] = await db
      .select()
      .from(voiceCalls)
      .where(and(eq(voiceCalls.id, callId), eq(voiceCalls.userId, user.id)))
      .limit(1);
    if (!existing) {
      throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Voice call not found");
    }

    unregisterActiveVoiceCall(existing.conversationId, existing.id);

    let updated = existing;
    if (existing.status === "active") {
      const now = new Date();
      const durationSeconds = Math.max(
        0,
        Math.round((now.getTime() - existing.startedAt.getTime()) / 1000),
      );
      const [row] = await db
        .update(voiceCalls)
        .set({
          status: endStatus,
          endedAt: now,
          durationSeconds,
          updatedAt: now,
        })
        .where(
          and(eq(voiceCalls.id, existing.id), eq(voiceCalls.status, "active")),
        )
        .returning();
      if (row) updated = row;
    }

    if (!(await hasActiveVoiceCallAsync(existing.conversationId))) {
      void triggerBackgroundWakeupRun(existing.conversationId).catch(() => undefined);
    }

    return c.json({ call: serializeVoiceCall(updated) });
  } catch (error) {
    return handleRouteError(c, error);
  }
});
