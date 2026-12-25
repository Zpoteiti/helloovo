import { useState } from "react";
import { Check, KeyRound, ShieldAlert, X } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { relativeTime } from "../../lib/format";
import type { PendingApproval } from "../../lib/types";
import { Badge, Button, Field, Input, InlineAlert, Modal, Spinner } from "../ui";

function resolveSecretFields(approval: PendingApproval): string[] {
  const summary = approval.argsSummary ?? {};
  const raw =
    approval.secretFields ??
    approval.secretKeys ??
    (Array.isArray(summary.secretFields) ? (summary.secretFields as unknown[]) : []);
  const explicit = raw.map(String).filter(Boolean);
  if (explicit.length > 0) return explicit;
  if (approval.requiresSecret || summary.requiresSecret === true || summary.requiresApiKey === true) {
    return ["apiKey"];
  }
  const keys = Object.keys(summary).filter((key) => /secret|api_?key|token|password/i.test(key));
  const needsValue = keys.find((key) => {
    const value = summary[key];
    if (value == null || value === "") return true;
    return typeof value === "string" && /redact|\*{3}|<|placeholder|hidden/i.test(value);
  });
  return needsValue ? [needsValue] : [];
}

function summarizeArgs(args: Record<string, unknown> | undefined): string {
  if (!args || Object.keys(args).length === 0) return "";
  try {
    const text = JSON.stringify(args, null, 2);
    return text.length > 1200 ? `${text.slice(0, 1200)}\n…` : text;
  } catch {
    return "";
  }
}

export function ApprovalCard({
  approval,
  onDecision,
}: {
  approval: PendingApproval;
  onDecision: (
    approvalId: string,
    input: {
      decision: "approved" | "rejected";
      reason?: string;
      secretValues?: Record<string, string>;
      alwaysAllow?: boolean;
    },
  ) => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const [submitting, setSubmitting] = useState<"approved" | "always" | "rejected" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [secretOpen, setSecretOpen] = useState(false);
  const [secretValues, setSecretValues] = useState<Record<string, string>>({});
  const [reason, setReason] = useState("");
  const secretFields = resolveSecretFields(approval);
  const argsText = summarizeArgs(approval.argsSummary);

  const decide = async (
    decision: "approved" | "rejected",
    extra?: { secretValues?: Record<string, string>; alwaysAllow?: boolean },
  ) => {
    setSubmitting(extra?.alwaysAllow ? "always" : decision);
    setError(null);
    try {
      await onDecision(approval.id, {
        decision,
        reason: decision === "rejected" && reason.trim() ? reason.trim() : undefined,
        secretValues: extra?.secretValues,
        ...(extra?.alwaysAllow ? { alwaysAllow: true } : {}),
      });
      setSecretValues({});
      setSecretOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setSubmitting(null);
    }
  };

  const handleApproveClick = () => {
    if (secretFields.length > 0) {
      setSecretValues({});
      setError(null);
      setSecretOpen(true);
    } else {
      void decide("approved");
    }
  };

  const handleSecretSubmit = () => {
    const missing = secretFields.some((field) => !secretValues[field]?.trim());
    if (missing) {
      setError(t("auth.fillFields"));
      return;
    }
    const cleaned: Record<string, string> = {};
    for (const field of secretFields) cleaned[field] = secretValues[field] ?? "";
    void decide("approved", { secretValues: cleaned });
  };

  return (
    <div className="animate-fade-up mb-4 overflow-hidden rounded-xl border border-warning/30 bg-warning/[0.04]">
      <div className="flex items-start gap-3 px-4 py-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-warning/30 bg-warning/10 text-warning">
          <ShieldAlert className="h-4 w-4" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-text">{t("chat.approvalTitle")}</span>
            {approval.toolName ? (
              <Badge tone="warning">
                <span className="font-mono">{approval.toolName}</span>
              </Badge>
            ) : null}
            {approval.targetDevice ? (
              <Badge tone="default">{approval.targetDevice}</Badge>
            ) : null}
            {approval.expiresAt ? (
              <span className="text-[11px] text-faint">
                {relativeTime(approval.expiresAt, lang)}
              </span>
            ) : null}
          </div>
          {argsText ? (
            <pre className="mt-2 max-h-40 overflow-auto rounded-lg border border-border/70 bg-bg/50 p-2.5 font-mono text-[11px] leading-relaxed text-muted">
              {argsText}
            </pre>
          ) : null}
          {secretFields.length > 0 ? (
            <p className="mt-2 flex items-center gap-1.5 text-[11px] text-warning">
              <KeyRound className="h-3.5 w-3.5" />
              {t("chat.approvalSecretTitle")}
            </p>
          ) : null}
          {error && !secretOpen ? (
            <div className="mt-2">
              <InlineAlert tone="error">{error}</InlineAlert>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              onClick={handleApproveClick}
              disabled={submitting !== null}
            >
              {submitting === "approved" ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <Check className="h-3.5 w-3.5" />
              )}
              {submitting === "approved" ? t("chat.approving") : t("chat.approve")}
            </Button>
            {secretFields.length === 0 ? (
              <Button
                variant="secondary"
                size="sm"
                onClick={() => void decide("approved", { alwaysAllow: true })}
                disabled={submitting !== null}
              >
                {submitting === "always" ? <Spinner className="h-3.5 w-3.5" /> : null}
                {t("chat.alwaysAllow")}
              </Button>
            ) : null}
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void decide("rejected")}
              disabled={submitting !== null}
            >
              {submitting === "rejected" ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <X className="h-3.5 w-3.5" />
              )}
              {submitting === "rejected" ? t("chat.rejecting") : t("chat.reject")}
            </Button>
            <input
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              placeholder={t("common.optional")}
              className="h-8 min-w-[140px] flex-1 rounded-lg border border-border bg-surface2 px-2.5 text-xs text-text placeholder:text-faint focus:border-accent/60 focus:outline-none"
            />
          </div>
        </div>
      </div>

      <Modal
        open={secretOpen}
        onClose={() => !submitting && setSecretOpen(false)}
        title={t("chat.approvalSecretTitle")}
        description={t("chat.approvalSecretBody")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSecretOpen(false)} disabled={submitting !== null}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="primary"
              onClick={handleSecretSubmit}
              disabled={submitting !== null}
            >
              {submitting === "approved" ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("chat.approve")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {secretFields.map((field) => (
            <Field key={field} label={field}>
              <Input
                type="password"
                autoComplete="off"
                value={secretValues[field] ?? ""}
                onChange={(event) =>
                  setSecretValues((prev) => ({ ...prev, [field]: event.target.value }))
                }
                placeholder={t("chat.approvalSecretPlaceholder")}
                autoFocus={secretFields[0] === field}
              />
            </Field>
          ))}
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </div>
      </Modal>
    </div>
  );
}
