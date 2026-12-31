import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { RefObject } from "react";
import {
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  ListChecks,
  Loader2,
  X,
  XCircle,
} from "lucide-react";
import { extractTodosFromPayload } from "@helloovo/shared";
import { useI18n } from "../../lib/i18n";
import type { ChatMessage, TodoItem, ToolCallRecord } from "../../lib/types";
import { cn } from "../ui";

const WIDE_GUTTER_MIN_PX = 960;
const DOCKED_GUTTER_MIN_PX = 1360;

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

export function summarizeTodos(todos: readonly TodoItem[]) {
  const total = todos.length;
  const completedCount = todos.filter((item) => item.status === "completed").length;
  const hasActive = todos.some(
    (item) => item.status === "pending" || item.status === "in_progress",
  );
  const activeItem = todos.find((item) => item.status === "in_progress") ?? null;
  const progressPct = total > 0 ? Math.round((completedCount / total) * 100) : 0;
  return { total, completedCount, hasActive, activeItem, progressPct };
}

function useContainerWidth(ref: RefObject<HTMLElement | null>) {
  const [width, setWidth] = useState(0);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width ?? el.clientWidth;
      setWidth(next);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);

  return width;
}

function TodoStatusIcon({ status }: { status: TodoItem["status"] }) {
  if (status === "completed") {
    return <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-success" />;
  }
  if (status === "in_progress") {
    return <Loader2 className="mt-0.5 h-3.5 w-3.5 shrink-0 animate-spin text-accent" />;
  }
  if (status === "cancelled") {
    return <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />;
  }
  return <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-faint" />;
}

export function TodoListBody({
  todos,
  hasActive,
  progressPct,
  listClassName,
}: {
  todos: readonly TodoItem[];
  hasActive: boolean;
  progressPct: number;
  listClassName?: string;
}) {
  return (
    <>
      <div className="h-0.5 w-full shrink-0 bg-surface2">
        <div
          className={cn(
            "h-full transition-[width] duration-300 ease-out",
            hasActive ? "bg-accent" : "bg-success",
          )}
          style={{ width: `${progressPct}%` }}
        />
      </div>
      <ul className={cn("min-h-0 flex-1 space-y-1 overflow-y-auto p-2.5", listClassName)}>
        {todos.map((item, idx) => (
          <li
            key={`${idx}-${item.content.slice(0, 24)}`}
            className={cn(
              "flex items-start gap-2 rounded-lg px-2 py-1.5 text-xs leading-snug transition-colors",
              item.status === "in_progress" && "bg-accent/10 text-text",
              item.status === "completed" && "text-muted",
              item.status === "pending" && "text-text/90",
              item.status === "cancelled" && "text-faint line-through",
            )}
          >
            <TodoStatusIcon status={item.status} />
            <span className="min-w-0 flex-1 break-words">{item.content}</span>
          </li>
        ))}
      </ul>
    </>
  );
}

/**
 * Compact header pill rendered only when the chat column is too narrow for the
 * left-gutter floating toggle (mobile, tablets, or narrow split panes).
 */
export function TodoHeaderTrigger({
  todos,
  open,
  onToggle,
  controlsId,
}: {
  todos: readonly TodoItem[] | null;
  open: boolean;
  onToggle: () => void;
  controlsId: string;
}) {
  const { t } = useI18n();
  if (!todos || todos.length === 0) return null;

  const { total, completedCount, hasActive, activeItem } = summarizeTodos(todos);
  const counterLabel = t("chat.todoCompleted", {
    done: String(completedCount),
    total: String(total),
  });
  const ariaLabel = `${t("chat.todoTitle")} · ${counterLabel}`;

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-controls={controlsId}
      title={ariaLabel}
      className={cn(
        "@max-[365px]:hidden @[960px]:hidden inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-full border px-2 text-xs font-medium tabular-nums transition-[transform,background-color,border-color,color] active:scale-[0.97]",
        open || hasActive
          ? "border-accent/40 bg-accent/10 text-accent hover:bg-accent/15"
          : "border-border bg-surface2 text-muted hover:border-border-strong hover:text-text",
      )}
    >
      {activeItem ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
      ) : (
        <ListChecks
          className={cn("h-3.5 w-3.5 shrink-0", !hasActive && "text-success")}
        />
      )}
      <span>
        {completedCount}/{total}
      </span>
    </button>
  );
}

/**
 * Collapsible working plan drawer anchored on the left side of the chat canvas.
 * Defaults to collapsed so it stays out of the way on both desktop and mobile.
 * - Wide chat column (>= 960px): floating left-gutter pill expanding into a
 *   non-modal side panel (docked cleanly in the margin at >= 1360px).
 * - Narrow chat column (< 960px): native swipeable left `<dialog>` drawer
 *   opened from `TodoHeaderTrigger`.
 */
export function TodoDrawer({
  todos,
  open,
  onOpenChange,
  containerRef,
  drawerId,
}: {
  todos: readonly TodoItem[] | null;
  open: boolean;
  onOpenChange: (next: boolean) => void;
  containerRef: RefObject<HTMLElement | null>;
  drawerId: string;
}) {
  const { t } = useI18n();
  const containerWidth = useContainerWidth(containerRef);
  const isWide = containerWidth >= WIDE_GUTTER_MIN_PX;
  const isDocked = containerWidth >= DOCKED_GUTTER_MIN_PX;

  const panelRef = useRef<HTMLElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const drawerRef = useRef<HTMLDialogElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const drawerEnteredRef = useRef(false);
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const hasTodos = Boolean(todos && todos.length > 0);

  const openSlideDrawer = useCallback(async () => {
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    if (!drawer || !scroller) return;
    drawerEnteredRef.current = false;
    if (!drawer.open) {
      drawer.showModal();
    }
    if (!CSS.supports("scroll-initial-target", "nearest")) {
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: "instant" as ScrollBehavior });
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    }
    scroller.scrollTo({ left: 0, behavior: "auto" });
  }, []);

  const closeSlideDrawer = useCallback(() => {
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    if (!drawer?.open || !scroller) return;
    scroller.scrollTo({ left: scroller.offsetWidth, behavior: "auto" });
  }, []);

  // Wire IntersectionObserver + scroll-driven backdrop fallback for the narrow/mobile dialog drawer.
  useEffect(() => {
    if (!hasTodos || isWide) {
      if (drawerRef.current?.open) {
        drawerRef.current.close();
      }
      drawerEnteredRef.current = false;
      return;
    }
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!drawer || !scroller || !sheet) return;

    const visibleThreshold = 1 / Math.max(window.innerWidth, 1);
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        if (entry.intersectionRatio >= visibleThreshold) {
          drawerEnteredRef.current = true;
        }
        if (drawerEnteredRef.current && entry.intersectionRatio < visibleThreshold && drawer.open) {
          drawerEnteredRef.current = false;
          drawer.close();
          onOpenChangeRef.current(false);
        }
      },
      { root: drawer, threshold: [visibleThreshold, 1] },
    );
    observer.observe(sheet);

    let onScroll: (() => void) | undefined;
    if (!CSS.supports("animation-timeline: scroll()")) {
      onScroll = () => {
        const w = Math.max(sheet.offsetWidth, 1);
        const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / w));
        drawer.style.setProperty("--drawer-backdrop", String(ratio));
      };
      scroller.addEventListener("scroll", onScroll, { passive: true });
    }
    return () => {
      observer.disconnect();
      if (onScroll) scroller.removeEventListener("scroll", onScroll);
    };
  }, [hasTodos, isWide]);

  // Synchronize open prop with the narrow/mobile <dialog> top-layer state.
  useEffect(() => {
    if (!hasTodos || isWide) return;
    if (open) {
      void openSlideDrawer();
    } else if (drawerRef.current?.open) {
      drawerRef.current.close();
      drawerEnteredRef.current = false;
    }
  }, [hasTodos, isWide, open, openSlideDrawer]);

  // Desktop wide panel: close on Escape (and on outside click when floating over chat edges).
  useEffect(() => {
    if (!hasTodos || !isWide || !open) return;
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onOpenChangeRef.current(false);
        requestAnimationFrame(() => triggerRef.current?.focus());
      }
    };
    document.addEventListener("keydown", handleKey);

    let handlePointer: ((event: MouseEvent | TouchEvent) => void) | undefined;
    if (!isDocked) {
      handlePointer = (event: MouseEvent | TouchEvent) => {
        const el = panelRef.current;
        if (!el || !(event.target instanceof Node) || el.contains(event.target)) return;
        onOpenChangeRef.current(false);
      };
      document.addEventListener("mousedown", handlePointer);
      document.addEventListener("touchstart", handlePointer);
    }
    return () => {
      document.removeEventListener("keydown", handleKey);
      if (handlePointer) {
        document.removeEventListener("mousedown", handlePointer);
        document.removeEventListener("touchstart", handlePointer);
      }
    };
  }, [hasTodos, isWide, isDocked, open]);

  if (!todos || todos.length === 0) return null;

  const { total, completedCount, hasActive, activeItem, progressPct } = summarizeTodos(todos);
  const counterLabel = t("chat.todoCompleted", {
    done: String(completedCount),
    total: String(total),
  });
  const ariaLabel = `${t("chat.todoTitle")} · ${counterLabel}`;

  if (isWide) {
    return open ? (
      <aside
        ref={panelRef}
        id={drawerId}
        aria-label={t("chat.todoTitle")}
        className="ovo-plan-panel absolute top-3 left-3 z-30 flex max-h-[min(28rem,calc(100%-1.5rem))] w-68 flex-col overflow-hidden rounded-2xl border border-border bg-surface/95 shadow-lg shadow-black/15 backdrop-blur-md"
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-border/70 px-3 py-2.5">
          {activeItem ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
          ) : (
            <ListChecks
              className={cn(
                "h-3.5 w-3.5 shrink-0",
                hasActive ? "text-accent" : "text-success",
              )}
            />
          )}
          <span className="truncate text-xs font-semibold text-text">
            {t("chat.todoTitle")}
          </span>
          <span className="shrink-0 rounded-full bg-surface2 px-2 py-0.5 text-[10px] font-medium text-muted tabular-nums">
            {counterLabel}
          </span>
          <button
            type="button"
            onClick={() => {
              onOpenChange(false);
              requestAnimationFrame(() => triggerRef.current?.focus());
            }}
            aria-label={t("common.close")}
            title={t("common.close")}
            className="ml-auto flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-faint transition-colors hover:bg-surface2 hover:text-text active:scale-95"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        </div>
        <TodoListBody todos={todos} hasActive={hasActive} progressPct={progressPct} />
      </aside>
    ) : (
      <button
        ref={triggerRef}
        type="button"
        onClick={() => onOpenChange(true)}
        aria-label={ariaLabel}
        aria-expanded={false}
        aria-controls={drawerId}
        title={ariaLabel}
        className={cn(
          "absolute top-3 left-3 z-20 inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium shadow-xs backdrop-blur-sm transition-[transform,background-color,border-color,color,box-shadow] hover:shadow-sm active:scale-[0.97]",
          hasActive
            ? "border-accent/35 bg-surface/90 text-accent hover:bg-accent/10"
            : "border-border bg-surface/90 text-muted hover:border-border-strong hover:text-text",
        )}
      >
        {activeItem ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        ) : (
          <ListChecks
            className={cn("h-3.5 w-3.5 shrink-0", !hasActive && "text-success")}
          />
        )}
        <span className="hidden @[1180px]:inline text-text">{t("chat.todoTitle")}</span>
        <span className="tabular-nums">
          {completedCount}/{total}
        </span>
        <ChevronRight className="h-3 w-3 shrink-0 opacity-70" />
      </button>
    );
  }

  return (
    <dialog
      ref={drawerRef}
      id={drawerId}
      aria-label={t("chat.todoTitle")}
      className="ovo-drawer"
      onClick={(event) => {
        if (sheetRef.current && !sheetRef.current.contains(event.target as Node)) {
          closeSlideDrawer();
        }
      }}
      onCancel={(event) => {
        if (event.cancelable) {
          event.preventDefault();
          closeSlideDrawer();
        }
      }}
    >
      <div ref={scrollerRef} className="ovo-drawer-scroller">
        <aside ref={sheetRef} className="ovo-drawer-sheet">
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-4 py-3">
            {activeItem ? (
              <Loader2 className="h-4 w-4 shrink-0 animate-spin text-accent" />
            ) : (
              <ListChecks
                className={cn(
                  "h-4 w-4 shrink-0",
                  hasActive ? "text-accent" : "text-success",
                )}
              />
            )}
            <span className="truncate text-sm font-semibold text-text">
              {t("chat.todoTitle")}
            </span>
            <span className="shrink-0 rounded-full bg-surface2 px-2 py-0.5 text-[10px] font-medium text-muted tabular-nums">
              {counterLabel}
            </span>
            <button
              type="button"
              autoFocus
              onClick={closeSlideDrawer}
              aria-label={t("common.close")}
              className="ml-auto flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface2 hover:text-text active:scale-95"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          <TodoListBody
            todos={todos}
            hasActive={hasActive}
            progressPct={progressPct}
            listClassName="p-3 space-y-1.5"
          />
        </aside>
      </div>
    </dialog>
  );
}
