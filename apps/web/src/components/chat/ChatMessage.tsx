import { memo } from "react";
import { AlertCircle, CreditCard, ExternalLink, FileText, Phone } from "lucide-react";
import { formatBytes, formatTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { ChatAttachment, MessageError } from "../../lib/types";
import { Markdown } from "../Markdown";
import { OvOLogo } from "../Logo";
import { AskQuestionSummaryCard } from "./AskQuestionCard";
import { WorkSegmentGroup, type MessageSegment } from "./WorkSegmentGroup";
import { cn } from "../ui";

function isPdfAttachment(att: ChatAttachment): boolean {
  return (
    att.mimeType.toLowerCase() === "application/pdf" ||
    att.filename.toLowerCase().endsWith(".pdf")
  );
}

function errorInfo(error: MessageError | string | null | undefined): MessageError {
  if (!error) return {};
  if (typeof error === "string") {
    const parsed = /^(\d{3})\s*[:\-]?\s*(.*)$/.exec(error.trim());
    if (parsed) return { code: parsed[1], message: parsed[2] || error };
    return { message: error };
  }
  return error;
}

function isPaymentError(error: MessageError): boolean {
  const code = (error.code || "").toLowerCase();
  const message = (error.message || "").toLowerCase();
  return (
    code === "402" ||
    code.includes("payment") ||
    code.includes("insufficient") ||
    message.includes("402") ||
    message.includes("insufficient") ||
    message.includes("payment required")
  );
}

function ErrorBanner({ error }: { error: MessageError }) {
  const { t } = useI18n();
  const payment = isPaymentError(error);
  return (
    <div
      className={cn(
        "mt-2 flex items-start gap-3 rounded-xl border px-3.5 py-3",
        payment
          ? "border-warning/30 bg-warning/[0.06]"
          : "border-danger/30 bg-danger/[0.06]",
      )}
      role="alert"
    >
      <span
        className={cn(
          "mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
          payment
            ? "border-warning/30 bg-warning/10 text-warning"
            : "border-danger/30 bg-danger/10 text-danger",
        )}
      >
        {payment ? <CreditCard className="h-3.5 w-3.5" /> : <AlertCircle className="h-3.5 w-3.5" />}
      </span>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold text-text">
            {payment ? t("chat.error402Title") : t("chat.errorGenericTitle")}
          </span>
          {error.code ? (
            <span className="rounded-md border border-border bg-surface2 px-1.5 py-0.5 font-mono text-[10px] text-muted">
              {error.code}
            </span>
          ) : null}
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {payment ? t("chat.error402Body") : error.message || t("chat.errorTitle")}
        </p>
        <p className="mt-1 text-[11px] text-faint">{t("chat.retryHint")}</p>
      </div>
    </div>
  );
}

export interface ChatMessageViewProps {
  role: string;
  userName: string;
  content: string;
  segments?: MessageSegment[];
  attachments?: ChatAttachment[];
  error?: MessageError | string | null;
  failed?: boolean;
  streaming?: boolean;
  thinkingActive?: boolean;
  timestamp?: string | null;
  timezone?: string | null;
  source?: "voice";
}

export const ChatMessageView = memo(function ChatMessageView({
  role,
  userName,
  content,
  segments,
  attachments,
  error,
  failed,
  streaming,
  thinkingActive,
  timestamp,
  timezone,
  source,
}: ChatMessageViewProps) {
  const { t, lang } = useI18n();

  if (role === "system_divider" || role === "tool") {
    if (!content) return null;
    const trimmed = content.trim();
    const isMultiline = content.includes("\n");
    const isNewTopic = trimmed === "New topic";
    const compactMatch = /^Compacted(?: · (\d+) messages)?$/i.exec(trimmed);
    const isSessionBoundary = isNewTopic || Boolean(compactMatch);
    const displayLabel =
      lang === "zh"
        ? isNewTopic
          ? "新话题"
          : compactMatch
            ? compactMatch[1]
              ? `已压缩上下文 · ${compactMatch[1]} 条消息`
              : "已压缩上下文"
            : content
        : content;
    if (isSessionBoundary) {
      return (
        <div
          data-ovo-divider="1"
          className="flex items-center gap-3 py-1 text-[11px] font-medium tracking-wide text-muted"
        >
          <span className="h-px flex-1 bg-border-strong" />
          <span className="max-w-[75%] truncate rounded-full border border-border-strong/70 bg-surface2/80 px-3 py-0.5 text-muted">
            {displayLabel}
          </span>
          <span className="h-px flex-1 bg-border-strong" />
        </div>
      );
    }
    if (isMultiline) {
      return (
        <div data-ovo-notice="1" className="flex justify-center text-[11px] text-muted">
          <span className="max-w-[85%] rounded-xl border border-border bg-surface2/60 px-3.5 py-2 text-center leading-relaxed whitespace-pre-line">
            {displayLabel}
          </span>
        </div>
      );
    }
    return (
      <div
        data-ovo-notice="1"
        className="flex justify-center text-[11px] text-faint/80"
      >
        <span className="max-w-[85%] truncate">{displayLabel}</span>
      </div>
    );
  }

  if (role === "user") {
    const images = (attachments ?? []).filter((att) => att.kind === "image" && att.url);
    const files = (attachments ?? []).filter((att) => att.kind === "file" || !att.url);
    const hasText = content.trim().length > 0;
    return (
      <div className="flex flex-col items-end gap-1.5">
        <div className="flex items-center gap-2 pr-1 text-[11px] text-faint">
          <span className="font-medium text-muted">{userName}</span>
          {timestamp ? <span>{formatTime(timestamp, timezone, lang)}</span> : null}
          {source === "voice" ? (
            <span
              className="inline-flex items-center text-accent/80"
              title={t("chat.voiceSourceBadge")}
              aria-label={t("chat.voiceSourceBadge")}
            >
              <Phone className="h-3 w-3" />
            </span>
          ) : null}
        </div>
        {images.length > 0 ? (
          <div className="flex max-w-[88%] flex-wrap justify-end gap-2">
            {images.map((img, idx) => (
              <a
                key={`${img.storageKey ?? img.url}-${idx}`}
                href={img.url}
                target="_blank"
                rel="noopener noreferrer"
                title={img.filename}
                aria-label={`${t("chat.openAttachment")}: ${img.filename}`}
                className="group block overflow-hidden rounded-xl border border-border bg-surface transition-colors hover:border-accent/60"
              >
                <img
                  src={img.url}
                  alt={img.filename}
                  loading="lazy"
                  className="max-h-60 max-w-[260px] object-cover"
                />
              </a>
            ))}
          </div>
        ) : null}
        {files.length > 0 ? (
          <div className="flex max-w-[88%] flex-wrap justify-end gap-2">
            {files.map((file, idx) => {
              const pdf = isPdfAttachment(file);
              const cardClass = cn(
                "flex max-w-full items-center gap-2.5 rounded-xl border border-border bg-surface2 px-3 py-2 text-left text-xs text-text",
                file.url && "transition-colors hover:border-accent/60 hover:bg-surface3",
              );
              const inner = (
                <>
                  <span
                    className={cn(
                      "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border text-[10px] font-bold",
                      pdf
                        ? "border-danger/30 bg-danger/10 text-danger"
                        : "border-border bg-surface text-accent",
                    )}
                  >
                    {pdf ? "PDF" : <FileText className="h-4 w-4" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block max-w-[200px] truncate font-medium text-text">
                      {file.filename}
                    </span>
                    {file.sizeBytes !== undefined ? (
                      <span className="block text-[11px] text-faint">
                        {formatBytes(file.sizeBytes)}
                      </span>
                    ) : null}
                  </span>
                  {file.url ? <ExternalLink className="h-3.5 w-3.5 shrink-0 text-faint" /> : null}
                </>
              );
              if (file.url) {
                return (
                  <a
                    key={`${file.storageKey ?? file.filename}-${idx}`}
                    href={file.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={`${t("chat.openAttachment")}: ${file.filename}`}
                    className={cardClass}
                  >
                    {inner}
                  </a>
                );
              }
              return (
                <div key={`${file.filename}-${idx}`} className={cardClass}>
                  {inner}
                </div>
              );
            })}
          </div>
        ) : null}
        {hasText ? (
          <div className="max-w-[88%] rounded-2xl rounded-br-md border border-border bg-surface2 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-text">
            {content}
          </div>
        ) : null}
      </div>
    );
  }

  const errorObj = errorInfo(error);
  const hasError = Boolean(errorObj.code || errorObj.message) || Boolean(failed);
  const renderedSegments: MessageSegment[] =
    segments && segments.length > 0
      ? segments
      : content
        ? [{ kind: "text", key: "text-fallback", content }]
        : [];
  const lastTextIdx = renderedSegments.reduce(
    (acc, seg, idx) => (seg.kind === "text" ? idx : acc),
    -1,
  );
  const lastWorkIdx = renderedSegments.reduce(
    (acc, seg, idx) => (seg.kind === "work" ? idx : acc),
    -1,
  );
  const trailingWorkIsActive = Boolean(streaming && lastWorkIdx > lastTextIdx);
  const showEmptyStreaming = streaming && renderedSegments.length === 0;

  return (
    <div className="flex gap-2 sm:gap-3">
      <div className="mt-0.5 hidden shrink-0 sm:block">
        <OvOLogo size={24} />
      </div>
      <div className="min-w-0 flex-1">
        <div className="mb-1 flex items-center gap-1.5 text-[11px] text-faint sm:mb-1.5 sm:gap-2">
          <span className="shrink-0 sm:hidden">
            <OvOLogo size={18} />
          </span>
          <span className="font-medium text-muted">{t("chat.assistantName")}</span>
          {timestamp ? <span>{formatTime(timestamp, timezone, lang)}</span> : null}
          {source === "voice" ? (
            <span
              className="inline-flex items-center text-accent/80"
              title={t("chat.voiceSourceBadge")}
              aria-label={t("chat.voiceSourceBadge")}
            >
              <Phone className="h-3 w-3" />
            </span>
          ) : null}
          {streaming ? (
            <span className="inline-flex items-center gap-1 text-accent">
              <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent" />
              {t("chat.activeRun")}
            </span>
          ) : null}
        </div>

        {renderedSegments.length > 0 ? (
          <div className="space-y-3">
            {renderedSegments.map((seg, idx) => {
              if (seg.kind === "work") {
                const isActiveWork = trailingWorkIsActive && idx === lastWorkIdx;
                return (
                  <WorkSegmentGroup
                    key={seg.key}
                    steps={seg.steps}
                    running={isActiveWork}
                    thinkingActive={isActiveWork && Boolean(thinkingActive)}
                  />
                );
              }
              if (seg.kind === "ask_question") {
                return (
                  <AskQuestionSummaryCard
                    key={seg.key}
                    summary={seg.call.askQuestion!}
                  />
                );
              }
              if (seg.kind === "images") {
                return (
                  <div key={seg.key} className="flex flex-wrap gap-2.5">
                    {seg.images.map((img, imgIdx) => (
                      <a
                        key={`${img.url}-${imgIdx}`}
                        href={img.url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="group block max-w-full overflow-hidden rounded-xl border border-border bg-surface transition-colors hover:border-accent/60"
                      >
                        <img
                          src={img.url}
                          alt={img.name || "Screenshot"}
                          loading="lazy"
                          className="max-h-96 w-auto max-w-full object-contain"
                        />
                      </a>
                    ))}
                  </div>
                );
              }
              const isStreamingText = Boolean(
                streaming && !trailingWorkIsActive && idx === lastTextIdx,
              );
              return (
                <Markdown
                  key={seg.key}
                  content={seg.content}
                  streaming={isStreamingText}
                />
              );
            })}
          </div>
        ) : null}

        {showEmptyStreaming ? (
          <div className="flex items-center gap-2 py-1 text-sm text-muted">
            <span className="flex gap-1">
              <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent" />
              <span
                className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent"
                style={{ animationDelay: "0.15s" }}
              />
              <span
                className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent"
                style={{ animationDelay: "0.3s" }}
              />
            </span>
            <span className="text-xs text-muted">{t("chat.thinking")}</span>
          </div>
        ) : null}

        {hasError ? (
          <ErrorBanner
            error={{
              code: errorObj.code,
              message: errorObj.message || (failed ? t("chat.failedRun") : undefined),
            }}
          />
        ) : null}
      </div>
    </div>
  );
});
