import { generateText, Output } from "ai";
import type { LanguageModel } from "ai";
import { z } from "zod";

const RiskDecisionSchema = z.object({
  risky: z.boolean(),
  reason: z.string(),
});

const StepDoneSchema = z.object({
  done: z.boolean(),
  reason: z.string(),
});

const NeedsReplanSchema = z.object({
  needsReplan: z.boolean(),
  reason: z.string(),
});

const GroupEngagementSchema = z.object({
  reply: z.boolean(),
  reason: z.string(),
});

/**
 * Deterministic EN/ZH risky UI control hard floor (inherited from desktop guard).
 * Even if no fast_decision model is configured or the model returns safe,
 * mutating actions targeting these controls fail closed and require confirmation.
 */
const RISKY_CONTROL_PATTERNS: RegExp[] = [
  /\b(send|submit|delete|remove|drop|pay|purchase|checkout|transfer|wire|confirm|revoke|uninstall|format|destroy)\b/i,
  /(发送|提交|删除|移除|支付|付款|购买|结算|转账|汇款|确认|吊销|卸载|格式化|销毁)/,
];

export function matchesRiskyControlFloor(label: string | null | undefined): string | null {
  if (!label) return null;
  for (const re of RISKY_CONTROL_PATTERNS) {
    const match = label.match(re);
    if (match) return `Matched risky control keyword "${match[0]}"`;
  }
  return null;
}

export interface RiskInput {
  action: string;
  controlLabel?: string;
  context?: string;
  model?: LanguageModel | null;
}

export interface FastDecisionResult {
  verdict: boolean;
  reason: string;
  source: "hard_floor" | "model" | "fail_closed";
}

export async function decideRisk(input: RiskInput): Promise<FastDecisionResult> {
  const floorReason =
    matchesRiskyControlFloor(input.controlLabel) ??
    matchesRiskyControlFloor(input.action);
  if (floorReason) {
    return { verdict: true, reason: floorReason, source: "hard_floor" };
  }
  if (!input.model) {
    return {
      verdict: true,
      reason: "No fast_decision model configured (fail-closed)",
      source: "fail_closed",
    };
  }
  try {
    const { output } = await generateText({
      model: input.model,
      reasoning: "none",
      output: Output.object({ schema: RiskDecisionSchema }),
      prompt: [
        "Classify whether this UI/desktop action is irreversible, financial, destructive, sends external messages, or changes security settings.",
        `Action: ${input.action}`,
        input.controlLabel ? `Control label: ${input.controlLabel}` : "",
        input.context ? `Context: ${input.context.slice(0, 1000)}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    return { verdict: output.risky, reason: output.reason, source: "model" };
  } catch (error) {
    return {
      verdict: true,
      reason: `fast_decision failed (fail-closed): ${error instanceof Error ? error.message : String(error)}`,
      source: "fail_closed",
    };
  }
}

export async function decideStepDone(input: {
  goal: string;
  observation: string;
  model: LanguageModel;
}): Promise<FastDecisionResult> {
  try {
    const { output } = await generateText({
      model: input.model,
      reasoning: "none",
      output: Output.object({ schema: StepDoneSchema }),
      prompt: `Goal: ${input.goal}\nObservation: ${input.observation.slice(0, 2000)}\nIs this single step complete?`,
    });
    return { verdict: output.done, reason: output.reason, source: "model" };
  } catch (error) {
    return {
      verdict: false,
      reason: `decideStepDone failed: ${error instanceof Error ? error.message : String(error)}`,
      source: "fail_closed",
    };
  }
}

export async function decideNeedsReplan(input: {
  goal: string;
  error: string;
  model: LanguageModel;
}): Promise<FastDecisionResult> {
  try {
    const { output } = await generateText({
      model: input.model,
      reasoning: "none",
      output: Output.object({ schema: NeedsReplanSchema }),
      prompt: `Goal: ${input.goal}\nError: ${input.error.slice(0, 2000)}\nDoes the agent need to replan?`,
    });
    return { verdict: output.needsReplan, reason: output.reason, source: "model" };
  } catch (error) {
    return {
      verdict: true,
      reason: `decideNeedsReplan failed (fail-closed): ${error instanceof Error ? error.message : String(error)}`,
      source: "fail_closed",
    };
  }
}

/**
 * Smart-auto group gating: decide whether OvO should chime in on an unmentioned
 * group message. Fail-closed (verdict=false) so a missing/broken fast model
 * stays quiet instead of spamming the group.
 */
export async function decideGroupEngagement(input: {
  text: string;
  displayName?: string | null;
  recentContext?: string | null;
  model: LanguageModel | null;
}): Promise<FastDecisionResult> {
  if (!input.model) {
    return {
      verdict: false,
      reason: "No fast_decision model configured (stay silent)",
      source: "fail_closed",
    };
  }
  try {
    const { output } = await generateText({
      model: input.model,
      reasoning: "none",
      output: Output.object({ schema: GroupEngagementSchema }),
      prompt: [
        "You are the group-chat engagement gate for OvO, a helpful assistant.",
        "Decide whether OvO should reply to this unmentioned group message.",
        "Reply true only when the message is clearly addressed to OvO, asks a question OvO can help with, or needs a concise clarification.",
        "Never reply to idle chatter, bot-to-bot messages, or messages between other people.",
        `Speaker: ${input.displayName ?? "unknown"}`,
        input.recentContext ? `Recent context: ${input.recentContext.slice(0, 1500)}` : "",
        `Message: ${input.text.slice(0, 2000)}`,
      ]
        .filter(Boolean)
        .join("\n"),
    });
    return { verdict: output.reply, reason: output.reason, source: "model" };
  } catch (error) {
    return {
      verdict: false,
      reason: `decideGroupEngagement failed (stay silent): ${error instanceof Error ? error.message : String(error)}`,
      source: "fail_closed",
    };
  }
}
