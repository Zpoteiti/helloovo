import { useState } from "react";
import {
  CheckCircle2,
  ChevronDown,
  CircleAlert,
  CircleStop,
  Clock,
  Loader2,
  Wrench,
} from "lucide-react";
import { useI18n } from "../lib/i18n";
import type { ToolCallRecord } from "../lib/types";
import { cn } from "./ui";

function traceStatus(item: ToolCallRecord): "running" | "ok" | "error" | "waiting" | "interrupted" {
  if (item.status === "running") return "running";
  if (item.status === "pending_approval") return "waiting";
  if (item.status === "interrupted") return "interrupted";
  if (item.status === "error" || item.ok === false) return "error";
  if (item.status === "ok" || item.ok === true) return "ok";
  return "running";
}

function StatusIcon({ status }: { status: ReturnType<typeof traceStatus> }) {
  if (status === "running") return <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />;
  if (status === "ok") return <CheckCircle2 className="h-3.5 w-3.5 text-success" />;
  if (status === "waiting") return <Clock className="h-3.5 w-3.5 text-warning" />;
  if (status === "interrupted") return <CircleStop className="h-3.5 w-3.5 text-warning" />;
  return <CircleAlert className="h-3.5 w-3.5 text-danger" />;
}

function safeArgs(args: unknown): string {
  if (args == null) return "";
  try {
    const text = typeof args === "string" ? args : JSON.stringify(args, null, 2);
    return text.length > 1600 ? `${text.slice(0, 1600)}\n…` : text;
  } catch {
    return String(args);
  }
}

function formatSummary(toolName: string, summary: string): string {
  if (toolName !== "exec") return summary;
  try {
    const parsed = JSON.parse(summary) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return summary;
    if ("stdout" in parsed || "stderr" in parsed || "exitCode" in parsed) {
      const sections: string[] = [];
      if (typeof parsed.exitCode === "number") {
        sections.push(
          `exitCode: ${parsed.exitCode}${parsed.timedOut ? " (timed out)" : ""}`,
        );
      }
      if (typeof parsed.stdout === "string" && parsed.stdout.length > 0) {
        sections.push(parsed.stdout.replace(/\n$/, ""));
      }
      if (typeof parsed.stderr === "string" && parsed.stderr.length > 0) {
        sections.push(`[stderr]\n${parsed.stderr.replace(/\n$/, "")}`);
      }
      return sections.length > 0 ? sections.join("\n\n") : summary;
    }
  } catch {
    // Non-JSON or truncated output falls back to raw summary text.
  }
  return summary;
}

function TraceRow({ item }: { item: ToolCallRecord }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const status = traceStatus(item);
  const argsText = safeArgs(item.args);
  const hasDetails = Boolean(argsText || item.summary);
  return (
    <div className="rounded-lg border border-border/80 bg-surface/60">
      <button
        type="button"
        onClick={() => hasDetails && setOpen((prev) => !prev)}
        className={cn(
          "flex w-full items-center gap-2.5 px-3 py-2 text-left text-xs",
          hasDetails && "cursor-pointer hover:bg-surface2/60",
        )}
      >
        <StatusIcon status={status} />
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-text">
          {item.toolName}
        </span>
        {item.targetDevice ? (
          <span className="hidden shrink-0 rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted sm:inline">
            {item.targetDevice}
          </span>
        ) : null}
        {item.durationMs != null ? (
          <span className="shrink-0 text-[11px] text-faint">{Math.round(item.durationMs)} ms</span>
        ) : null}
        {status === "waiting" ? (
          <span className="shrink-0 text-[11px] text-warning">{t("chat.approvalWaiting")}</span>
        ) : null}
        {hasDetails ? (
          <ChevronDown
            className={cn("h-3.5 w-3.5 shrink-0 text-faint transition-transform", open && "rotate-180")}
          />
        ) : null}
      </button>
      {open ? (
        <div className="space-y-2 border-t border-border/70 px-3 py-2.5">
          {argsText ? (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold tracking-wider text-faint uppercase">
                {t("chat.toolCallArgs")}
              </p>
              <pre className="max-h-48 overflow-auto rounded-md bg-bg/70 p-2 font-mono text-[11px] leading-relaxed text-muted">
                {argsText}
              </pre>
            </div>
          ) : null}
          {item.summary ? (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold tracking-wider text-faint uppercase">
                {t("chat.toolCallResponse")}
              </p>
              <pre className="max-h-56 overflow-auto rounded-md bg-bg/70 p-2 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted">
                {formatSummary(item.toolName, item.summary)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function WorkTraceCard({
  items,
  failed,
  running,
}: {
  items: ToolCallRecord[];
  failed?: boolean;
  running?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!items || items.length === 0) return null;
  const hasError = failed || items.some((item) => traceStatus(item) === "error");
  const hasWaiting = items.some((item) => traceStatus(item) === "waiting");
  const hasRunning = running || items.some((item) => traceStatus(item) === "running");
  const activeTool = items.find((item) => traceStatus(item) === "running");
  const errorCount = items.filter((item) => traceStatus(item) === "error").length;
  const showFailed = !hasRunning && !hasWaiting && hasError;
  return (
    <div
      className={cn(
        "mb-3 overflow-hidden rounded-xl border bg-surface/70",
        showFailed ? "border-danger/30" : "border-border",
      )}
    >
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left text-xs transition-colors hover:bg-surface2/50"
        aria-expanded={open}
      >
        <Wrench className={cn("h-3.5 w-3.5", showFailed ? "text-danger" : "text-accent")} />
        <span className="font-medium text-text">
          {showFailed ? t("chat.workTraceFailed") : t("chat.workTrace")}
        </span>
        <span className="rounded-full bg-surface2 px-2 py-0.5 text-[10px] text-muted">
          {items.length} {t("chat.toolCalls")}
        </span>
        {hasRunning ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-accent">
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
            <span className="truncate font-mono">
              {activeTool ? activeTool.toolName : t("chat.workTraceRunning")}
            </span>
          </span>
        ) : hasWaiting ? (
          <span className="inline-flex min-w-0 items-center gap-1 text-[11px] text-warning">
            <Clock className="h-3 w-3 shrink-0" />
            <span className="truncate">{t("chat.approvalWaiting")}</span>
          </span>
        ) : null}
        {errorCount > 0 ? (
          <span className="text-[11px] text-danger">{errorCount}</span>
        ) : null}
        <ChevronDown
          className={cn("ml-auto h-3.5 w-3.5 text-faint transition-transform", open && "rotate-180")}
        />
      </button>
      {open ? (
        <div className="space-y-1.5 border-t border-border/70 p-2.5">
          {items.map((item, index) => (
            <TraceRow key={item.toolCallId || `${item.toolName}-${index}`} item={item} />
          ))}
        </div>
      ) : null}
    </div>
  );
}
