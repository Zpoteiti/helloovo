import { Hono } from "hono";
import { z } from "zod";
import {
  ErrorCodes,
  formatAskQuestionAnswers,
  validateAskQuestionAnswers,
} from "@helloovo/shared";
import { findConversationById } from "../db/conversation-repo.js";
import {
  claimAndResolvePendingQuestion,
  lookupPendingQuestion,
} from "../agent/ask-question.js";
import { ApiHttpError, parseJsonBody, requireUser } from "./helpers.js";

export const askQuestionRoutes = new Hono();

const answerBodySchema = z
  .object({
    answers: z.array(z.array(z.string())),
  })
  .strict();

const dismissBodySchema = z
  .object({
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

async function requireOwnedConversation(conversationId: string, userId: string) {
  const conv = await findConversationById(conversationId);
  if (!conv) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Conversation not found");
  }
  if (conv.ownerUserId !== userId) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Only the conversation owner may answer questions",
    );
  }
  return conv;
}

askQuestionRoutes.post("/api/conversations/:id/questions/:questionId/answer", async (c) => {
  const user = await requireUser(c);
  const conversationId = c.req.param("id");
  const questionId = c.req.param("questionId");
  await requireOwnedConversation(conversationId, user.id);

  const body = await parseJsonBody(c, answerBodySchema);
  const lookedUp = await lookupPendingQuestion(questionId);
  if (!lookedUp.record) {
    if (lookedUp.resolvedStatus) {
      throw new ApiHttpError(
        409,
        ErrorCodes.CONFLICT,
        `Question already ${lookedUp.resolvedStatus}`,
      );
    }
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pending question not found");
  }
  const { record, rawJson } = lookedUp;
  if (record.conversationId !== conversationId) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pending question not found");
  }
  if (record.userId !== user.id) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Only the designated user may answer this question",
    );
  }

  const expiresMs = Date.parse(record.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= Date.now()) {
    throw new ApiHttpError(409, ErrorCodes.CONFLICT, "Question already expired");
  }

  const validated = validateAskQuestionAnswers(record.questions, body.answers);
  if (!validated.ok) {
    throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, validated.error);
  }

  const { claimed } = await claimAndResolvePendingQuestion(record, rawJson, {
    status: "answered",
    answers: validated.answers,
    resolvedByUserId: user.id,
  });
  if (!claimed) {
    throw new ApiHttpError(409, ErrorCodes.CONFLICT, "Question already resolved");
  }

  return c.json({
    ok: true,
    status: "answered" as const,
    questionId,
    answers: validated.answers,
    formatted: formatAskQuestionAnswers(record.questions, validated.answers),
  });
});

askQuestionRoutes.post("/api/conversations/:id/questions/:questionId/dismiss", async (c) => {
  const user = await requireUser(c);
  const conversationId = c.req.param("id");
  const questionId = c.req.param("questionId");
  await requireOwnedConversation(conversationId, user.id);

  let rawReason: string | undefined;
  const contentLength = c.req.header("content-length");
  if (contentLength !== "0") {
    const rawText = await c.req.text().catch(() => "");
    if (rawText.trim()) {
      let json: unknown;
      try {
        json = JSON.parse(rawText);
      } catch {
        throw new ApiHttpError(400, ErrorCodes.VALIDATION_ERROR, "Invalid JSON request body");
      }
      const parsed = dismissBodySchema.safeParse(json);
      if (!parsed.success) {
        throw new ApiHttpError(
          400,
          ErrorCodes.VALIDATION_ERROR,
          parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
        );
      }
      rawReason = parsed.data.reason;
    }
  }

  const lookedUp = await lookupPendingQuestion(questionId);
  if (!lookedUp.record) {
    if (lookedUp.resolvedStatus) {
      throw new ApiHttpError(
        409,
        ErrorCodes.CONFLICT,
        `Question already ${lookedUp.resolvedStatus}`,
      );
    }
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pending question not found");
  }
  const { record, rawJson } = lookedUp;
  if (record.conversationId !== conversationId) {
    throw new ApiHttpError(404, ErrorCodes.NOT_FOUND, "Pending question not found");
  }
  if (record.userId !== user.id) {
    throw new ApiHttpError(
      403,
      ErrorCodes.FORBIDDEN,
      "Only the designated user may dismiss this question",
    );
  }

  const reason = rawReason?.trim() ? rawReason.trim() : null;
  const { claimed } = await claimAndResolvePendingQuestion(record, rawJson, {
    status: "dismissed",
    reason,
    resolvedByUserId: user.id,
  });
  if (!claimed) {
    throw new ApiHttpError(409, ErrorCodes.CONFLICT, "Question already resolved");
  }

  return c.json({
    ok: true,
    status: "dismissed" as const,
    questionId,
    reason,
  });
});
