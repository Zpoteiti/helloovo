import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import type { VoiceCallRecord } from "../types";
import { connectGeminiLiveWs } from "./gemini-live-ws";
import { connectOpenAiWebRtc } from "./openai-webrtc";
import type {
  StartVoiceParams,
  UseVoiceCallOptions,
  UseVoiceCallState,
  VoiceActiveTask,
  VoiceCallStatus,
  VoiceTaskEntry,
  VoiceTaskNotice,
  VoiceTransport,
} from "./types";

const NOTICE_POLL_INTERVAL_MS = 3_000;
const END_CALL_GOODBYE_DELAY_MS = 2_500;

function sendKeepaliveJson(url: string, body: Record<string, unknown>): void {
  try {
    void fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      keepalive: true,
      credentials: "include",
    }).catch(() => {});
  } catch {
    // Best-effort unload flush.
  }
}

function sendEndCallKeepalive(callId: string): void {
  sendKeepaliveJson(`/api/voice/calls/${encodeURIComponent(callId)}/end`, {
    status: "ended",
  });
}

function sendTurnsKeepalive(
  callId: string,
  turns: Array<{ role: "user" | "assistant"; text: string }>,
): void {
  if (turns.length === 0) return;
  sendKeepaliveJson(`/api/voice/calls/${encodeURIComponent(callId)}/turns`, {
    turns,
  });
}

function mergeTaskEntries(
  activeTasks: VoiceActiveTask[],
  completedNotices: VoiceTaskNotice[],
  previous: VoiceTaskEntry[],
): VoiceTaskEntry[] {
  const byId = new Map<string, VoiceTaskEntry>();
  for (const item of previous) {
    if (item.status !== "running") {
      byId.set(item.id, item);
    }
  }
  for (const notice of completedNotices) {
    byId.set(notice.taskId, {
      id: notice.taskId,
      role: notice.role,
      label: notice.summary,
      modelId: null,
      status: notice.status,
      startedAt: byId.get(notice.taskId)?.startedAt ?? null,
      summary: notice.summary,
      needsApproval: notice.needsApproval,
    });
  }
  for (const task of activeTasks) {
    byId.set(task.id, {
      id: task.id,
      role: task.role,
      label: task.label,
      modelId: task.modelId,
      status: task.status,
      startedAt: task.startedAt,
    });
  }
  return Array.from(byId.values());
}

export function useVoiceCall({
  conversationId,
  onMessagesUpdated,
}: UseVoiceCallOptions): UseVoiceCallState {
  const [status, setStatus] = useState<VoiceCallStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [activeCall, setActiveCall] = useState<VoiceCallRecord | null>(null);
  const [muted, setMuted] = useState(false);
  const [userCaption, setUserCaption] = useState("");
  const [assistantCaption, setAssistantCaption] = useState("");
  const [tasks, setTasks] = useState<VoiceTaskEntry[]>([]);
  const [durationSeconds, setDurationSeconds] = useState(0);

  const statusRef = useRef<VoiceCallStatus>("idle");
  const activeCallRef = useRef<VoiceCallRecord | null>(null);
  const transportRef = useRef<VoiceTransport | null>(null);
  const onMessagesUpdatedRef = useRef(onMessagesUpdated);
  const pendingUserTurnsRef = useRef<Array<{ role: "user" | "assistant"; text: string }>>([]);
  const pendingAssistantTextRef = useRef("");
  const flushChainRef = useRef<Promise<void>>(Promise.resolve());
  const noticeTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const durationTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const endCallTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollingRef = useRef(false);
  const startedAtMsRef = useRef<number | null>(null);
  const endingRef = useRef(false);
  const sessionSeqRef = useRef(0);
  const unmountedRef = useRef(false);

  onMessagesUpdatedRef.current = onMessagesUpdated;

  const updateStatus = useCallback((next: VoiceCallStatus) => {
    statusRef.current = next;
    setStatus(next);
  }, []);

  const clearTimers = useCallback(() => {
    if (noticeTimerRef.current) {
      clearInterval(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
    if (durationTimerRef.current) {
      clearInterval(durationTimerRef.current);
      durationTimerRef.current = null;
    }
    if (endCallTimeoutRef.current) {
      clearTimeout(endCallTimeoutRef.current);
      endCallTimeoutRef.current = null;
    }
  }, []);

  const enqueueTurns = useCallback(
    (turns: Array<{ role: "user" | "assistant"; text: string }>): Promise<void> => {
      const nonEmpty = turns
        .map((turn) => ({ role: turn.role, text: turn.text.trim() }))
        .filter((turn) => turn.text.length > 0);
      if (nonEmpty.length === 0) return flushChainRef.current;

      pendingUserTurnsRef.current.push(...nonEmpty);
      flushChainRef.current = flushChainRef.current
        .then(async () => {
          const callId = activeCallRef.current?.id;
          const batch = pendingUserTurnsRef.current.splice(0);
          if (!callId || batch.length === 0) return;
          try {
            await api.appendVoiceTurns(callId, batch);
            onMessagesUpdatedRef.current?.();
          } catch {
            // Keep UI alive if transcript persistence transiently fails.
          }
        })
        .catch(() => {});
      return flushChainRef.current;
    },
    [],
  );

  const finalizeCall = useCallback(
    async (endStatus: "ended" | "failed", nextStatus?: VoiceCallStatus, nextError?: string | null) => {
      if (endingRef.current) return;
      endingRef.current = true;
      sessionSeqRef.current += 1;
      clearTimers();

      const remainingAssistant = pendingAssistantTextRef.current.trim();
      pendingAssistantTextRef.current = "";
      if (remainingAssistant) {
        await enqueueTurns([{ role: "assistant", text: remainingAssistant }]);
      } else {
        await flushChainRef.current;
      }

      const transport = transportRef.current;
      transportRef.current = null;
      transport?.close();

      const call = activeCallRef.current;
      activeCallRef.current = null;
      startedAtMsRef.current = null;
      if (!unmountedRef.current) {
        setUserCaption("");
        setAssistantCaption("");
        setMuted(false);
      }

      if (call) {
        try {
          const { call: updated } = await api.endVoiceCall(call.id, endStatus);
          if (!unmountedRef.current) {
            setActiveCall(updated);
          }
        } catch {
          // Best-effort server call closure.
        }
        onMessagesUpdatedRef.current?.();
      }

      if (!unmountedRef.current) {
        if (nextError !== undefined) {
          setError(nextError);
        }
        updateStatus(nextStatus ?? (endStatus === "failed" ? "error" : "idle"));
      }
      endingRef.current = false;
    },
    [clearTimers, enqueueTurns, updateStatus],
  );

  const stop = useCallback(async () => {
    if (statusRef.current === "idle") return;
    updateStatus("ending");
    await finalizeCall("ended", "idle", null);
  }, [finalizeCall, updateStatus]);

  const pollNotices = useCallback(async () => {
    const call = activeCallRef.current;
    if (!call || statusRef.current !== "active" || pollingRef.current) return;
    pollingRef.current = true;
    try {
      const { notices, activeTasks } = await api.getVoiceCallNotices(call.id);
      setTasks((prev) => mergeTaskEntries(activeTasks, notices, prev));
      if (notices.length > 0) {
        onMessagesUpdatedRef.current?.();
        const combined = notices
          .map((notice) => {
            const approvalHint = notice.needsApproval
              ? " (needs user approval in chat)"
              : "";
            return `Task (${notice.role}) ${notice.status}: ${notice.summary}${approvalHint}`;
          })
          .join("\n");
        transportRef.current?.injectNotice(combined);
      }
    } catch {
      // Ignore transient poll errors while call continues.
    } finally {
      pollingRef.current = false;
    }
  }, []);

  const start = useCallback(
    async (params: StartVoiceParams) => {
      if (!conversationId) {
        setError("No active conversation");
        updateStatus("error");
        return;
      }
      if (statusRef.current === "connecting" || statusRef.current === "active") {
        return;
      }

      const mySeq = ++sessionSeqRef.current;
      endingRef.current = false;
      clearTimers();
      pendingUserTurnsRef.current = [];
      pendingAssistantTextRef.current = "";
      flushChainRef.current = Promise.resolve();
      setError(null);
      setUserCaption("");
      setAssistantCaption("");
      setTasks([]);
      setDurationSeconds(0);
      setMuted(false);
      updateStatus("connecting");

      let createdCallId: string | null = null;
      try {
        const started = await api.startVoiceCall({
          conversationId,
          credentialId: params.credentialId,
          modelId: params.modelId,
          voice: params.voice,
          permissionMode: params.permissionMode,
        });
        createdCallId = started.call.id;
        if (unmountedRef.current || sessionSeqRef.current !== mySeq) {
          void api.endVoiceCall(started.call.id, "ended").catch(() => {});
          return;
        }
        activeCallRef.current = started.call;
        setActiveCall(started.call);

        const callbacks = {
          onUserTranscriptDelta: (text: string) => {
            if (unmountedRef.current || sessionSeqRef.current !== mySeq) return;
            setUserCaption(text);
          },
          onUserTranscriptDone: (text: string) => {
            if (unmountedRef.current || sessionSeqRef.current !== mySeq) return;
            setUserCaption(text);
            void enqueueTurns([{ role: "user", text }]);
          },
          onAssistantTranscriptDelta: (delta: string) => {
            if (unmountedRef.current || sessionSeqRef.current !== mySeq) return;
            pendingAssistantTextRef.current += delta;
            setAssistantCaption(pendingAssistantTextRef.current);
          },
          onAssistantTranscriptDone: (text: string) => {
            if (unmountedRef.current || sessionSeqRef.current !== mySeq) return;
            pendingAssistantTextRef.current = "";
            setAssistantCaption(text);
            void enqueueTurns([{ role: "assistant", text }]);
          },
          onToolCall: async ({
            toolCallId,
            toolName,
            args,
          }: {
            toolCallId: string;
            toolName: string;
            args: Record<string, unknown>;
          }) => {
            const call = activeCallRef.current;
            if (!call || unmountedRef.current || sessionSeqRef.current !== mySeq) {
              return { ok: false, result: { error: "No active voice call" } };
            }
            const callId = call.id;
            const spokenText = pendingAssistantTextRef.current.trim() || undefined;
            pendingAssistantTextRef.current = "";
            setAssistantCaption("");
            // Flush prior user transcript turns before writing assistant tool-call + tool-result.
            await flushChainRef.current;

            const result = await api.executeVoiceToolCall(callId, {
              toolCallId,
              toolName,
              args,
              spokenText,
            });
            onMessagesUpdatedRef.current?.();

            if (
              result.endCall &&
              !endCallTimeoutRef.current &&
              !unmountedRef.current &&
              sessionSeqRef.current === mySeq &&
              activeCallRef.current?.id === callId
            ) {
              endCallTimeoutRef.current = setTimeout(() => {
                endCallTimeoutRef.current = null;
                if (
                  !unmountedRef.current &&
                  sessionSeqRef.current === mySeq &&
                  activeCallRef.current?.id === callId
                ) {
                  void stop();
                }
              }, END_CALL_GOODBYE_DELAY_MS);
            }
            return result;
          },
          onError: (message: string) => {
            if (unmountedRef.current || sessionSeqRef.current !== mySeq) return;
            setError(message);
          },
          onClosed: () => {
            if (sessionSeqRef.current !== mySeq) return;
            if (statusRef.current === "active" || statusRef.current === "connecting") {
              void finalizeCall("ended", "idle");
            }
          },
        };

        const transport =
          started.session.protocol === "openai_webrtc"
            ? await connectOpenAiWebRtc({
                session: started.session,
                instructions: started.instructions,
                tools: started.tools,
                callbacks,
              })
            : await connectGeminiLiveWs({
                session: started.session,
                instructions: started.instructions,
                tools: started.tools,
                callbacks,
              });

        if (unmountedRef.current || sessionSeqRef.current !== mySeq) {
          transport.close();
          if (activeCallRef.current?.id === createdCallId) {
            activeCallRef.current = null;
            void api.endVoiceCall(createdCallId, "ended").catch(() => {});
          }
          return;
        }

        transportRef.current = transport;
        startedAtMsRef.current = Date.now();
        updateStatus("active");

        durationTimerRef.current = setInterval(() => {
          if (startedAtMsRef.current !== null) {
            setDurationSeconds(Math.floor((Date.now() - startedAtMsRef.current) / 1000));
          }
        }, 1_000);

        noticeTimerRef.current = setInterval(() => {
          void pollNotices();
        }, NOTICE_POLL_INTERVAL_MS);
        void pollNotices();
      } catch (err) {
        if (unmountedRef.current || sessionSeqRef.current !== mySeq) {
          if (createdCallId && activeCallRef.current?.id === createdCallId) {
            activeCallRef.current = null;
            void api.endVoiceCall(createdCallId, "failed").catch(() => {});
          }
          return;
        }
        const message = errorText(err, "Failed to start voice call");
        await finalizeCall("failed", "error", message);
      }
    },
    [clearTimers, conversationId, enqueueTurns, finalizeCall, pollNotices, stop, updateStatus],
  );

  const toggleMute = useCallback(() => {
    setMuted((prev) => {
      const next = !prev;
      transportRef.current?.setMuted(next);
      return next;
    });
  }, []);

  useEffect(() => {
    unmountedRef.current = false;

    const flushAndEndWithKeepalive = () => {
      const call = activeCallRef.current;
      if (!call) return;
      const pending = pendingUserTurnsRef.current.splice(0);
      const remainingAssistant = pendingAssistantTextRef.current.trim();
      pendingAssistantTextRef.current = "";
      if (remainingAssistant) {
        pending.push({ role: "assistant", text: remainingAssistant });
      }
      sendTurnsKeepalive(call.id, pending);
      sendEndCallKeepalive(call.id);
    };

    const handlePageHide = () => {
      if (!activeCallRef.current) return;
      sessionSeqRef.current += 1;
      flushAndEndWithKeepalive();
      activeCallRef.current = null;
      const transport = transportRef.current;
      transportRef.current = null;
      transport?.close();
    };

    window.addEventListener("pagehide", handlePageHide);
    return () => {
      window.removeEventListener("pagehide", handlePageHide);
      unmountedRef.current = true;
      sessionSeqRef.current += 1;
      clearTimers();
      flushAndEndWithKeepalive();
      activeCallRef.current = null;
      const transport = transportRef.current;
      transportRef.current = null;
      transport?.close();
    };
  }, [clearTimers]);

  return {
    status,
    error,
    activeCall,
    muted,
    userCaption,
    assistantCaption,
    tasks,
    durationSeconds,
    start,
    stop,
    toggleMute,
  };
}
