import {
  isReservedOtherOptionLabel,
  validateAskQuestionAnswers,
  type AskQuestionAnswers,
  type AskQuestionOption,
  type AskQuestionPrompt,
} from "@helloovo/shared";

export interface QuestionDraft {
  selected: string[];
  otherText: string;
}

const RECOMMENDED_SUFFIX_RE = /\s*(?:\(recommended\)|（recommended）|（推荐）|\(推荐\))\s*$/i;

export function parseRecommendedLabel(label: string): {
  text: string;
  recommended: boolean;
} {
  if (!RECOMMENDED_SUFFIX_RE.test(label)) {
    return { text: label, recommended: false };
  }
  const stripped = label.replace(RECOMMENDED_SUFFIX_RE, "").trim();
  return {
    text: stripped || label,
    recommended: true,
  };
}

export function filterVisibleOptions(
  options: readonly AskQuestionOption[],
): AskQuestionOption[] {
  return options.filter((opt) => !isReservedOtherOptionLabel(opt.label));
}

export function createInitialQuestionDrafts(
  questions: readonly AskQuestionPrompt[],
): QuestionDraft[] {
  return questions.map(() => ({ selected: [], otherText: "" }));
}

export function toggleOptionSelection(
  draft: QuestionDraft,
  label: string,
  multiple: boolean,
): QuestionDraft {
  if (!multiple) {
    return { selected: [label], otherText: "" };
  }
  const exists = draft.selected.includes(label);
  return {
    ...draft,
    selected: exists
      ? draft.selected.filter((item) => item !== label)
      : [...draft.selected, label],
  };
}

export function updateOtherText(
  draft: QuestionDraft,
  value: string,
  multiple: boolean,
): QuestionDraft {
  if (!multiple) {
    return {
      selected: value.trim().length > 0 ? [] : draft.selected,
      otherText: value,
    };
  }
  return { ...draft, otherText: value };
}

export function selectOtherOption(draft: QuestionDraft, multiple: boolean): QuestionDraft {
  if (!multiple) {
    return { selected: [], otherText: draft.otherText };
  }
  return draft;
}

export function buildAskQuestionAnswers(
  drafts: readonly QuestionDraft[],
): string[][] {
  return drafts.map((draft) => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of draft.selected) {
      const trimmed = item.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    const other = draft.otherText.trim();
    if (other && !seen.has(other)) {
      seen.add(other);
      out.push(other);
    }
    return out;
  });
}

export type DraftValidationResult =
  | { ok: true; answers: AskQuestionAnswers }
  | { ok: false; missingIndices: number[]; error?: string };

export function validateAskQuestionDrafts(
  questions: readonly AskQuestionPrompt[],
  drafts: readonly QuestionDraft[],
): DraftValidationResult {
  const answers = buildAskQuestionAnswers(drafts);
  const missingIndices: number[] = [];
  for (let i = 0; i < questions.length; i += 1) {
    if (!answers[i] || answers[i]!.length === 0) {
      missingIndices.push(i);
    }
  }
  if (missingIndices.length > 0) {
    return { ok: false, missingIndices };
  }
  const shared = validateAskQuestionAnswers(questions, answers);
  if (!shared.ok) {
    return { ok: false, missingIndices: [], error: shared.error };
  }
  return { ok: true, answers: shared.answers };
}
