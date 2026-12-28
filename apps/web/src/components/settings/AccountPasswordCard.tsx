import { useId, useState } from "react";
import type { FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Eye, EyeOff, KeyRound, RefreshCw } from "lucide-react";
import { ApiError, api, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { AccountPasswordStatus } from "../../lib/types";
import { Button, Card, InlineAlert, Input, Spinner } from "../ui";

export type PasswordFormField = "currentPassword" | "newPassword" | "confirmPassword";

export type PasswordValidationIssue =
  | { field: "currentPassword"; code: "required" }
  | { field: "newPassword"; code: "too_short" | "too_long" }
  | { field: "confirmPassword"; code: "mismatch" };

export function validatePasswordForm(input: {
  hasPassword: boolean;
  currentPassword: string;
  newPassword: string;
  confirmPassword: string;
  minLength: number;
  maxLength: number;
}): PasswordValidationIssue | null {
  if (input.hasPassword && !input.currentPassword) {
    return { field: "currentPassword", code: "required" };
  }
  if (input.newPassword.length < input.minLength) {
    return { field: "newPassword", code: "too_short" };
  }
  if (input.newPassword.length > input.maxLength) {
    return { field: "newPassword", code: "too_long" };
  }
  if (input.newPassword !== input.confirmPassword) {
    return { field: "confirmPassword", code: "mismatch" };
  }
  return null;
}

export function AccountPasswordCard() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const currentId = `${baseId}-current`;
  const newId = `${baseId}-new`;
  const confirmId = `${baseId}-confirm`;
  const hintId = `${baseId}-hint`;
  const errorId = `${baseId}-error`;
  const revokeId = `${baseId}-revoke`;

  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [revokeOtherSessions, setRevokeOtherSessions] = useState(false);
  const [showPasswords, setShowPasswords] = useState(false);
  const [saving, setSaving] = useState(false);
  const [invalidField, setInvalidField] = useState<PasswordFormField | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const statusQuery = useQuery({
    queryKey: ["account-password-status"],
    queryFn: api.getPasswordStatus,
    staleTime: 60_000,
    retry: false,
  });

  const status = statusQuery.data;
  const hasPassword = Boolean(status?.hasPassword);
  const minLength = status?.minPasswordLength ?? 8;
  const maxLength = status?.maxPasswordLength ?? 128;
  const hasGoogle = Boolean(status?.providers?.includes("google"));

  const clearFeedbackOnEdit = (field: PasswordFormField) => {
    if (invalidField === field) setInvalidField(null);
    if (error) setError(null);
    if (notice) setNotice(null);
  };

  const focusField = (field: PasswordFormField) => {
    const id =
      field === "currentPassword"
        ? currentId
        : field === "newPassword"
          ? newId
          : confirmId;
    document.getElementById(id)?.focus();
  };

  const formatIssue = (issue: PasswordValidationIssue): string => {
    switch (issue.code) {
      case "required":
        return t("settings.passwordCurrentRequired");
      case "too_short":
        return t("settings.passwordTooShort", { min: minLength });
      case "too_long":
        return t("settings.passwordTooLong", { max: maxLength });
      case "mismatch":
        return t("settings.passwordMismatch");
    }
  };

  const resetInputs = () => {
    setCurrentPassword("");
    setNewPassword("");
    setConfirmPassword("");
    setRevokeOtherSessions(false);
    setShowPasswords(false);
    setInvalidField(null);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (saving || !status) return;
    setNotice(null);

    const issue = validatePasswordForm({
      hasPassword,
      currentPassword,
      newPassword,
      confirmPassword,
      minLength,
      maxLength,
    });
    if (issue) {
      setInvalidField(issue.field);
      setError(formatIssue(issue));
      focusField(issue.field);
      return;
    }

    setInvalidField(null);
    setError(null);
    setSaving(true);
    try {
      const result = await api.updatePassword(
        hasPassword
          ? { currentPassword, newPassword, revokeOtherSessions }
          : { newPassword },
      );
      resetInputs();
      queryClient.setQueryData<AccountPasswordStatus>(
        ["account-password-status"],
        (prev) =>
          prev
            ? { ...prev, hasPassword: true }
            : {
                hasPassword: true,
                providers: ["credential"],
                minPasswordLength: minLength,
                maxPasswordLength: maxLength,
              },
      );
      void queryClient.invalidateQueries({ queryKey: ["account-password-status"] });
      setNotice(
        result.action === "set"
          ? t("settings.passwordSetSuccess")
          : t("settings.passwordChangedSuccess"),
      );
    } catch (err) {
      if (err instanceof ApiError && err.code === "invalid_password") {
        setInvalidField("currentPassword");
        setError(t("settings.passwordWrongCurrent"));
        focusField("currentPassword");
      } else if (
        err instanceof ApiError &&
        (err.status === 409 || err.code === "conflict")
      ) {
        setCurrentPassword("");
        setInvalidField("currentPassword");
        setError(t("settings.passwordAlreadySet"));
        await statusQuery.refetch();
      } else {
        setError(errorText(err, t("common.error")));
      }
    } finally {
      setSaving(false);
    }
  };

  const inputType = showPasswords ? "text" : "password";

  return (
    <Card className="p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2">
            <KeyRound className="h-4 w-4 shrink-0 text-accent" />
            <h3 id={titleId} className="text-sm font-semibold text-text">
              {t("settings.passwordTitle")}
            </h3>
          </div>
          {status ? (
            <p className="text-xs leading-relaxed text-muted">
              {hasPassword
                ? t("settings.passwordChangeDesc")
                : hasGoogle
                  ? t("settings.passwordGoogleNote")
                  : t("settings.passwordUnsetNote")}
            </p>
          ) : null}
        </div>
        {status ? (
          <button
            type="button"
            aria-pressed={showPasswords}
            aria-label={
              showPasswords ? t("settings.passwordHide") : t("settings.passwordShow")
            }
            onClick={() => setShowPasswords((prev) => !prev)}
            className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2.5 text-[11px] font-medium text-muted transition-colors hover:border-border-strong hover:text-text focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none"
          >
            {showPasswords ? (
              <EyeOff className="h-3.5 w-3.5" />
            ) : (
              <Eye className="h-3.5 w-3.5" />
            )}
            <span className="hidden sm:inline">
              {showPasswords ? t("settings.passwordHide") : t("settings.passwordShow")}
            </span>
          </button>
        ) : null}
      </div>

      {statusQuery.isLoading ? (
        <div className="mt-3 flex items-center gap-2 text-xs text-muted">
          <Spinner className="h-3.5 w-3.5" />
          {t("common.loading")}
        </div>
      ) : statusQuery.isError || !status ? (
        <div className="mt-3 space-y-2.5">
          <InlineAlert tone="error">{t("settings.passwordLoadError")}</InlineAlert>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => void statusQuery.refetch()}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t("common.retry")}
          </Button>
        </div>
      ) : (
        <form
          method="post"
          aria-labelledby={titleId}
          noValidate
          onSubmit={(event) => void handleSubmit(event)}
          className="mt-4 space-y-3"
        >
          {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}
          {error ? (
            <div id={errorId}>
              <InlineAlert tone="error">{error}</InlineAlert>
            </div>
          ) : null}

          {hasPassword ? (
            <div className="space-y-1.5">
              <label
                htmlFor={currentId}
                className="block text-xs font-medium tracking-wide text-muted"
              >
                {t("settings.passwordCurrentLabel")}
              </label>
              <Input
                id={currentId}
                name="currentPassword"
                type={inputType}
                autoComplete="current-password"
                required
                value={currentPassword}
                disabled={saving}
                aria-invalid={invalidField === "currentPassword" ? true : undefined}
                aria-describedby={invalidField === "currentPassword" && error ? errorId : undefined}
                placeholder={t("settings.passwordCurrentPlaceholder")}
                onChange={(event) => {
                  setCurrentPassword(event.target.value);
                  clearFeedbackOnEdit("currentPassword");
                }}
              />
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor={newId}
                className="block text-xs font-medium tracking-wide text-muted"
              >
                {t("settings.passwordNewLabel")}
              </label>
              <Input
                id={newId}
                name="newPassword"
                type={inputType}
                autoComplete="new-password"
                required
                minLength={minLength}
                maxLength={maxLength}
                value={newPassword}
                disabled={saving}
                aria-invalid={invalidField === "newPassword" ? true : undefined}
                aria-describedby={
                  invalidField === "newPassword" && error ? `${hintId} ${errorId}` : hintId
                }
                placeholder={t("settings.passwordNewPlaceholder", { min: minLength })}
                onChange={(event) => {
                  setNewPassword(event.target.value);
                  clearFeedbackOnEdit("newPassword");
                }}
              />
            </div>
            <div className="space-y-1.5">
              <label
                htmlFor={confirmId}
                className="block text-xs font-medium tracking-wide text-muted"
              >
                {t("settings.passwordConfirmLabel")}
              </label>
              <Input
                id={confirmId}
                name="confirmPassword"
                type={inputType}
                autoComplete="new-password"
                required
                minLength={minLength}
                maxLength={maxLength}
                value={confirmPassword}
                disabled={saving}
                aria-invalid={invalidField === "confirmPassword" ? true : undefined}
                aria-describedby={
                  invalidField === "confirmPassword" && error ? errorId : undefined
                }
                placeholder={t("settings.passwordConfirmPlaceholder")}
                onChange={(event) => {
                  setConfirmPassword(event.target.value);
                  clearFeedbackOnEdit("confirmPassword");
                }}
              />
            </div>
          </div>

          <p id={hintId} className="text-[11px] text-faint">
            {t("settings.passwordLengthHint", { min: minLength, max: maxLength })}
          </p>

          {hasPassword ? (
            <label
              htmlFor={revokeId}
              className="flex min-h-9 w-fit cursor-pointer items-center gap-2 text-xs text-muted select-none"
            >
              <input
                id={revokeId}
                type="checkbox"
                checked={revokeOtherSessions}
                disabled={saving}
                onChange={(event) => setRevokeOtherSessions(event.target.checked)}
                className="h-4 w-4 cursor-pointer accent-accent"
              />
              <span>{t("settings.passwordRevokeOthers")}</span>
            </label>
          ) : null}

          <div className="pt-1">
            <Button type="submit" variant="primary" size="sm" disabled={saving}>
              {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
              {saving
                ? hasPassword
                  ? t("settings.passwordChanging")
                  : t("settings.passwordSetting")
                : hasPassword
                  ? t("settings.passwordChangeAction")
                  : t("settings.passwordSetAction")}
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}
