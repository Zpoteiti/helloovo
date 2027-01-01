import { useEffect, useMemo, useRef } from "react";
import { ArrowDown, RefreshCw } from "lucide-react";
import { useStickToBottom } from "use-stick-to-bottom";
import { useI18n } from "../../lib/i18n";
import type {
  AskQuestionAnswers,
  ChatAttachment,
  ChatMessage,
  MessageError,
  PendingApproval,
  PendingQuestion,
  ToolCallRecord,
} from "../../lib/types";
import { Button, InlineAlert, Spinner } from "../ui";
import { ChatMessageView } from "./ChatMessage";
import { OnboardingStarterChips, SoulOnboardingCard } from "./Onboarding";
import { ApprovalCard } from "./ApprovalCard";
import { AskQuestionCard } from "./AskQuestionCard";
import { OvOLogo } from "../Logo";
import {
  appendPersistedStepToSegments,
  assistantSegmentsOverlapLive,
  collectSeenSegmentState,
  mergeLiveSegmentsOntoPersisted,
  mergeToolCallLists,
  stripPersistedSegmentsFromLive,
} from "./messageSegments";
import type { MessageSegment } from "./WorkSegmentGroup";
import type { LiveRun } from "./useRunStream";

function authorLabel(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || /^(owner|主人)$/i.test(trimmed)) return fallback;
  return trimmed;
}

function joinNonEmpty(a: string, b: string): string {
  const left = a.trim();
  const right = b.trim();
  if (!left) return right;
  if (!right) return left;
  return `${left}\n\n${right}`;
}

interface DisplayMessage {
  key: string;
  role: string;
  authorName?: string | null;
  content: string;
  thinking: string;
  toolCalls: ToolCallRecord[];
  segments: MessageSegment[];
  attachments?: ChatAttachment[];
  error: MessageError | string | null;
  failed: boolean;
  streaming: boolean;
  thinkingActive: boolean;
  timestamp?: string | null;
  source?: "voice";
}

function joinTextSegments(segments: MessageSegment[]): string {
  return segments
    .filter((seg): seg is Extract<MessageSegment, { kind: "text" }> => seg.kind === "text")
    .map((seg) => seg.content.trim())
    .filter(Boolean)
    .join("\n\n");
}

function collectToolCallsFromSegments(segments: MessageSegment[]): ToolCallRecord[] {
  const out: ToolCallRecord[] = [];
  for (const seg of segments) {
    if (seg.kind !== "work") continue;
    for (const step of seg.steps) {
      out.push(...step.toolCalls);
    }
  }
  return out;
}

function collectPriorOverlappingSegments(
  items: DisplayMessage[],
  liveSegments: MessageSegment[],
): MessageSegment[] {
  if (!liveSegments.length) return [];
  const live = collectSeenSegmentState(liveSegments);
  const prior: MessageSegment[] = [];
  for (const item of items) {
    if (item.role !== "assistant") continue;
    if (assistantSegmentsOverlapLive(item.segments, live)) {
      prior.push(...item.segments);
    }
  }
  return prior;
}

export interface LiveRemainder {
  content: string;
  segments: MessageSegment[];
  timestamp?: string;
}

const COMPACTED_HEADER_RE = /^\[Compacted summary of (\d+) messages\]\s*/i;

export function groupPersistedMessages(persisted: ChatMessage[]): DisplayMessage[] {
  const items: DisplayMessage[] = [];
  for (const message of persisted) {
    const content = message.content ?? message.text ?? "";
    const thinking = message.thinking ?? "";
    const toolCalls = message.toolCalls ?? [];
    if (message.role === "tool" && !content.trim()) {
      // Invisible tool-result rows must not split adjacent assistant steps.
      continue;
    }
    if (message.role === "assistant") {
      const compactMatch = COMPACTED_HEADER_RE.exec(content.trim());
      if (message.isCompactedSummary || compactMatch) {
        const count = compactMatch?.[1];
        const dividerLabel = count ? `Compacted · ${count} messages` : "Compacted";
        const body = compactMatch ? content.trim().slice(compactMatch[0].length).trim() : content;
        items.push({
          key: `compact-divider-${message.id}`,
          role: "system_divider",
          content: dividerLabel,
          thinking: "",
          toolCalls: [],
          segments: [],
          error: null,
          failed: false,
          streaming: false,
          thinkingActive: false,
          timestamp: message.createdAt,
        });
        items.push({
          key: message.id,
          role: "assistant",
          authorName: message.authorName,
          content: body,
          thinking: "",
          toolCalls: [],
          segments: body.trim()
            ? [{ kind: "text", key: `text-${message.id}`, content: body }]
            : [],
          attachments: message.attachments,
          error: message.error ?? null,
          failed: message.status === "failed",
          streaming: false,
          thinkingActive: false,
          timestamp: message.createdAt,
          source: message.source,
        });
        continue;
      }
      const prev = items[items.length - 1];
      if (prev && prev.role === "assistant") {
        prev.content = joinNonEmpty(prev.content, content);
        prev.thinking = joinNonEmpty(prev.thinking, thinking);
        prev.toolCalls = mergeToolCallLists(prev.toolCalls, toolCalls);
        prev.segments = appendPersistedStepToSegments(prev.segments, {
          key: message.id,
          thinking,
          toolCalls,
          content,
          timestamp: message.createdAt,
        });
        if (message.error) prev.error = message.error;
        if (message.status === "failed") prev.failed = true;
        if (message.source === "voice") prev.source = "voice";
        continue;
      }
      const segments = appendPersistedStepToSegments([], {
        key: message.id,
        thinking,
        toolCalls,
        content,
        timestamp: message.createdAt,
      });
      items.push({
        key: message.id,
        role: message.role,
        authorName: message.authorName,
        content,
        thinking,
        toolCalls: [...toolCalls],
        segments,
        attachments: message.attachments,
        error: message.error ?? null,
        failed: message.status === "failed",
        streaming: false,
        thinkingActive: false,
        timestamp: message.createdAt,
        source: message.source,
      });
      continue;
    }
    items.push({
      key: message.id,
      role: message.role,
      authorName: message.authorName,
      content,
      thinking,
      toolCalls: [...toolCalls],
      segments: content.trim()
        ? [{ kind: "text", key: `text-${message.id}`, content }]
        : [],
      attachments: message.attachments,
      error: message.error ?? null,
      failed: message.status === "failed",
      streaming: false,
      thinkingActive: false,
      timestamp: message.createdAt,
      source: message.source,
    });
  }

  return items;
}

export function groupDisplayMessages(
  persisted: ChatMessage[],
  live: LiveRun | null,
  opts: { canMergeLive: boolean; streaming: boolean },
  history = groupPersistedMessages(persisted),
): { items: DisplayMessage[]; liveMerged: boolean; liveRemainder: LiveRemainder | null } {
  // Live deltas can only extend the tail. Reuse the other rows and their segment arrays.
  const items = history.slice();
  let liveMerged = false;
  let liveRemainder: LiveRemainder | null = null;
  if (opts.canMergeLive && live) {
    const tail = items.at(-1);
    if (tail?.role === "assistant") {
      const last = { ...tail };
      items[items.length - 1] = last;
      // Mid-run steering or wakeup dividers split one live run across multiple
      // persisted assistant groups; strip earlier groups' segments first so
      // they are not replayed inside the trailing assistant bubble.
      const priorSegments = collectPriorOverlappingSegments(
        items.slice(0, -1),
        live.segments,
      );
      const effectiveSegments =
        priorSegments.length > 0
          ? stripPersistedSegmentsFromLive(priorSegments, live.segments)
          : live.segments;
      const effectiveContent =
        priorSegments.length > 0 ? joinTextSegments(effectiveSegments) : live.content;
      const effectiveToolCalls =
        priorSegments.length > 0
          ? collectToolCallsFromSegments(effectiveSegments)
          : live.toolCalls;
      last.content = joinNonEmpty(last.content, effectiveContent);
      last.thinking =
        priorSegments.length > 0 ? last.thinking : joinNonEmpty(last.thinking, live.thinking);
      last.toolCalls = mergeToolCallLists(last.toolCalls, effectiveToolCalls);
      last.segments = mergeLiveSegmentsOntoPersisted(last.segments, effectiveSegments);
      if (live.error) last.error = live.error as MessageError;
      if (live.failed) last.failed = true;
      last.streaming = opts.streaming;
      last.thinkingActive = Boolean(live.thinkingActive);
      liveMerged = true;
    } else {
      const priorSegments = collectPriorOverlappingSegments(items, live.segments);
      if (priorSegments.length > 0) {
        const remainingSegments = stripPersistedSegmentsFromLive(priorSegments, live.segments);
        const remainingContent = joinTextSegments(remainingSegments);
        if (!opts.streaming) {
          if (remainingSegments.length > 0 || remainingContent.trim()) {
            items.push({
              key: `finished-live-${live.runId}`,
              role: "assistant",
              content: remainingContent,
              thinking: "",
              toolCalls: collectToolCallsFromSegments(remainingSegments),
              segments: remainingSegments,
              error: (live.error as MessageError | null) ?? null,
              failed: live.failed,
              streaming: false,
              thinkingActive: false,
              timestamp: live.startedAt,
            });
          }
          liveMerged = true;
        } else {
          liveRemainder = {
            content: remainingContent,
            segments: remainingSegments,
            timestamp: undefined,
          };
        }
      } else if (!opts.streaming) {
        const startedMs = new Date(live.startedAt).getTime() - 1200;
        const alreadyPersisted = Boolean(
          (live.runId && persisted.some((m) => m.runId === live.runId)) ||
            persisted.some(
              (m) =>
                m.role === "assistant" &&
                m.createdAt != null &&
                new Date(m.createdAt).getTime() >= startedMs,
            ),
        );
        const hasVisibleLive = Boolean(
          live.content.trim() ||
            live.thinking.trim() ||
            live.toolCalls.length > 0 ||
            live.segments.length > 0 ||
            live.error,
        );
        if (!alreadyPersisted && hasVisibleLive) {
          items.push({
            key: `finished-live-${live.runId}`,
            role: "assistant",
            content: live.content,
            thinking: live.thinking,
            toolCalls: [...live.toolCalls],
            segments: live.segments,
            error: (live.error as MessageError | null) ?? null,
            failed: live.failed,
            streaming: false,
            thinkingActive: false,
            timestamp: live.startedAt,
          });
        }
        liveMerged = true;
      }
    }
  }
  return { items, liveMerged, liveRemainder };
}

export function ChatThread({
  currentUserName,
  onStarter,
  onPairDevice,
  loading,
  isError,
  onRetry,
  persisted,
  optimistic,
  live,
  streaming,
  typingDots,
  showSoulCard,
  soulSaving,
  onSoulSave,
  onSoulSkip,
  showStarterChips,
  approvals,
  questions,
  notice,
  commandStatus,
  sendError,
  timezone,
  onDecision,
  onAnswerQuestion,
  onDismissQuestion,
}: {
  currentUserName: string;
  onStarter: (prompt: string) => void;
  onPairDevice: () => void;
  loading: boolean;
  isError: boolean;
  onRetry: () => void;
  persisted: ChatMessage[];
  optimistic: ChatMessage[];
  live: LiveRun | null;
  streaming: boolean;
  typingDots?: boolean;
  showSoulCard?: boolean;
  soulSaving?: boolean;
  onSoulSave?: (input: { nickname: string; note: string }) => Promise<void>;
  onSoulSkip?: () => Promise<void>;
  showStarterChips?: boolean;
  approvals: PendingApproval[];
  questions?: PendingQuestion[];
  notice: string | null;
  commandStatus?: { label: string; detail?: string } | null;
  sendError: string | null;
  timezone: string | null;
  onDecision: (
    approvalId: string,
    input: {
      decision: "approved" | "rejected";
      reason?: string;
      secretValues?: Record<string, string>;
      alwaysAllow?: boolean;
    },
  ) => Promise<void>;
  onAnswerQuestion?: (
    questionId: string,
    answers: AskQuestionAnswers,
  ) => Promise<void>;
  onDismissQuestion?: (questionId: string, reason?: string) => Promise<void>;
}) {
  const { t, lang } = useI18n();
  const { scrollRef, contentRef, isAtBottom, scrollToBottom } = useStickToBottom({
    resize: "smooth",
    initial: "instant",
  });
  const prevOptimisticCountRef = useRef(optimistic.length);
  const history = useMemo(() => groupPersistedMessages(persisted), [persisted]);

  // Ensure a freshly submitted message or in-flight command indicator scrolls into view.
  useEffect(() => {
    const grew = optimistic.length > prevOptimisticCountRef.current;
    prevOptimisticCountRef.current = optimistic.length;
    if (grew || commandStatus) {
      void scrollToBottom("smooth");
    }
  }, [optimistic.length, commandStatus, scrollToBottom]);

  return (
    <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto"
      >
        <div
          ref={contentRef}
          className="mx-auto w-full max-w-3xl px-3 py-4 sm:px-6 sm:py-6"
        >
        {loading && persisted.length === 0 ? (
          <div className="flex items-center justify-center py-16 text-sm text-muted">
            <Spinner className="mr-2 h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : isError && persisted.length === 0 && !live ? (
          <div className="space-y-3 py-8">
            <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
            <div className="flex justify-center">
              <Button variant="secondary" size="sm" onClick={onRetry}>
                <RefreshCw className="h-3.5 w-3.5" />
                {t("common.retry")}
              </Button>
            </div>
          </div>
        ) : (() => {
          const canMergeLive =
            (optimistic.length === 0 || !streaming) &&
            !typingDots &&
            !showSoulCard &&
            !showStarterChips;
          const { items: displayItems, liveMerged, liveRemainder } = groupDisplayMessages(
            persisted,
            live,
            { canMergeLive, streaming },
            history,
          );
          return (
          <div className="flex flex-col gap-7">
            {displayItems.map((message) => (
              <ChatMessageView
                key={message.key}
                role={message.role}
                userName={authorLabel(message.authorName, currentUserName)}
                content={message.content}
                segments={message.segments}
                attachments={message.attachments}
                error={message.error}
                failed={message.failed}
                streaming={message.streaming}
                thinkingActive={message.thinkingActive}
                timestamp={message.timestamp}
                timezone={timezone}
                source={message.source}
              />
            ))}
            {typingDots ? (
              <div className="flex gap-3">
                <div className="mt-0.5 shrink-0">
                  <OvOLogo size={26} />
                </div>
                <div className="flex items-center gap-1 pt-2">
                  <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent" />
                  <span
                    className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent"
                    style={{ animationDelay: "0.15s" }}
                  />
                  <span
                    className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent"
                    style={{ animationDelay: "0.3s" }}
                  />
                </div>
              </div>
            ) : null}
            {showSoulCard && onSoulSave && onSoulSkip ? (
              <SoulOnboardingCard
                saving={Boolean(soulSaving)}
                onSave={onSoulSave}
                onSkip={onSoulSkip}
              />
            ) : null}
            {showStarterChips ? (
              <OnboardingStarterChips onStarter={onStarter} onPairDevice={onPairDevice} />
            ) : null}
            {optimistic.map((message) => (
              <ChatMessageView
                key={message.id}
                role="user"
                userName={currentUserName}
                content={message.content ?? ""}
                attachments={message.attachments}
                timestamp={message.createdAt}
                timezone={timezone}
              />
            ))}
            {live && !liveMerged ? (
              <ChatMessageView
                role="assistant"
                userName={currentUserName}
                content={liveRemainder ? liveRemainder.content : live.content}
                segments={liveRemainder ? liveRemainder.segments : live.segments}
                error={live.error as MessageError | null}
                failed={live.failed}
                streaming={streaming}
                thinkingActive={live.thinkingActive}
                timestamp={liveRemainder ? liveRemainder.timestamp : live.startedAt}
                timezone={timezone}
              />
            ) : null}
            {approvals.map((approval) => (
              <ApprovalCard key={approval.id} approval={approval} onDecision={onDecision} />
            ))}
            {onAnswerQuestion && onDismissQuestion
              ? (questions ?? []).map((question) => (
                  <AskQuestionCard
                    key={question.questionId}
                    pending={question}
                    onAnswer={onAnswerQuestion}
                    onDismiss={onDismissQuestion}
                  />
                ))
              : null}
            {notice ? (
              <ChatMessageView
                role="system_divider"
                userName={currentUserName}
                content={notice}
              />
            ) : null}
            {commandStatus ? (
              <div
                data-ovo-command-status="1"
                className="flex justify-center py-1"
              >
                <div className="inline-flex max-w-[90%] items-center gap-2 rounded-full border border-accent/25 bg-accent/10 px-3.5 py-1.5 text-xs text-accent">
                  <Spinner className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate font-medium">{commandStatus.label}</span>
                  {commandStatus.detail ? (
                    <span className="max-w-[200px] truncate text-muted">
                      · {commandStatus.detail}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}
            {sendError ? <InlineAlert tone="error">{sendError}</InlineAlert> : null}
          </div>
          );
        })()}
        </div>
      </div>
      {!isAtBottom ? (
        <button
          type="button"
          onClick={() => void scrollToBottom()}
          aria-label={lang === "zh" ? "回到底部" : "Scroll to bottom"}
          title={lang === "zh" ? "回到底部" : "Scroll to bottom"}
          data-ovo-scroll-bottom="1"
          className="animate-fade-up absolute right-3 bottom-3 z-20 flex h-9 w-9 cursor-pointer items-center justify-center rounded-full border border-border-strong bg-surface/92 text-text shadow-lg shadow-black/25 backdrop-blur-md transition-colors hover:border-accent/50 hover:text-accent active:scale-95 sm:right-6 sm:bottom-4"
        >
          <ArrowDown className="h-4 w-4" />
        </button>
      ) : null}
    </div>
  );
}
