import { isEnter } from "../../lib/keyboard";
import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { MessageCircle, PanelRightClose, Send, Sparkles } from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useIsMobile } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import { followRun } from "../../lib/sse";
import type { FileEntry, Workspace } from "../../lib/types";
import { Markdown } from "../Markdown";
import { Button, Spinner } from "../ui";

interface MiniMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  error?: string | null;
  streaming?: boolean;
}

export function WorkspaceMiniChat({
  workspace,
  activeFile,
  collapsed,
  onToggle,
}: {
  workspace: Workspace | null;
  activeFile: FileEntry | null;
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const queryClient = useQueryClient();
  const [messages, setMessages] = useState<MiniMessage[]>([]);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages]);

  useEffect(() => () => request.current?.abort(), []);

  useEffect(() => {
    if (collapsed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onToggle();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [collapsed, onToggle]);

  const workspaceName = workspace?.name || t("workspace.personal");
  const contextTag = t("workspace.miniChatTag", {
    workspace: workspaceName,
    file: activeFile ? ` / ${activeFile.path}` : ` / ${t("workspace.noFile")}`,
  });

  const updateLast = (updater: (message: MiniMessage) => MiniMessage) => {
    setMessages((prev) => {
      if (prev.length === 0) return prev;
      const next = [...prev];
      const last = next[next.length - 1];
      if (!last) return prev;
      next[next.length - 1] = updater(last);
      return next;
    });
  };

  const handleSend = async () => {
    const text = input.trim();
    if (!text || sending || !workspace) return;
    const controller = new AbortController();
    request.current = controller;
    const { signal } = controller;
    setInput("");
    setSending(true);
    const userMessage: MiniMessage = {
      id: `u-${Date.now()}`,
      role: "user",
      content: text,
    };
    const assistantId = `a-${Date.now()}`;
    setMessages((prev) => [
      ...prev,
      userMessage,
      { id: assistantId, role: "assistant", content: "", streaming: true },
    ]);

    try {
      let convId = conversationId;
      if (!convId) {
        const created = await api.createSideQuest({
          title: `Workspace: ${workspaceName}${activeFile ? ` / ${activeFile.name}` : ""}`,
        });
        if (signal.aborted) return;
        convId = created.id ?? created.conversationId ?? null;
        if (!convId) throw new Error(t("workspace.askOvoError"));
        setConversationId(convId);
        void queryClient.invalidateQueries({ queryKey: ["conversations"] });
      }
      const contextPrefix = `[Workspace: ${workspaceName}${activeFile ? ` | File: ${activeFile.path}` : ""}]\n`;
      const res = await api.sendMessage(convId, {
        content: contextPrefix + text,
        attachments: [],
        permissionMode: "build",
        steer: false,
        interrupt: false,
      });
      if (signal.aborted) return;
      if (res.queued) {
        updateLast((message) => ({ ...message, content: t("workspace.miniChatQueued"), streaming: false }));
        return;
      }
      if (res.runId) {
        await followRun(res.runId, 0, (event) => {
          if (event.type === "text_delta") {
            updateLast((message) => ({
              ...message,
              content: message.content + event.text,
            }));
          } else if (event.type === "error") {
            updateLast((message) => ({
              ...message,
              error: event.message,
              streaming: false,
            }));
          } else if (event.type === "done") {
            updateLast((message) => ({ ...message, streaming: false }));
          }
        }, signal);
      }
      if (signal.aborted) return;
      updateLast((message) => ({ ...message, streaming: false }));
    } catch (error) {
      if (signal.aborted) return;
      const message = errorText(error, t("workspace.askOvoError"));
      updateLast((item) => ({ ...item, error: message, streaming: false }));
    } finally {
      if (!signal.aborted) setSending(false);
    }
  };

  if (collapsed) {
    return (
      <div className="hidden w-12 shrink-0 flex-col items-center border-l border-border bg-surface/60 py-3 md:flex">
        <button
          type="button"
          onClick={onToggle}
          title={t("workspace.askOvo")}
          className="flex cursor-pointer flex-col items-center gap-2 rounded-lg px-1.5 py-2 text-muted transition-colors hover:bg-surface2 hover:text-accent"
        >
          <MessageCircle className="h-4 w-4" />
          <span className="text-[11px] font-medium tracking-wide [writing-mode:vertical-rl]">
            {t("workspace.askOvo")}
          </span>
        </button>
      </div>
    );
  }

  return (
    <div
      className="fixed inset-0 z-50 flex justify-end md:static md:inset-auto md:z-auto md:w-[340px] md:shrink-0"
      role={isMobile ? "dialog" : "complementary"}
      aria-modal={isMobile ? true : undefined}
      aria-label={t("workspace.miniChatTitle")}
    >
      <div
        className="absolute inset-0 bg-black/55 backdrop-blur-[2px] md:hidden"
        onClick={onToggle}
        aria-hidden="true"
      />
      <div className="relative flex h-full w-full max-w-[400px] flex-col border-l border-border bg-surface pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] shadow-2xl shadow-black/40 md:w-[340px] md:max-w-none md:bg-surface/70 md:pt-0 md:pb-0 md:shadow-none">
      <div className="flex items-center gap-2 border-b border-border px-3 py-2.5">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
          <Sparkles className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-xs font-semibold text-text">{t("workspace.miniChatTitle")}</p>
          <p className="truncate text-[10px] text-faint">{t("workspace.miniChatTag", {
            workspace: workspaceName,
            file: activeFile ? ` / ${activeFile.name}` : ` / ${t("workspace.noFile")}`,
          })}</p>
        </div>
        <Button
          variant="ghost"
          size="iconSm"
          onClick={onToggle}
          title={t("common.close")}
          aria-label={t("common.close")}
        >
          <PanelRightClose className="h-4 w-4" />
        </Button>
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 space-y-4 overflow-y-auto px-3 py-3">
        {messages.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border bg-surface2/30 px-3 py-6 text-center">
            <Sparkles className="mx-auto mb-2 h-5 w-5 text-faint" />
            <p className="text-xs leading-relaxed text-muted">{t("workspace.miniChatEmpty")}</p>
          </div>
        ) : (
          messages.map((message) =>
            message.role === "user" ? (
              <div key={message.id} className="flex justify-end">
                <div className="max-w-[88%] rounded-xl rounded-br-sm border border-border bg-surface2 px-3 py-2 text-xs leading-relaxed whitespace-pre-wrap text-text">
                  {message.content}
                </div>
              </div>
            ) : (
              <div key={message.id} className="space-y-1.5">
                <div className="flex items-center gap-1.5 text-[10px] text-faint">
                  <Sparkles className="h-3 w-3 text-accent" />
                  {t("workspace.ovo")}
                  {message.streaming ? (
                    <span className="h-1.5 w-1.5 animate-pulse-dot rounded-full bg-accent" />
                  ) : null}
                </div>
                {message.content ? (
                  <div className="text-[13px]">
                    <Markdown content={message.content} />
                  </div>
                ) : message.streaming ? (
                  <div className="flex items-center gap-1.5 text-xs text-muted">
                    <Spinner className="h-3 w-3" />
                    {t("chat.thinking")}
                  </div>
                ) : null}
                {message.error ? (
                  <p className="rounded-lg border border-danger/25 bg-danger/10 px-2 py-1.5 text-[11px] text-danger">
                    {message.error}
                  </p>
                ) : null}
              </div>
            ),
          )
        )}
      </div>

      {conversationId && (
        <Link className="px-3 pb-2 text-xs text-accent hover:underline" to={`/c/${conversationId}`}>
          {t("workspace.miniChatContinue")}
        </Link>
      )}
      <div className="border-t border-border p-3">
        <div className="mb-2 flex items-center gap-1.5">
          <span className="max-w-full truncate rounded-full border border-accent/20 bg-accent/10 px-2 py-0.5 text-[10px] text-accent">
            {contextTag}
          </span>
        </div>
        <div className="rounded-xl border border-border bg-bg/60 p-2 focus-within:border-accent/40">
          <textarea
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (isEnter(event) && !event.shiftKey) {
                event.preventDefault();
                void handleSend();
              }
            }}
            rows={2}
            disabled={!workspace}
            placeholder={t("workspace.askOvoPlaceholder")}
            className="max-h-32 w-full resize-none bg-transparent px-1 text-base leading-relaxed text-text placeholder:text-faint focus:outline-none disabled:opacity-50 md:text-xs"
          />
          <div className="flex items-center justify-between">
            <span className="truncate px-1 text-[10px] text-faint">
              {activeFile ? activeFile.name : workspaceName}
            </span>
            <Button
              variant="primary"
              size="iconSm"
              onClick={() => void handleSend()}
              disabled={!input.trim() || sending || !workspace}
              title={t("workspace.askOvoSend")}
            >
              {sending ? <Spinner className="h-3.5 w-3.5" /> : <Send className="h-3.5 w-3.5" />}
            </Button>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
