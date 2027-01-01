import { Link } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronRight, Square } from "lucide-react";
import type { SubagentThread } from "@helloovo/shared";
import { api, errorText } from "../../lib/api";
import { conversationList } from "../../lib/conversations";
import { runLabel } from "../../lib/runLabels";
import { useI18n } from "../../lib/i18n";
import { DeferredMarkdown } from "../DeferredMarkdown";
import { Badge, Button, InlineAlert, Spinner } from "../ui";
import { useComputerPanel } from "./computerPanelContext";

export function SubagentInfo({ thread }: { thread?: SubagentThread }) {
  const { t } = useI18n();
  const cache = useQueryClient();
  const stop = useMutation({
    mutationFn: (taskId: string) => api.killTask(taskId),
    onSuccess: () => Promise.all(["conversations", "computer", "tasks", "messages"].map(key => cache.invalidateQueries({ queryKey: [key] }))),
  });
  const running = thread?.status === "running";
  return <div className="flex shrink-0 flex-wrap items-center gap-2 border-y border-border bg-surface/50 px-4 py-3 text-xs text-muted">
    <div className="min-w-0 flex-1">
      <div className="truncate font-medium text-text">{thread?.title || t("nav.subagent")}</div>
      <span>{t("panel.readonly")}</span>
    </div>
    {running && thread.taskId ? <Button size="sm" variant="danger" disabled={stop.isPending}
      onClick={() => { if (window.confirm(t("computer.stopPrompt"))) stop.mutate(thread.taskId!); }}>
      <Square className="size-3" />{t("computer.stop")}</Button> :
      thread?.status && <Badge>{runLabel(thread.status, t)}</Badge>}
    {thread?.parentConversationId && <Link className="text-accent" to={"/c/" + thread.parentConversationId}>{t("panel.parent")}</Link>}
    {stop.isError && <InlineAlert tone="error">{errorText(stop.error, t("common.error"))}</InlineAlert>}
  </div>;
}

export function SubagentView({ thread }: { thread: SubagentThread }) {
  const { t } = useI18n();
  const { hide } = useComputerPanel();
  const current = useQuery(conversationList).data?.subagents?.find(item => item.id === thread.id) ?? thread;
  const query = useQuery({
    queryKey: ["messages", thread.id], queryFn: ({ signal }) => api.getMessages(thread.id, signal),
    refetchInterval: current.status === "running" ? 3_000 : false,
  });
  const messages = query.data?.messages.filter(m => (m.role === "user" || m.role === "assistant") && (m.text || m.content));
  return <>
    <SubagentInfo thread={current} />
    <div className="min-h-0 flex-1 space-y-4 overflow-auto p-4 text-sm">
      {query.isLoading ? <Spinner /> : query.isError ? t("common.networkError") :
        messages?.length ? messages.map(m => <article key={m.id} className={m.role === "user" ? "rounded-lg bg-surface2 px-3 py-2" : ""}>
          <DeferredMarkdown content={m.content || m.text || ""} />
        </article>) : t("panel.noOutput")}
    </div>
    <Link to={"/c/" + thread.id} onClick={hide} className="flex items-center justify-between border-t border-border p-3 text-xs text-accent">
      {t("panel.openConversation")}<ChevronRight className="size-4" />
    </Link>
  </>;
}
