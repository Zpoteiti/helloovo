import { useCallback, useEffect, useRef, useState } from "react";
import { streamRun } from "../../lib/sse";
import type {
  MessageError,
  PendingApproval,
  RunStreamEvent,
  ToolCallRecord,
} from "../../lib/types";

export interface LiveRun {
  runId: string;
  content: string;
  thinking: string;
  toolCalls: ToolCallRecord[];
  error: MessageError | null;
  failed: boolean;
  status: string;
  startedAt: string;
  thinkingActive: boolean;
}

interface RunStreamOptions {
  onApprovalRequired?: (approval: PendingApproval) => void;
  onApprovalResolved?: (approvalId: string) => void;
  onUsage?: (usage: { used: number; limit: number | null }) => void;
  onDone?: (runId: string, status: string, finalLive: LiveRun) => void;
}

export function useRunStream(options: RunStreamOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [live, setLiveState] = useState<LiveRun | null>(null);
  const [streaming, setStreaming] = useState(false);
  const liveRef = useRef<LiveRun | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const setLive = useCallback((next: LiveRun | null) => {
    liveRef.current = next;
    setLiveState(next);
  }, []);

  const updateLive = useCallback(
    (updater: (prev: LiveRun) => LiveRun) => {
      const prev = liveRef.current;
      if (!prev) return;
      const next = updater(prev);
      liveRef.current = next;
      setLiveState(next);
    },
    [],
  );

  const handleEvent = useCallback(
    (event: RunStreamEvent) => {
      if (typeof event.seq === "number") {
        seqRef.current = Math.max(seqRef.current, event.seq);
      }
      switch (event.type) {
        case "step_start":
          updateLive((prev) => ({ ...prev, thinkingActive: true }));
          break;
        case "reasoning_delta":
          updateLive((prev) => ({
            ...prev,
            thinking: prev.thinking + event.text,
            thinkingActive: true,
          }));
          break;
        case "text_delta":
          updateLive((prev) => ({
            ...prev,
            content: prev.content + event.text,
            thinkingActive: false,
          }));
          break;
        case "tool_call":
          updateLive((prev) => ({
            ...prev,
            thinkingActive: false,
            toolCalls: [
              ...prev.toolCalls.filter((item) => item.toolCallId !== event.toolCallId),
              {
                toolCallId: event.toolCallId,
                toolName: event.toolName,
                targetDevice: event.targetDevice,
                args: event.args,
                status: "running",
              },
            ],
          }));
          break;
        case "tool_result":
          updateLive((prev) => {
            const exists = prev.toolCalls.some((item) => item.toolCallId === event.toolCallId);
            const updated: ToolCallRecord = {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              ok: event.ok,
              durationMs: event.durationMs,
              summary: event.summary,
              status: event.ok ? "ok" : "error",
              ...(event.images && event.images.length > 0 ? { images: event.images } : {}),
            };
            return {
              ...prev,
              toolCalls: exists
                ? prev.toolCalls.map((item) =>
                    item.toolCallId === event.toolCallId ? { ...item, ...updated } : item,
                  )
                : [...prev.toolCalls, updated],
            };
          });
          break;
        case "approval_required": {
          updateLive((prev) => {
            const exists = prev.toolCalls.some((item) => item.toolCallId === event.toolCallId);
            const updated: ToolCallRecord = {
              toolCallId: event.toolCallId,
              toolName: event.toolName,
              targetDevice: event.targetDevice,
              args: event.argsSummary,
              status: "pending_approval",
            };
            return {
              ...prev,
              thinkingActive: false,
              toolCalls: exists
                ? prev.toolCalls.map((item) =>
                    item.toolCallId === event.toolCallId
                      ? { ...item, status: "pending_approval", toolName: event.toolName }
                      : item,
                  )
                : [...prev.toolCalls, updated],
            };
          });
          optionsRef.current.onApprovalRequired?.({
            id: event.approvalId,
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            targetDevice: event.targetDevice,
            argsSummary: event.argsSummary,
            requiredApproverUserId: event.requiredApproverUserId,
            expiresAt: event.expiresAt,
            status: "pending",
            createdAt: new Date().toISOString(),
          });
          break;
        }
        case "approval_resolved":
          optionsRef.current.onApprovalResolved?.(event.approvalId);
          updateLive((prev) => ({
            ...prev,
            toolCalls: prev.toolCalls.map((item) =>
              item.status === "pending_approval"
                ? { ...item, status: event.status === "approved" ? "running" : "error" }
                : item,
            ),
          }));
          break;
        case "usage":
          optionsRef.current.onUsage?.({
            used: event.inputTokens + event.outputTokens,
            limit: event.contextLimit ?? null,
          });
          break;
        case "error":
          updateLive((prev) => ({
            ...prev,
            error: { code: event.code, message: event.message },
            failed: true,
            thinkingActive: false,
          }));
          break;
        case "done": {
          updateLive((prev) => ({
            ...prev,
            status: event.status,
            thinkingActive: false,
          }));
          setStreaming(false);
          const finalLive = liveRef.current;
          if (finalLive) optionsRef.current.onDone?.(event.runId, event.status, finalLive);
          break;
        }
        default:
          break;
      }
    },
    [updateLive],
  );

  const start = useCallback(
    (runId: string, afterSeq = 0) => {
      abortRef.current?.abort();
      const controller = new AbortController();
      abortRef.current = controller;
      seqRef.current = afterSeq;
      const initial: LiveRun = {
        runId,
        content: "",
        thinking: "",
        toolCalls: [],
        error: null,
        failed: false,
        status: "running",
        startedAt: new Date().toISOString(),
        thinkingActive: true,
      };
      liveRef.current = initial;
      setLiveState(initial);
      setStreaming(true);
      void streamRun(runId, afterSeq, handleEvent, controller.signal)
        .then(() => {
          if (!controller.signal.aborted) {
            setStreaming(false);
          }
        })
        .catch((error: unknown) => {
          if (controller.signal.aborted) return;
          updateLive((prev) => ({
            ...prev,
            failed: true,
            thinkingActive: false,
            error: {
              code: "stream_error",
              message: error instanceof Error ? error.message : "Stream disconnected",
            },
          }));
          setStreaming(false);
        });
    },
    [handleEvent, updateLive],
  );

  const stop = useCallback(() => {
    abortRef.current?.abort();
    setStreaming(false);
    updateLive((prev) => ({
      ...prev,
      thinkingActive: false,
      status: prev.status === "running" ? "cancelled" : prev.status,
    }));
  }, [updateLive]);

  const clear = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    liveRef.current = null;
    setLiveState(null);
    setStreaming(false);
  }, []);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  return { live, streaming, setLive, start, stop, clear };
}
