import { z } from "zod";

const controller = z.enum(["user", "agent"]);
export const TerminalQuerySchema = z.object({
  session: z.union([z.literal("new"), z.uuid()]),
  since: z.coerce.number().int().nonnegative().default(0),
}).strict();
export const TerminalInputSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("input"), data: z.string().min(1).max(16384) }),
  z.strictObject({ type: z.literal("resize"), cols: z.number().int().min(2).max(512), rows: z.number().int().min(2).max(256) }),
  z.strictObject({ type: z.literal("control"), controller }),
  z.strictObject({ type: z.literal("interrupt") }),
  z.strictObject({ type: z.literal("save") }),
  z.strictObject({ type: z.literal("close") }),
]);
export type TerminalInput = z.infer<typeof TerminalInputSchema>;
export const TerminalEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("ready"), id: z.uuid(), controller }),
  z.object({ type: z.literal("control"), controller }),
  z.object({ type: z.literal("error"), code: z.string() }),
  z.object({ type: z.literal("saved") }),
  z.object({ type: z.literal("exit") }),
]);
export type TerminalEvent = z.infer<typeof TerminalEventSchema>;
export const TerminalSummarySchema = z.strictObject({
  id: z.uuid(), controller, createdAt: z.number(), expiresAt: z.number(),
});
export type TerminalSummary = z.infer<typeof TerminalSummarySchema>;

export const ComputerCommandSchema = z.object({
  id: z.string(), label: z.string(), kind: z.literal("exec"), status: z.string(),
  conversationId: z.string(), targetDevice: z.string().nullable(),
  startedAt: z.string(), finishedAt: z.string().nullable(),
});
export type ComputerCommand = z.infer<typeof ComputerCommandSchema>;

export const CommandOutputSchema = z.object({
  status: z.string(), output: z.string(), error: z.string().nullable(),
});
export type CommandOutput = z.infer<typeof CommandOutputSchema>;

export interface SubagentThread {
  id: string;
  kind: "subagent";
  title: string | null;
  parentConversationId: string | null;
  taskId: string | null;
  status: string | null;
  updatedAt: string;
}

export interface AutomationRunSummary {
  id: string;
  conversationId: string;
  title: string | null;
  triggerSource: string;
  status: string;
  createdAt: string;
  updatedAt: string;
}

export const ComputerStatusSchema = z.strictObject({
  state: z.enum(["disabled", "sleeping", "warm", "running"]),
  idleSeconds: z.number().int().nonnegative(),
  terminals: z.array(TerminalSummarySchema),
  tasks: z.array(ComputerCommandSchema),
  compute: z.strictObject({
    usedSeconds: z.number().nonnegative(), limitSeconds: z.number().positive(), resetAt: z.string(),
  }).optional(),
  storage: z.strictObject({
    usedBytes: z.number().int().nonnegative(), limitBytes: z.number().int().positive(),
    environmentPersistent: z.boolean(),
    savedAt: z.string().nullable(),
  }).optional(),
});
export type ComputerStatus = z.infer<typeof ComputerStatusSchema>;
