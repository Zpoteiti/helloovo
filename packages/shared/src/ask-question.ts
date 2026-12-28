import { z } from "zod";

/**
 * Pure JS/TS shared contract for the interactive `ask_question` tool.
 * Safe for browser, server, and desktop runtimes (zero Node APIs).
 */

export const ASK_QUESTION_TOOL_NAME = "ask_question" as const;

export const ASK_QUESTION_MIN_QUESTIONS = 1;
export const ASK_QUESTION_MAX_QUESTIONS = 4;
export const ASK_QUESTION_MIN_OPTIONS = 1;
export const ASK_QUESTION_MAX_OPTIONS = 6;
export const ASK_QUESTION_MAX_HEADER_CHARS = 30;
export const ASK_QUESTION_MAX_QUESTION_CHARS = 500;
export const ASK_QUESTION_MAX_OPTION_LABEL_CHARS = 80;
export const ASK_QUESTION_MAX_OPTION_DESC_CHARS = 240;
export const ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS = 500;

export const ASK_QUESTION_TOOL_DESCRIPTION = [
  "Ask the user 1–4 short structured questions when requirements are genuinely ambiguous or a decision requires user preference before proceeding.",
  "A custom free-text answer (\"Other\") is added automatically to every question — do NOT add an \"Other\" or \"Custom\" option yourself.",
  "When you have a preferred choice, place it first and append \"(Recommended)\" to its label.",
  "Unavailable in unattended runs (cron, heartbeat, dream, webhook) and group channel chats; do not call it there.",
].join(" ");

const RESERVED_OTHER_LABELS = new Set([
  "other",
  "other...",
  "other (specify)",
  "other (please specify)",
  "custom",
  "custom answer",
  "custom input",
  "specify",
  "none of the above",
  "其他",
  "其它",
  "自定义",
  "其他（请说明）",
  "其他(请说明)",
]);

export function isReservedOtherOptionLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase().replace(/\s+/g, " ");
  if (RESERVED_OTHER_LABELS.has(normalized)) return true;
  if (/^other\s*[:(—-]/.test(normalized)) return true;
  return false;
}

export const AskQuestionOptionSchema = z
  .object({
    label: z.string().trim().min(1).max(ASK_QUESTION_MAX_OPTION_LABEL_CHARS),
    description: z.string().trim().max(ASK_QUESTION_MAX_OPTION_DESC_CHARS).optional(),
  })
  .strict();
export type AskQuestionOption = z.infer<typeof AskQuestionOptionSchema>;

export const AskQuestionPromptSchema = z
  .object({
    header: z.string().trim().min(1).max(ASK_QUESTION_MAX_HEADER_CHARS),
    question: z.string().trim().min(1).max(ASK_QUESTION_MAX_QUESTION_CHARS),
    options: z
      .array(AskQuestionOptionSchema)
      .min(ASK_QUESTION_MIN_OPTIONS)
      .max(ASK_QUESTION_MAX_OPTIONS),
    multiple: z.boolean().optional(),
  })
  .strict();
export type AskQuestionPrompt = z.infer<typeof AskQuestionPromptSchema>;

export const AskQuestionInputSchema = z
  .object({
    questions: z
      .array(AskQuestionPromptSchema)
      .min(ASK_QUESTION_MIN_QUESTIONS)
      .max(ASK_QUESTION_MAX_QUESTIONS),
  })
  .strict();
export type AskQuestionInput = z.infer<typeof AskQuestionInputSchema>;

export const AskQuestionAnswersSchema = z.array(
  z.array(z.string().trim().min(1).max(ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS)).min(1),
);
export type AskQuestionAnswers = z.infer<typeof AskQuestionAnswersSchema>;

export type AskQuestionNormalizedResult =
  | { ok: true; questions: AskQuestionPrompt[] }
  | { ok: false; error: string };

export type AskQuestionAnswersValidationResult =
  | { ok: true; answers: AskQuestionAnswers }
  | { ok: false; error: string };

function normalizeSingleOption(
  raw: unknown,
  questionIndex: number,
  optionIndex: number,
): { ok: true; option: AskQuestionOption } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: `questions[${questionIndex}].options[${optionIndex}] must be an object with a non-empty label.`,
    };
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.label !== "string") {
    return {
      ok: false,
      error: `questions[${questionIndex}].options[${optionIndex}].label must be a string.`,
    };
  }
  const label = rec.label.trim();
  if (!label) {
    return {
      ok: false,
      error: `questions[${questionIndex}].options[${optionIndex}].label must be non-empty.`,
    };
  }
  if (label.length > ASK_QUESTION_MAX_OPTION_LABEL_CHARS) {
    return {
      ok: false,
      error: `questions[${questionIndex}].options[${optionIndex}].label exceeds ${ASK_QUESTION_MAX_OPTION_LABEL_CHARS} characters.`,
    };
  }
  if (isReservedOtherOptionLabel(label)) {
    return {
      ok: false,
      error: `questions[${questionIndex}].options[${optionIndex}].label ("${label}") duplicates the automatic custom "Other" answer. Remove it; users always receive a custom input automatically.`,
    };
  }

  let description: string | undefined;
  if (rec.description !== undefined) {
    if (typeof rec.description !== "string") {
      return {
        ok: false,
        error: `questions[${questionIndex}].options[${optionIndex}].description must be a string.`,
      };
    }
    const trimmed = rec.description.trim();
    if (trimmed.length > ASK_QUESTION_MAX_OPTION_DESC_CHARS) {
      return {
        ok: false,
        error: `questions[${questionIndex}].options[${optionIndex}].description exceeds ${ASK_QUESTION_MAX_OPTION_DESC_CHARS} characters.`,
      };
    }
    if (trimmed) description = trimmed;
  }

  return {
    ok: true,
    option: description !== undefined ? { label, description } : { label },
  };
}

/**
 * Validate and normalize incoming `ask_question` prompts:
 * - Enforces question/option count and character limits
 * - Trims strings and requires non-empty header, question, and option labels
 * - Rejects duplicate option labels (case-insensitive)
 * - Rejects redundant "Other" / "Custom" options since custom input is automatic
 */
export function normalizeAskQuestions(raw: unknown): AskQuestionNormalizedResult {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "questions must be an array." };
  }
  if (raw.length < ASK_QUESTION_MIN_QUESTIONS || raw.length > ASK_QUESTION_MAX_QUESTIONS) {
    return {
      ok: false,
      error: `questions must contain between ${ASK_QUESTION_MIN_QUESTIONS} and ${ASK_QUESTION_MAX_QUESTIONS} items (received ${raw.length}).`,
    };
  }

  const questions: AskQuestionPrompt[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: `questions[${i}] must be an object.` };
    }
    const rec = entry as Record<string, unknown>;

    if (typeof rec.header !== "string" || !rec.header.trim()) {
      return { ok: false, error: `questions[${i}].header must be a non-empty string.` };
    }
    const header = rec.header.trim();
    if (header.length > ASK_QUESTION_MAX_HEADER_CHARS) {
      return {
        ok: false,
        error: `questions[${i}].header exceeds ${ASK_QUESTION_MAX_HEADER_CHARS} characters.`,
      };
    }

    if (typeof rec.question !== "string" || !rec.question.trim()) {
      return { ok: false, error: `questions[${i}].question must be a non-empty string.` };
    }
    const question = rec.question.trim();
    if (question.length > ASK_QUESTION_MAX_QUESTION_CHARS) {
      return {
        ok: false,
        error: `questions[${i}].question exceeds ${ASK_QUESTION_MAX_QUESTION_CHARS} characters.`,
      };
    }

    if (!Array.isArray(rec.options)) {
      return { ok: false, error: `questions[${i}].options must be an array.` };
    }
    if (
      rec.options.length < ASK_QUESTION_MIN_OPTIONS ||
      rec.options.length > ASK_QUESTION_MAX_OPTIONS
    ) {
      return {
        ok: false,
        error: `questions[${i}].options must contain between ${ASK_QUESTION_MIN_OPTIONS} and ${ASK_QUESTION_MAX_OPTIONS} items (received ${rec.options.length}).`,
      };
    }

    if (rec.multiple !== undefined && typeof rec.multiple !== "boolean") {
      return { ok: false, error: `questions[${i}].multiple must be a boolean.` };
    }

    const seenLabels = new Set<string>();
    const options: AskQuestionOption[] = [];
    for (let j = 0; j < rec.options.length; j += 1) {
      const optionRes = normalizeSingleOption(rec.options[j], i, j);
      if (!optionRes.ok) return optionRes;
      const dedupeKey = optionRes.option.label.toLowerCase();
      if (seenLabels.has(dedupeKey)) {
        return {
          ok: false,
          error: `questions[${i}].options contains duplicate label "${optionRes.option.label}".`,
        };
      }
      seenLabels.add(dedupeKey);
      options.push(optionRes.option);
    }

    questions.push({
      header,
      question,
      options,
      ...(rec.multiple ? { multiple: true } : { multiple: false }),
    });
  }

  return { ok: true, questions };
}

/**
 * Validate user-supplied answers aligned 1:1 with normalized questions.
 * Accepts predefined option labels and/or custom free-text answers.
 */
export function validateAskQuestionAnswers(
  questions: readonly AskQuestionPrompt[],
  rawAnswers: unknown,
): AskQuestionAnswersValidationResult {
  if (!Array.isArray(rawAnswers)) {
    return { ok: false, error: "answers must be an array aligned with questions." };
  }
  if (rawAnswers.length !== questions.length) {
    return {
      ok: false,
      error: `Expected ${questions.length} answer group(s), received ${rawAnswers.length}.`,
    };
  }

  const normalized: AskQuestionAnswers = [];
  for (let i = 0; i < questions.length; i += 1) {
    const q = questions[i]!;
    const rawGroup = rawAnswers[i];
    if (!Array.isArray(rawGroup) || rawGroup.length === 0) {
      return {
        ok: false,
        error: `answers[${i}] ("${q.header}") must contain at least one non-empty answer.`,
      };
    }

    const seen = new Set<string>();
    const values: string[] = [];
    for (let j = 0; j < rawGroup.length; j += 1) {
      const rawValue = rawGroup[j];
      if (typeof rawValue !== "string") {
        return {
          ok: false,
          error: `answers[${i}][${j}] must be a string.`,
        };
      }
      const trimmed = rawValue.trim();
      if (!trimmed) {
        return {
          ok: false,
          error: `answers[${i}][${j}] must be non-empty.`,
        };
      }
      if (trimmed.length > ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS) {
        return {
          ok: false,
          error: `answers[${i}][${j}] exceeds ${ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS} characters.`,
        };
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        values.push(trimmed);
      }
    }

    const maxSelections = q.multiple ? q.options.length + 1 : 1;
    if (values.length > maxSelections) {
      return {
        ok: false,
        error: q.multiple
          ? `answers[${i}] ("${q.header}") allows at most ${maxSelections} selections.`
          : `answers[${i}] ("${q.header}") accepts only a single answer.`,
      };
    }

    normalized.push(values);
  }

  return { ok: true, answers: normalized };
}

function escapeQuotedSegment(text: string): string {
  return text.replace(/\r?\n/g, " ").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Render structured answers into a concise model-readable string:
 * `"Question 1"="Answer A", "Question 2"="Choice 1, Choice 2"`
 */
export function formatAskQuestionAnswers(
  questions: readonly AskQuestionPrompt[],
  answers: readonly (readonly string[])[],
): string {
  if (questions.length === 0) return "";
  return questions
    .map((q, index) => {
      const group = answers[index] ?? [];
      const cleaned = group.map((entry) => entry.trim()).filter(Boolean);
      const value = cleaned.length > 0 ? cleaned.join(", ") : "(no answer)";
      return `"${escapeQuotedSegment(q.question)}"="${escapeQuotedSegment(value)}"`;
    })
    .join(", ");
}
