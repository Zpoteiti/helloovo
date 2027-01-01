import { isComposing } from "../../lib/keyboard";
import { useId, useRef, useState } from "react";
import type { FormEvent, KeyboardEvent } from "react";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Clock,
  MessageCircleQuestion,
  X,
} from "lucide-react";
import { ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS } from "@helloovo/shared";
import { relativeTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type {
  AskQuestionAnswers,
  AskQuestionSummary,
  PendingQuestion,
} from "../../lib/types";
import { Badge, Button, InlineAlert, Spinner, cn } from "../ui";
import {
  createInitialQuestionDrafts,
  filterVisibleOptions,
  parseRecommendedLabel,
  selectOtherOption,
  toggleOptionSelection,
  updateOtherText,
  validateAskQuestionDrafts,
} from "./askQuestionHelpers";

export function AskQuestionCard({
  pending,
  onAnswer,
  onDismiss,
}: {
  pending: PendingQuestion;
  onAnswer: (questionId: string, answers: AskQuestionAnswers) => Promise<void>;
  onDismiss: (questionId: string, reason?: string) => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const [drafts, setDrafts] = useState(() =>
    createInitialQuestionDrafts(pending.questions),
  );
  const [otherActive, setOtherActive] = useState<boolean[]>(() =>
    pending.questions.map(() => false),
  );
  const [missingIndices, setMissingIndices] = useState<number[]>([]);
  const [formError, setFormError] = useState<string | null>(null);
  const [dismissReason, setDismissReason] = useState("");
  const [submitting, setSubmitting] = useState<"submit" | "dismiss" | null>(null);

  const fieldsetRefs = useRef<Array<HTMLFieldSetElement | null>>([]);
  const otherInputRefs = useRef<Array<HTMLInputElement | null>>([]);

  const clearQuestionError = (index: number) => {
    setMissingIndices((prev) =>
      prev.includes(index) ? prev.filter((item) => item !== index) : prev,
    );
    setFormError(null);
  };

  const handleToggleOption = (qIdx: number, label: string, multiple: boolean) => {
    setDrafts((prev) =>
      prev.map((draft, i) =>
        i === qIdx ? toggleOptionSelection(draft, label, multiple) : draft,
      ),
    );
    if (!multiple) {
      setOtherActive((prev) => prev.map((val, i) => (i === qIdx ? false : val)));
    }
    clearQuestionError(qIdx);
  };

  const handleSelectOther = (qIdx: number, multiple: boolean) => {
    if (!multiple) {
      setDrafts((prev) =>
        prev.map((draft, i) => (i === qIdx ? selectOtherOption(draft, false) : draft)),
      );
      setOtherActive((prev) => prev.map((val, i) => (i === qIdx ? true : val)));
      clearQuestionError(qIdx);
      requestAnimationFrame(() => otherInputRefs.current[qIdx]?.focus());
      return;
    }
    const currentlyActive =
      otherActive[qIdx] || Boolean(drafts[qIdx]?.otherText.trim());
    if (currentlyActive) {
      setOtherActive((prev) => prev.map((val, i) => (i === qIdx ? false : val)));
      setDrafts((prev) =>
        prev.map((draft, i) => (i === qIdx ? { ...draft, otherText: "" } : draft)),
      );
    } else {
      setOtherActive((prev) => prev.map((val, i) => (i === qIdx ? true : val)));
      requestAnimationFrame(() => otherInputRefs.current[qIdx]?.focus());
    }
  };

  const handleOtherChange = (qIdx: number, value: string, multiple: boolean) => {
    setDrafts((prev) =>
      prev.map((draft, i) =>
        i === qIdx ? updateOtherText(draft, value, multiple) : draft,
      ),
    );
    setOtherActive((prev) =>
      prev.map((val, i) =>
        i === qIdx ? (multiple ? value.length > 0 : value.trim().length > 0 || val) : val,
      ),
    );
    if (value.trim().length > 0) clearQuestionError(qIdx);
  };

  const handleOtherKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter" && isComposing(event)) {
      event.preventDefault();
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting !== null) return;
    const result = validateAskQuestionDrafts(pending.questions, drafts);
    if (!result.ok) {
      setMissingIndices(result.missingIndices);
      setFormError(result.error ?? null);
      const firstMissing = result.missingIndices[0];
      if (firstMissing !== undefined) {
        const fieldset = fieldsetRefs.current[firstMissing];
        const firstFocusable = fieldset?.querySelector<HTMLElement>(
          "input, button, textarea",
        );
        firstFocusable?.focus();
      }
      return;
    }
    setMissingIndices([]);
    setFormError(null);
    setSubmitting("submit");
    try {
      await onAnswer(pending.questionId, result.answers);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setSubmitting(null);
    }
  };

  const handleDismiss = async () => {
    if (submitting !== null) return;
    setFormError(null);
    setSubmitting("dismiss");
    try {
      const trimmed = dismissReason.trim();
      await onDismiss(pending.questionId, trimmed || undefined);
    } catch (err) {
      setFormError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setSubmitting(null);
    }
  };

  return (
    <form
      aria-labelledby={titleId}
      onSubmit={(event) => void handleSubmit(event)}
      noValidate
      className="animate-fade-up mb-4 overflow-hidden rounded-xl border border-accent/35 bg-accent/[0.04]"
    >
      <div className="flex items-start gap-3 px-4 pt-3.5 pb-4">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-accent/30 bg-accent/10 text-accent">
          <MessageCircleQuestion className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1 space-y-4">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id={titleId} className="text-sm font-semibold text-text">
              {t("chat.askQuestionTitle")}
            </h3>
            {pending.questions.length > 1 ? (
              <Badge tone="accent">
                {t("chat.askQuestionCount", { count: pending.questions.length })}
              </Badge>
            ) : null}
            {pending.expiresAt ? (
              <span className="text-[11px] text-faint">
                {relativeTime(pending.expiresAt, lang)}
              </span>
            ) : null}
          </div>

          <div className="space-y-4">
            {pending.questions.map((q, qIdx) => {
              const multiple = Boolean(q.multiple);
              const draft = drafts[qIdx] ?? { selected: [], otherText: "" };
              const visibleOptions = filterVisibleOptions(q.options);
              const hasError = missingIndices.includes(qIdx);
              const errorId = `${baseId}-q${qIdx}-err`;
              const otherSelectorId = `${baseId}-q${qIdx}-other-sel`;
              const otherInputId = `${baseId}-q${qIdx}-other-input`;
              const otherChecked = multiple
                ? Boolean(otherActive[qIdx] || draft.otherText.trim())
                : Boolean(
                    draft.selected.length === 0 &&
                      (otherActive[qIdx] || draft.otherText.trim()),
                  );

              return (
                <fieldset
                  key={`${q.header}-${qIdx}`}
                  ref={(el) => {
                    fieldsetRefs.current[qIdx] = el;
                  }}
                  aria-invalid={hasError ? true : undefined}
                  aria-describedby={hasError ? errorId : undefined}
                  className={cn(
                    "space-y-2.5 rounded-xl border bg-surface/80 p-3.5",
                    hasError ? "border-danger/50" : "border-border",
                  )}
                >
                  <legend className="flex flex-wrap items-center gap-2 px-1 text-xs font-semibold text-text">
                    {pending.questions.length > 1 ? (
                      <span className="rounded bg-surface2 px-1.5 py-0.5 font-mono text-[10px] text-muted">
                        {qIdx + 1}/{pending.questions.length}
                      </span>
                    ) : null}
                    <Badge tone="default">{q.header}</Badge>
                    {multiple ? (
                      <span className="text-[11px] font-normal text-faint">
                        {t("chat.askQuestionMultiHint")}
                      </span>
                    ) : null}
                  </legend>

                  <p className="text-sm leading-relaxed text-text">{q.question}</p>

                  <div className="space-y-1.5">
                    {visibleOptions.map((option, optIdx) => {
                      const inputId = `${baseId}-q${qIdx}-opt${optIdx}`;
                      const checked = draft.selected.includes(option.label);
                      const parsed = parseRecommendedLabel(option.label);
                      return (
                        <label
                          key={option.label}
                          htmlFor={inputId}
                          className={cn(
                            "flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 transition-colors focus-within:ring-2 focus-within:ring-accent/40",
                            checked
                              ? "border-accent/55 bg-accent/10"
                              : "border-border bg-surface2/45 hover:border-border-strong hover:bg-surface2/80",
                          )}
                        >
                          <input
                            id={inputId}
                            type={multiple ? "checkbox" : "radio"}
                            name={`${baseId}-q${qIdx}`}
                            value={option.label}
                            checked={checked}
                            disabled={submitting !== null}
                            onChange={() =>
                              handleToggleOption(qIdx, option.label, multiple)
                            }
                            className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-accent"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-medium text-text">
                                {parsed.text}
                              </span>
                              {parsed.recommended ? (
                                <Badge tone="accent">
                                  {t("chat.askQuestionRecommended")}
                                </Badge>
                              ) : null}
                            </span>
                            {option.description ? (
                              <span className="mt-0.5 block text-[11px] leading-snug text-muted">
                                {option.description}
                              </span>
                            ) : null}
                          </span>
                        </label>
                      );
                    })}

                    <div
                      className={cn(
                        "rounded-lg border px-3 py-2 transition-colors focus-within:ring-2 focus-within:ring-accent/40",
                        otherChecked
                          ? "border-accent/55 bg-accent/10"
                          : "border-border bg-surface2/45 hover:border-border-strong",
                      )}
                    >
                      <label
                        htmlFor={otherSelectorId}
                        className="flex min-h-7 cursor-pointer items-center gap-3"
                      >
                        <input
                          id={otherSelectorId}
                          type={multiple ? "checkbox" : "radio"}
                          name={multiple ? undefined : `${baseId}-q${qIdx}`}
                          checked={otherChecked}
                          disabled={submitting !== null}
                          onChange={() => handleSelectOther(qIdx, multiple)}
                          className="h-4 w-4 shrink-0 cursor-pointer accent-accent"
                        />
                        <span className="text-xs font-medium text-text">
                          {t("chat.askQuestionOther")}
                        </span>
                      </label>
                      <input
                        ref={(el) => {
                          otherInputRefs.current[qIdx] = el;
                        }}
                        id={otherInputId}
                        type="text"
                        value={draft.otherText}
                        maxLength={ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS}
                        disabled={submitting !== null}
                        placeholder={t("chat.askQuestionOtherPlaceholder")}
                        onFocus={() => {
                          if (!multiple && draft.selected.length > 0) {
                            handleSelectOther(qIdx, false);
                          }
                        }}
                        onChange={(event) =>
                          handleOtherChange(qIdx, event.target.value, multiple)
                        }
                        onKeyDown={handleOtherKeyDown}
                        aria-label={t("chat.askQuestionOther")}
                        className="mt-2 h-9 w-full rounded-lg border border-border bg-surface px-3 text-base text-text placeholder:text-faint focus:border-accent/60 focus:outline-none disabled:opacity-50 sm:text-xs"
                      />
                    </div>
                  </div>

                  {hasError ? (
                    <p
                      id={errorId}
                      role="alert"
                      className="flex items-center gap-1.5 text-xs text-danger"
                    >
                      <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                      {t("chat.askQuestionRequired")}
                    </p>
                  ) : null}
                </fieldset>
              );
            })}
          </div>

          {formError ? <InlineAlert tone="error">{formError}</InlineAlert> : null}

          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <Button type="submit" variant="primary" size="sm" disabled={submitting !== null}>
              {submitting === "submit" ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {submitting === "submit"
                ? t("chat.askQuestionSubmitting")
                : t("chat.askQuestionSubmit")}
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => void handleDismiss()}
              disabled={submitting !== null}
            >
              {submitting === "dismiss" ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
              {submitting === "dismiss"
                ? t("chat.askQuestionDismissing")
                : t("chat.askQuestionDismiss")}
            </Button>
            <input
              type="text"
              value={dismissReason}
              maxLength={ASK_QUESTION_MAX_CUSTOM_ANSWER_CHARS}
              disabled={submitting !== null}
              onChange={(event) => setDismissReason(event.target.value)}
              placeholder={t("chat.askQuestionDismissPlaceholder")}
              aria-label={t("chat.askQuestionDismissPlaceholder")}
              className="h-8 min-w-[160px] flex-1 rounded-lg border border-border bg-surface2 px-2.5 text-base text-text placeholder:text-faint focus:border-accent/60 focus:outline-none disabled:opacity-50 sm:text-xs"
            />
          </div>
        </div>
      </div>
    </form>
  );
}

export function AskQuestionSummaryCard({
  summary,
}: {
  summary: AskQuestionSummary;
}) {
  const { t } = useI18n();
  const statusMeta = (() => {
    switch (summary.status) {
      case "answered":
        return {
          label: t("chat.askQuestionAnswered"),
          tone: "success" as const,
          Icon: CheckCircle2,
          iconClass: "text-success",
        };
      case "dismissed":
        return {
          label: t("chat.askQuestionDismissed"),
          tone: "default" as const,
          Icon: X,
          iconClass: "text-muted",
        };
      case "expired":
        return {
          label: t("chat.askQuestionExpired"),
          tone: "warning" as const,
          Icon: Clock,
          iconClass: "text-warning",
        };
      case "cancelled":
        return {
          label: t("chat.askQuestionCancelled"),
          tone: "warning" as const,
          Icon: X,
          iconClass: "text-warning",
        };
      case "unavailable":
      default:
        return {
          label: t("chat.askQuestionUnavailable"),
          tone: "warning" as const,
          Icon: AlertCircle,
          iconClass: "text-warning",
        };
    }
  })();

  const { Icon } = statusMeta;
  const safeMessage =
    summary.message && !/^\s*[{[]/.test(summary.message) ? summary.message : null;

  return (
    <div className="mb-3 rounded-xl border border-border bg-surface/70 px-3.5 py-2.5 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Icon className={cn("h-3.5 w-3.5 shrink-0", statusMeta.iconClass)} />
        <span className="font-medium text-text">{t("chat.askQuestionTitle")}</span>
        <Badge tone={statusMeta.tone}>{statusMeta.label}</Badge>
      </div>

      {summary.status === "answered" && summary.questions.length > 0 ? (
        <dl className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
          {summary.questions.map((q, idx) => {
            const values = summary.answers?.[idx] ?? [];
            return (
              <div
                key={`${q.header}-${idx}`}
                className="flex flex-wrap items-baseline gap-x-2 gap-y-1"
              >
                <dt className="shrink-0 font-medium text-muted">{q.header}:</dt>
                <dd className="min-w-0 flex-1 text-text">
                  {values.length > 0 ? (
                    <span className="inline-flex flex-wrap gap-1">
                      {values.map((val, vIdx) => (
                        <span
                          key={`${val}-${vIdx}`}
                          className="rounded-md border border-border bg-surface2 px-2 py-0.5 text-[11px] text-text"
                        >
                          {parseRecommendedLabel(val).text}
                        </span>
                      ))}
                    </span>
                  ) : (
                    <span className="text-faint">—</span>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : null}

      {summary.status === "dismissed" && summary.reason ? (
        <p className="mt-1.5 text-[11px] text-muted">
          {t("chat.askQuestionReason", { reason: summary.reason })}
        </p>
      ) : null}

      {summary.status !== "answered" && summary.questions.length > 0 ? (
        <p className="mt-1.5 text-[11px] text-faint">
          {summary.questions.map((q) => q.header).join(" · ")}
        </p>
      ) : null}

      {summary.status !== "answered" && summary.status !== "dismissed" && safeMessage ? (
        <p className="mt-1 text-[11px] leading-relaxed text-muted">{safeMessage}</p>
      ) : null}
    </div>
  );
}
