import { z } from "zod";
import { ApprovalStatusSchema, RunStatusSchema } from "./enums.js";
import {
  AskQuestionAnswersSchema,
  AskQuestionPromptSchema,
} from "./ask-question.js";

export const AskQuestionStatusSchema = z.enum([
  "answered",
  "dismissed",
  "expired",
  "cancelled",
]);
export type AskQuestionStatus = z.infer<typeof AskQuestionStatusSchema>;

export const ToolResultImageSchema = z.object({
  url: z.string(),
  mime: z.string(),
  name: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
});

export type ToolResultImage = z.infer<typeof ToolResultImageSchema>;

export const RunStreamEventSchema = z.discriminatedUnion("type", [
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("step_start"),
    stepIndex: z.number().int().nonnegative(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("text_delta"),
    text: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("reasoning_delta"),
    text: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("tool_call"),
    toolCallId: z.string(),
    toolName: z.string(),
    targetDevice: z.string().nullable(),
    args: z.unknown(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("tool_result"),
    toolCallId: z.string(),
    toolName: z.string(),
    ok: z.boolean(),
    durationMs: z.number().nonnegative().optional(),
    summary: z.string(),
    images: z.array(ToolResultImageSchema).optional(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("approval_required"),
    approvalId: z.string(),
    toolCallId: z.string(),
    toolName: z.string(),
    targetDevice: z.string().nullable(),
    argsSummary: z.record(z.string(), z.unknown()),
    requiredApproverUserId: z.string(),
    expiresAt: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("approval_resolved"),
    approvalId: z.string(),
    status: ApprovalStatusSchema,
    decidedByUserId: z.string().nullable(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("ask_question_requested"),
    questionId: z.string(),
    conversationId: z.string(),
    toolCallId: z.string(),
    questions: z.array(AskQuestionPromptSchema),
    requiredUserId: z.string(),
    expiresAt: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("ask_question_resolved"),
    questionId: z.string(),
    conversationId: z.string(),
    status: AskQuestionStatusSchema,
    answers: AskQuestionAnswersSchema.optional(),
    reason: z.string().nullable().optional(),
    resolvedByUserId: z.string().nullable(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("usage"),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    cacheReadTokens: z.number().int().nonnegative(),
    cacheWriteTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
    contextLimit: z.number().int().positive().nullable().optional(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("error"),
    code: z.string(),
    message: z.string(),
  }),
  z.object({
    seq: z.number().int().nonnegative(),
    runId: z.string(),
    type: z.literal("done"),
    status: RunStatusSchema,
  }),
]);

export type RunStreamEvent = z.infer<typeof RunStreamEventSchema>;
