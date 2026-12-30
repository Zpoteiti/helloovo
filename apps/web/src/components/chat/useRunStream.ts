import { useCallback, useEffect, useRef, useState } from "react";
import { followRun } from "../../lib/sse";
import type {
  AskQuestionPrompt,
  AskQuestionRequestedEvent,
  AskQuestionResolvedEvent,
  PendingApproval,
  PendingQuestion,
  RunStreamEvent,
} from "../../lib/types";
import {
  applyLiveRunEvent,
  createInitialLiveRun,
  type LiveRunState,
} from "./messageSegments";

type IncomingRunEvent =
  | RunStreamEvent
  | AskQuestionRequestedEvent
  | AskQuestionResolvedEvent;

export type LiveRun = LiveRunState;

interface RunStreamOptions {
  onApprovalRequired?: (approval: PendingApproval) => void;
  onApprovalResolved?: (approvalId: string) => void;
  onAskQuestionRequested?: (question: PendingQuestion) => void;
  onAskQuestionResolved?: (event: AskQuestionResolvedEvent) => void;
  onUsage?: (usage: { used: number; limit: number | null }) => void;
  onDone?: (runId: string, status: string, finalLive: LiveRun) => void;
  onDisconnect?: (runId: string) => void;
}

export function useRunStream(options: RunStreamOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const [live, setLiveState] = useState<LiveRun | null>(null);
  const [streaming, setStreaming] = useState(false);
  const liveRef = useRef<LiveRun | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const questionMetaRef = useRef(
    new Map<string, { toolCallId: string; questions: AskQuestionPrompt[] }>(),
  );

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
      const incoming = event as IncomingRunEvent;
      switch (incoming.type) {
        case "step_start":
        case "reasoning_delta":
        case "text_delta":
        case "tool_call":
        case "tool_result":
        case "error":
          updateLive((prev) => applyLiveRunEvent(prev, incoming));
          break;
        case "approval_required":
          updateLive((prev) => applyLiveRunEvent(prev, incoming));
          optionsRef.current.onApprovalRequired?.({
            id: incoming.approvalId,
            toolCallId: incoming.toolCallId,
            toolName: incoming.toolName,
            targetDevice: incoming.targetDevice,
            argsSummary: incoming.argsSummary,
            requiredApproverUserId: incoming.requiredApproverUserId,
            expiresAt: incoming.expiresAt,
            status: "pending",
            createdAt: new Date().toISOString(),
          });
          break;
        case "approval_resolved":
          optionsRef.current.onApprovalResolved?.(incoming.approvalId);
          updateLive((prev) => applyLiveRunEvent(prev, incoming));
          break;
        case "ask_question_requested":
          questionMetaRef.current.set(incoming.questionId, {
            toolCallId: incoming.toolCallId,
            questions: incoming.questions,
          });
          updateLive((prev) => applyLiveRunEvent(prev, incoming));
          optionsRef.current.onAskQuestionRequested?.({
            questionId: incoming.questionId,
            conversationId: incoming.conversationId,
            toolCallId: incoming.toolCallId,
            questions: incoming.questions,
            requiredUserId: incoming.requiredUserId,
            expiresAt: incoming.expiresAt,
          });
          break;
        case "ask_question_resolved": {
          const meta = questionMetaRef.current.get(incoming.questionId);
          optionsRef.current.onAskQuestionResolved?.(incoming);
          updateLive((prev) => applyLiveRunEvent(prev, incoming, meta));
          break;
        }
        case "usage":
          optionsRef.current.onUsage?.({
            used: incoming.inputTokens + incoming.outputTokens,
            limit: incoming.contextLimit ?? null,
          });
          break;
        case "done": {
          updateLive((prev) => applyLiveRunEvent(prev, incoming));
          setStreaming(false);
          const finalLive = liveRef.current;
          if (finalLive) optionsRef.current.onDone?.(incoming.runId, incoming.status, finalLive);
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
      questionMetaRef.current.clear();
      const controller = new AbortController();
      abortRef.current = controller;
      const initial = createInitialLiveRun(runId);
      liveRef.current = initial;
      setLiveState(initial);
      setStreaming(true);
      void followRun(runId, afterSeq, handleEvent, controller.signal).then(() => {
        if (!controller.signal.aborted) setStreaming(false);
      }).catch((error) => {
        if (controller.signal.aborted) return;
        setStreaming(false);
        optionsRef.current.onDisconnect?.(runId);
        updateLive((prev) => prev.status !== "running" ? prev : {
          ...prev,
          failed: true,
          thinkingActive: false,
          error: {
            code: "stream_error",
            message: error instanceof Error ? error.message : "Stream disconnected",
          },
        });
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
    questionMetaRef.current.clear();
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
