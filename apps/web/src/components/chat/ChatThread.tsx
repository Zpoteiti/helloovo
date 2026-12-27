import { useEffect, useRef } from "react";
import { RefreshCw } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type {
  ChatMessage,
  MessageError,
  PendingApproval,
} from "../../lib/types";
import { Button, InlineAlert, Spinner } from "../ui";
import { ChatMessageView } from "./ChatMessage";
import { OnboardingStarterChips, SoulOnboardingCard } from "./Onboarding";
import { ApprovalCard } from "./ApprovalCard";
import { OvOLogo } from "../Logo";
import type { LiveRun } from "./useRunStream";

function authorLabel(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || /^(owner|主人)$/i.test(trimmed)) return fallback;
  return trimmed;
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
  notice,
  sendError,
  timezone,
  onDecision,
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
  notice: string | null;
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
}) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [
    persisted.length,
    optimistic.length,
    live?.content,
    live?.thinking,
    live?.toolCalls.length,
    typingDots,
    showSoulCard,
    showStarterChips,
    approvals.length,
    notice,
  ]);

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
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
        ) : (
          <div className="space-y-7">
            {persisted.map((message) => (
              <ChatMessageView
                key={message.id}
                role={message.role}
                userName={authorLabel(message.authorName, currentUserName)}
                content={message.content ?? message.text ?? ""}
                thinking={message.thinking ?? undefined}
                toolCalls={message.toolCalls}
                error={message.error}
                failed={message.status === "failed"}
                timestamp={message.createdAt}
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
                timestamp={message.createdAt}
                timezone={timezone}
              />
            ))}
            {live ? (
              <ChatMessageView
                role="assistant"
                userName={currentUserName}
                content={live.content}
                thinking={live.thinking}
                toolCalls={live.toolCalls}
                error={live.error as MessageError | null}
                failed={live.failed}
                streaming={streaming}
                thinkingActive={live.thinkingActive}
                timestamp={live.startedAt}
                timezone={timezone}
              />
            ) : null}
            {approvals.map((approval) => (
              <ApprovalCard key={approval.id} approval={approval} onDecision={onDecision} />
            ))}
            {notice ? (
              <ChatMessageView
                role="system_divider"
                userName={currentUserName}
                content={notice}
              />
            ) : null}
            {sendError ? <InlineAlert tone="error">{sendError}</InlineAlert> : null}
          </div>
        )}
      </div>
    </div>
  );
}
