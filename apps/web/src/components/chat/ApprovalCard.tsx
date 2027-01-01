import { useState } from "react";
import { INTERACTIVE_CHANGES, SETTINGS_FILE } from "@helloovo/shared";
import { Check, ExternalLink, Eye, EyeOff, KeyRound, Lock, ShieldAlert, X } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { relativeTime } from "../../lib/format";
import type { PendingApproval } from "../../lib/types";
import { Badge, Button, Field, Input, InlineAlert, Modal, Spinner } from "../ui";

export function approvalArgsOf(approval: PendingApproval): Record<string, unknown> {
  return approval.argsSummary ?? approval.argumentsJson ?? {};
}

function resolveSecretFields(approval: PendingApproval): string[] {
  const summary = approvalArgsOf(approval);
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

const INTERNAL_APPROVAL_META_KEYS = new Set([
  "requiresSecret",
  "secretFields",
  "requiresApiKey",
  "authUrl",
]);

function secretFieldLabel(field: string, lang: string): string {
  const isZh = lang === "zh";
  switch (field) {
    case "apiKey":
      return isZh ? "API Key" : "API Key";
    case "secret":
      return isZh ? "Bearer Token / 密钥" : "Bearer Token / Secret";
    case "token":
      return "Token";
    case "password":
      return isZh ? "密码" : "Password";
    default:
      return field;
  }
}

function safeAuthUrl(args: Record<string, unknown> | undefined): string | null {
  const raw = typeof args?.authUrl === "string" ? args.authUrl.trim() : "";
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "https:" ? parsed.toString() : null;
  } catch {
    return null;
  }
}

function summarizeArgs(args: Record<string, unknown> | undefined, toolName?: string): string {
  if (!args || Object.keys(args).length === 0) return "";
  if (args.settingsRevision && args.path === SETTINGS_FILE && (toolName === "write_file" || toolName === "edit_file")) {
    const { path, providerChanges, changedSettings } = args;
    return JSON.stringify({ path, providerChanges, changedSettings }, null, 2);
  }
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(args)) {
    if (INTERNAL_APPROVAL_META_KEYS.has(key)) continue;
    cleaned[key] = value;
  }
  if (Object.keys(cleaned).length === 0) return "";
  try {
    const text = JSON.stringify(cleaned, null, 2);
    return text.length > 1200 && !INTERACTIVE_CHANGES.has(toolName ?? "") ? `${text.slice(0, 1200)}\n…` : text;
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
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState("");
  const secretFields = resolveSecretFields(approval);
  const approvalArgs = approvalArgsOf(approval);
  const argsText = summarizeArgs(approvalArgs, approval.toolName);
  const authUrl = safeAuthUrl(approvalArgs);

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
      setRevealed({});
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
            <pre className="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-border/70 bg-bg/50 p-2.5 font-mono text-[11px] leading-relaxed text-muted">
              {argsText}
            </pre>
          ) : null}
          {secretFields.length > 0 ? (
            <p className="mt-2 flex items-center gap-1.5 text-[11px] text-warning">
              <KeyRound className="h-3.5 w-3.5" />
              {t("chat.approvalSecretTitle")}
            </p>
          ) : null}
          {authUrl ? (
            <a
              href={authUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="mt-2 inline-flex items-center gap-1.5 rounded-lg border border-accent/40 bg-accent/10 px-2.5 py-1 text-[11px] font-medium text-accent transition-colors hover:bg-accent/15"
            >
              <ExternalLink className="h-3.5 w-3.5" />
              {lang === "zh" ? "打开授权页面" : "Open authorization page"}
            </a>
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
            {secretFields.length === 0 && !approvalArgs.settingsRevision && !INTERACTIVE_CHANGES.has(approval.toolName ?? "") ? (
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
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            handleSecretSubmit();
          }}
        >
          {secretFields.map((field) => {
            const isShown = revealed[field] === true;
            const destinations = approvalArgs.settingsRevision && approvalArgs.providerChanges;
            const dest = Array.isArray(destinations) && destinations.find((d) => d?.keyInput === field);
            const label = dest ? ["API Key", dest.label, dest.orgName ?? t("workspace.personal"), dest.orgId,
              dest.endpoint ?? dest.provider].filter(Boolean).join(" · ") : secretFieldLabel(field, lang);
            return (
              <Field key={field} label={label}>
                <div className="relative">
                  <Input
                    type={isShown ? "text" : "password"}
                    autoComplete="off"
                    value={secretValues[field] ?? ""}
                    onChange={(event) =>
                      setSecretValues((prev) => ({ ...prev, [field]: event.target.value }))
                    }
                    placeholder={t("chat.approvalSecretPlaceholder")}
                    autoFocus={secretFields[0] === field}
                    className="pr-9 font-mono text-xs"
                  />
                  <button
                    type="button"
                    onClick={() =>
                      setRevealed((prev) => ({ ...prev, [field]: !prev[field] }))
                    }
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 cursor-pointer text-faint hover:text-text"
                    aria-label={isShown ? "Hide" : "Show"}
                  >
                    {isShown ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </Field>
            );
          })}
          <p className="flex items-start gap-1.5 rounded-lg border border-border/70 bg-surface2/50 px-2.5 py-2 text-[11px] leading-snug text-muted">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
            <span>
              {lang === "zh"
                ? "密钥仅通过加密通道提交，绝不写入聊天记录、SSE 或模型上下文；执行完毕后立即从审批记录清除。"
                : "Submitted encrypted and never exposed to chat history, SSE, or the model context; wiped immediately after execution."}
            </span>
          </p>
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </form>
      </Modal>
    </div>
  );
}
