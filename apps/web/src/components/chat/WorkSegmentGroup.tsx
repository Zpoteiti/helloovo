import { useState } from "react";
import {
  Brain,
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  CircleStop,
  Clock,
  Loader2,
} from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { ToolCallRecord } from "../../lib/types";
import { cn } from "../ui";

export interface WorkStep {
  key: string;
  thinking: string;
  toolCalls: ToolCallRecord[];
  startedAt?: string | null;
}

export type MessageSegment =
  | {
      kind: "work";
      key: string;
      steps: WorkStep[];
    }
  | {
      kind: "text";
      key: string;
      content: string;
    }
  | {
      kind: "ask_question";
      key: string;
      call: ToolCallRecord;
    }
  | {
      kind: "images";
      key: string;
      images: NonNullable<ToolCallRecord["images"]>;
    };

function traceStatus(
  item: ToolCallRecord,
): "running" | "ok" | "error" | "waiting" | "interrupted" {
  if (item.status === "running") return "running";
  if (item.status === "pending_approval") return "waiting";
  if (item.status === "interrupted") return "interrupted";
  if (item.status === "error" || item.ok === false) return "error";
  if (item.status === "ok" || item.ok === true) return "ok";
  return "running";
}

function StatusIcon({ status }: { status: ReturnType<typeof traceStatus> }) {
  if (status === "running") return <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />;
  if (status === "ok") return <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" />;
  if (status === "waiting") return <Clock className="h-3.5 w-3.5 shrink-0 text-warning" />;
  if (status === "interrupted") return <CircleStop className="h-3.5 w-3.5 shrink-0 text-warning" />;
  return <CircleAlert className="h-3.5 w-3.5 shrink-0 text-danger" />;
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

export function formatToolSummary(toolName: string, summary: string): string {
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

const PREVIEW_ARG_KEYS = [
  "command",
  "cmd",
  "file_path",
  "path",
  "pattern",
  "query",
  "url",
  "prompt",
] as const;

export function extractToolPreview(item: ToolCallRecord): string {
  const args = item.args;
  if (!args || typeof args !== "object") return "";
  const rec = args as Record<string, unknown>;
  for (const key of PREVIEW_ARG_KEYS) {
    const val = rec[key];
    if (typeof val === "string") {
      const singleLine = val.replace(/\s+/g, " ").trim();
      if (singleLine) {
        return singleLine.length > 96 ? `${singleLine.slice(0, 96)}…` : singleLine;
      }
    }
  }
  return "";
}

function firstLinePreview(text: string): string {
  const line = text.replace(/\s+/g, " ").trim();
  if (!line) return "";
  return line.length > 88 ? `${line.slice(0, 88)}…` : line;
}

function formatCompactMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) {
    const secs = ms / 1000;
    return secs >= 10 ? `${Math.round(secs)}s` : `${secs.toFixed(1)}s`;
  }
  const totalSec = Math.round(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function workDurationMs(steps: readonly WorkStep[]): number | null {
  let toolSum = 0;
  let hasToolDur = false;
  for (const step of steps) {
    for (const call of step.toolCalls) {
      if (typeof call.durationMs === "number" && Number.isFinite(call.durationMs) && call.durationMs > 0) {
        toolSum += call.durationMs;
        hasToolDur = true;
      }
    }
  }
  if (hasToolDur) return toolSum;
  if (steps.length >= 2) {
    const first = steps[0]?.startedAt ? Date.parse(steps[0].startedAt) : NaN;
    const last = steps[steps.length - 1]?.startedAt
      ? Date.parse(steps[steps.length - 1]!.startedAt!)
      : NaN;
    if (Number.isFinite(first) && Number.isFinite(last) && last > first) {
      return last - first;
    }
  }
  return null;
}

function ThoughtDisclosure({
  content,
  active,
}: {
  content: string;
  active?: boolean;
}) {
  const { t } = useI18n();
  const preview = firstLinePreview(content);
  return (
    <details className="ovo-disclosure">
      <summary className="flex cursor-pointer items-center gap-1.5 rounded-md py-1 text-xs text-muted select-none transition-colors hover:text-text focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none">
        <ChevronRight className="ovo-chev h-3.5 w-3.5 shrink-0 text-faint" />
        <Brain
          className={cn(
            "h-3.5 w-3.5 shrink-0",
            active ? "animate-pulse-dot text-accent" : "text-faint",
          )}
        />
        <span className="shrink-0 font-medium">
          {active ? t("chat.thinking") : t("chat.thought")}
        </span>
        <span className="min-w-0 flex-1 truncate opacity-75">
          {preview || t("chat.workedNoPreview")}
        </span>
      </summary>
      <div
        className={cn(
          "mt-1 ml-5 max-h-64 overflow-y-auto border-l-2 border-border py-1 pl-3 font-serif text-xs leading-relaxed whitespace-pre-wrap text-muted",
          active && "stream-caret",
        )}
      >
        {content}
      </div>
    </details>
  );
}

function ToolDisclosure({ item }: { item: ToolCallRecord }) {
  const { t } = useI18n();
  const status = traceStatus(item);
  const argsText = safeArgs(item.args);
  const preview = extractToolPreview(item);
  const durationLabel =
    item.durationMs != null ? formatCompactMs(item.durationMs) : "";
  const isError = status === "error";

  return (
    <details className="ovo-disclosure">
      <summary
        className={cn(
          "flex cursor-pointer items-center gap-2 rounded-lg border bg-surface px-2.5 py-1.5 text-xs select-none transition-colors hover:bg-surface2/60 focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none",
          isError ? "border-danger/35" : "border-border",
        )}
      >
        <ChevronRight className="ovo-chev h-3.5 w-3.5 shrink-0 text-faint" />
        <StatusIcon status={status} />
        <span className="shrink-0 font-mono text-[12px] font-medium text-text">
          {item.toolName}
        </span>
        {preview ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">
            {preview}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {item.targetDevice ? (
          <span className="hidden shrink-0 rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-muted sm:inline">
            {item.targetDevice}
          </span>
        ) : null}
        {status === "waiting" ? (
          <span className="shrink-0 text-[11px] text-warning">
            {t("chat.approvalWaiting")}
          </span>
        ) : durationLabel ? (
          <span
            className={cn(
              "shrink-0 font-mono text-[11px] tabular-nums",
              isError ? "text-danger" : "text-faint",
            )}
          >
            {durationLabel}
          </span>
        ) : null}
      </summary>
      {argsText || item.summary ? (
        <div
          className={cn(
            "mt-1.5 space-y-2 rounded-lg border bg-surface2/70 p-2.5",
            isError ? "border-danger/30" : "border-border",
          )}
        >
          {argsText ? (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold tracking-wider text-faint uppercase">
                {t("chat.toolCallArgs")}
              </p>
              <pre className="max-h-48 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-muted">
                {argsText}
              </pre>
            </div>
          ) : null}
          {item.summary ? (
            <div className="space-y-1">
              <p className="text-[10px] font-semibold tracking-wider text-faint uppercase">
                {t("chat.toolCallResponse")}
              </p>
              <pre
                className={cn(
                  "max-h-56 overflow-auto font-mono text-[11px] leading-relaxed whitespace-pre-wrap",
                  isError ? "text-danger" : "text-muted",
                )}
              >
                {formatToolSummary(item.toolName, item.summary)}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </details>
  );
}

export function WorkSegmentGroup({
  steps,
  running = false,
  thinkingActive = false,
}: {
  steps: WorkStep[];
  running?: boolean;
  thinkingActive?: boolean;
}) {
  const { t } = useI18n();
  // Quiet & collapsed by default even while streaming; stays open once user clicks.
  const [open, setOpen] = useState(false);

  const allCalls = steps.flatMap((step) => step.toolCalls);
  const hasAnyReasoning = steps.some((step) => step.thinking.trim().length > 0);
  if (allCalls.length === 0 && !hasAnyReasoning) return null;

  const errorCount = allCalls.filter((item) => traceStatus(item) === "error").length;
  const hasWaiting = allCalls.some((item) => traceStatus(item) === "waiting");
  const activeTool = [...allCalls].reverse().find((item) => traceStatus(item) === "running");
  const hasRunning = running || Boolean(activeTool);
  const durMs = workDurationMs(steps);
  const durLabel = durMs != null ? formatCompactMs(durMs) : "";

  const labelParts: string[] = [];
  if (hasRunning) {
    if (activeTool) {
      labelParts.push(t("chat.workedRunningTool", { tool: activeTool.toolName }));
    } else if (thinkingActive || hasAnyReasoning) {
      labelParts.push(t("chat.thinking"));
    } else {
      labelParts.push(t("chat.workTraceRunning"));
    }
    if (allCalls.length > 0 && !activeTool) {
      labelParts.push(
        allCalls.length === 1
          ? t("chat.workedToolOne")
          : t("chat.workedTools", { count: allCalls.length }),
      );
    }
  } else {
    if (durLabel) {
      labelParts.push(t("chat.workedDuration", { duration: durLabel }));
    } else if (hasAnyReasoning) {
      labelParts.push(t("chat.thought"));
    }
    if (steps.length > 1) {
      labelParts.push(t("chat.workedSteps", { count: steps.length }));
    } else if (hasAnyReasoning && durLabel && allCalls.length > 0) {
      labelParts.push(t("chat.workedThinking"));
    }
    if (allCalls.length > 0) {
      labelParts.push(
        allCalls.length === 1
          ? t("chat.workedToolOne")
          : t("chat.workedTools", { count: allCalls.length }),
      );
    }
  }

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="ovo-disclosure"
    >
      <summary
        className={cn(
          "inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-md py-0.5 text-xs select-none transition-colors hover:text-text focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:outline-none",
          hasRunning ? "text-accent" : "text-muted",
        )}
      >
        {hasRunning ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
        ) : null}
        <span className="truncate">{labelParts.join(" · ")}</span>
        {hasWaiting ? (
          <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
            {t("chat.approvalWaiting")}
          </span>
        ) : null}
        {errorCount > 0 ? (
          <span className="shrink-0 rounded bg-warning/15 px-1.5 py-0.5 text-[10px] font-medium text-warning">
            {t("chat.workedFailedCount", { count: errorCount })}
          </span>
        ) : null}
        <ChevronRight className="ovo-chev h-3.5 w-3.5 shrink-0 opacity-75" />
      </summary>

      <div
        className={cn(
          "mt-2 ml-1.5 space-y-2 border-l pb-1 pl-3.5",
          hasRunning ? "border-accent/45" : "border-border",
        )}
      >
        {steps.map((step, sIdx) => {
          const isLastStep = sIdx === steps.length - 1;
          const stepThinkingActive = Boolean(
            hasRunning && thinkingActive && isLastStep && step.toolCalls.length === 0,
          );
          const hasReasoning = step.thinking.trim().length > 0;
          if (!hasReasoning && step.toolCalls.length === 0) return null;
          return (
            <div key={step.key} className="space-y-2">
              {hasReasoning ? (
                <ThoughtDisclosure content={step.thinking} active={stepThinkingActive} />
              ) : null}
              {step.toolCalls.map((call, cIdx) => (
                <ToolDisclosure
                  key={call.toolCallId || `${call.toolName}-${cIdx}`}
                  item={call}
                />
              ))}
            </div>
          );
        })}
      </div>
    </details>
  );
}
