import { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  Circle,
  ListChecks,
  Loader2,
  XCircle,
} from "lucide-react";
import { extractTodosFromPayload } from "@helloovo/shared";
import { useI18n } from "../../lib/i18n";
import type { ChatMessage, TodoItem, ToolCallRecord } from "../../lib/types";
import { cn } from "../ui";

function extractCallTodos(call: ToolCallRecord): TodoItem[] | null {
  if (call.toolName !== "todowrite") return null;
  if (call.ok === false || call.status === "error") return null;
  if (call.todos) return call.todos;
  const fromArgs = extractTodosFromPayload(call.args);
  if (fromArgs !== null) return fromArgs;
  if (typeof call.summary === "string" && call.summary.trim().startsWith("{")) {
    try {
      return extractTodosFromPayload(JSON.parse(call.summary));
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Scan persisted messages followed by live SSE tool calls to derive the latest
 * `todowrite` checklist state without any extra backend table or endpoint.
 */
export function extractLatestTodos(
  persisted: readonly ChatMessage[],
  liveToolCalls?: readonly ToolCallRecord[],
): TodoItem[] | null {
  let latest: TodoItem[] | null = null;
  for (const message of persisted) {
    if (!message.toolCalls) continue;
    for (const call of message.toolCalls) {
      const parsed = extractCallTodos(call);
      if (parsed !== null) latest = parsed;
    }
  }
  if (liveToolCalls) {
    for (const call of liveToolCalls) {
      const parsed = extractCallTodos(call);
      if (parsed !== null) latest = parsed;
    }
  }
  return latest;
}

export function TodoPanel({
  todos,
  streaming,
}: {
  todos: readonly TodoItem[] | null;
  streaming: boolean;
}) {
  const { t } = useI18n();
  const hasTodos = Boolean(todos && todos.length > 0);
  const completedCount = hasTodos
    ? todos!.filter((item) => item.status === "completed").length
    : 0;
  const hasActive = hasTodos
    ? todos!.some((item) => item.status === "pending" || item.status === "in_progress")
    : false;
  const activeItem = hasTodos
    ? todos!.find((item) => item.status === "in_progress") ?? null
    : null;
  const settledAllDone = hasTodos && !hasActive && !streaming;

  const [open, setOpen] = useState(!settledAllDone);
  const prevSettledRef = useRef(settledAllDone);
  const prevHasActiveRef = useRef(hasActive);

  useEffect(() => {
    if (hasActive && !prevHasActiveRef.current) {
      setOpen(true);
    } else if (settledAllDone && !prevSettledRef.current) {
      setOpen(false);
    }
    prevHasActiveRef.current = hasActive;
    prevSettledRef.current = settledAllDone;
  }, [hasActive, settledAllDone]);

  if (!todos || todos.length === 0) return null;

  const total = todos.length;
  const counterLabel = t("chat.todoCompleted", {
    done: String(completedCount),
    total: String(total),
  });

  return (
    <div className="shrink-0 border-t border-border/80 bg-surface/85 backdrop-blur-sm">
      <div className="mx-auto w-full max-w-3xl px-4 py-1.5 sm:px-6">
        <div className="overflow-hidden rounded-xl border border-border bg-surface/95 shadow-xs">
          <button
            type="button"
            onClick={() => setOpen((prev) => !prev)}
            className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-surface2/60"
            aria-expanded={open}
          >
            <ListChecks className={cn("h-3.5 w-3.5 shrink-0", hasActive ? "text-accent" : "text-success")} />
            <span className="shrink-0 font-medium text-text">{t("chat.todoTitle")}</span>
            <span className="shrink-0 rounded-full bg-surface2 px-2 py-0.5 text-[10px] font-medium text-muted">
              {counterLabel}
            </span>
            {!open && activeItem ? (
              <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-accent">
                <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                <span className="truncate">{activeItem.content}</span>
              </span>
            ) : null}
            <ChevronDown
              className={cn(
                "ml-auto h-3.5 w-3.5 shrink-0 text-faint transition-transform",
                open && "rotate-180",
              )}
            />
          </button>
          {open ? (
            <ul className="max-h-44 space-y-0.5 overflow-y-auto border-t border-border/70 px-2 py-1.5">
              {todos.map((item, idx) => (
                <li
                  key={`${idx}-${item.content.slice(0, 24)}`}
                  className={cn(
                    "flex items-start gap-2 rounded-lg px-2 py-1 text-xs leading-snug transition-colors",
                    item.status === "in_progress" && "bg-accent/10 text-text",
                    item.status === "completed" && "text-muted",
                    item.status === "pending" && "text-text/90",
                    item.status === "cancelled" && "text-faint line-through",
                  )}
                >
                  {item.status === "completed" ? (
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />
                  ) : item.status === "in_progress" ? (
                    <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                  ) : item.status === "cancelled" ? (
                    <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
                  ) : (
                    <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />
                  )}
                  <span className="min-w-0 flex-1 break-words">{item.content}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </div>
    </div>
  );
}
