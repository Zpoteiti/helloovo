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
import { ChatOnboarding } from "./Onboarding";
import { ApprovalCard } from "./ApprovalCard";
import type { LiveRun } from "./useRunStream";

function authorLabel(raw: string | null | undefined, fallback: string): string {
  if (!raw) return fallback;
  const trimmed = raw.trim();
  if (!trimmed || /^(owner|主人)$/i.test(trimmed)) return fallback;
  return trimmed;
}

export function ChatThread({
  showOnboarding,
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
  approvals,
  notice,
  sendError,
  timezone,
  onDecision,
}: {
  showOnboarding: boolean;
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
    approvals.length,
    notice,
    showOnboarding,
  ]);

  return (
    <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-3xl px-4 py-6 sm:px-6">
        {showOnboarding ? (
          <ChatOnboarding
            userName={currentUserName}
            onStarter={onStarter}
            onPairDevice={onPairDevice}
          />
        ) : loading ? (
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
              />
            ))}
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
