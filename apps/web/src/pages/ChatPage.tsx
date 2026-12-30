import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { ApiError, api, attachmentRawUrl, errorText } from "../lib/api";
import { conversationList } from "../lib/conversations";
import { useAuth } from "../lib/auth";
import { useModelPreferences } from "../lib/useModelPreferences";
import { useI18n } from "../lib/i18n";
import { buildBuiltinSkills } from "../lib/skills";
import type {
  AskQuestionAnswers,
  Attachment,
  ChatMessage,
  MessagesResponse,
  ModelRef,
  PendingApproval,
  PendingMessageItem,
  PendingQuestion,
  PermissionMode,
  Skill,
  Workspace,
} from "../lib/types";
import { OvOLogo } from "../components/Logo";
import { Button, Spinner } from "../components/ui";
import { ChatComposerBar } from "../components/chat/ChatComposerBar";
import { ChatHeader } from "../components/chat/ChatHeader";
import { ChatThread } from "../components/chat/ChatThread";
import { TodoDrawer, extractLatestTodos } from "../components/chat/TodoPanel";
import {
  VoiceCallDrawer,
  type VoiceCallDrawerState,
} from "../components/chat/VoiceCallDrawer";
import { useRunStream } from "../components/chat/useRunStream";

const COMMANDS = ["/new", "/compact", "/undo", "/help"] as const;


export function ChatPage() {
  const { conversationId: paramId } = useParams<{ conversationId?: string }>();
  const [searchParams] = useSearchParams();
  const deepLinkApprovalId = searchParams.get("approval");
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t, lang } = useI18n();
  const { me } = useAuth();
  const saveModelPreferences = useModelPreferences();

  const conversationsQuery = useQuery(conversationList);
  const mainConversation = conversationsQuery.data?.main ?? null;
  const conversationId = paramId ?? mainConversation?.id ?? null;
  const isMain = !paramId || (Boolean(mainConversation?.id) && paramId === mainConversation?.id);

  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: api.getDevices,
    staleTime: 30_000,
    retry: false,
  });

  const voiceModelsQuery = useQuery({
    queryKey: ["voice-models"],
    queryFn: api.getVoiceModels,
    staleTime: 60_000,
    retry: false,
  });
  const voiceModels = voiceModelsQuery.isError
    ? []
    : (voiceModelsQuery.data?.models ?? []);

  const messagesQuery = useQuery({
    queryKey: ["messages", conversationId],
    queryFn: ({ signal }) => api.getMessages(conversationId as string, signal),
    enabled: Boolean(conversationId),
    staleTime: 5_000,
    retry: 1,
  });

  useEffect(() => {
    if (!deepLinkApprovalId || !conversationId) return;
    void messagesQuery.refetch();
  }, [deepLinkApprovalId, conversationId]); // eslint-disable-line react-hooks/exhaustive-deps

  const skillsQuery = useQuery({
    queryKey: ["skills"],
    queryFn: api.getSkills,
    staleTime: 5 * 60_000,
    retry: false,
  });

  const tasksQuery = useQuery({
    queryKey: ["tasks", conversationId],
    queryFn: () => api.getConversationTasks(conversationId as string),
    enabled: Boolean(conversationId),
    staleTime: 2_000,
    retry: false,
    refetchInterval: (query) => {
      const list = query.state.data ?? [];
      return list.some((task) => task.status === "running") ? 3_000 : false;
    },
  });
  const backgroundTasks = tasksQuery.data ?? [];
  const prevRunningTasksRef = useRef(0);
  useEffect(() => {
    const runningNow = backgroundTasks.filter((task) => task.status === "running").length;
    if (prevRunningTasksRef.current > 0 && runningNow < prevRunningTasksRef.current) {
      void refreshMessages();
    }
    prevRunningTasksRef.current = runningNow;
  }, [backgroundTasks]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleKillTask = useCallback(
    async (taskId: string) => {
      try {
        await api.killTask(taskId);
        await queryClient.invalidateQueries({ queryKey: ["tasks", conversationId] });
      } catch {
        // ignore transient errors
      }
    },
    [conversationId, queryClient],
  );

  const [optimistic, setOptimistic] = useState<ChatMessage[]>([]);
  const [approvals, setApprovals] = useState<PendingApproval[]>([]);
  const [pendingQuestions, setPendingQuestions] = useState<PendingQuestion[]>([]);
  const [chosenModel, setChosenModel] = useState<ModelRef | null | undefined>(undefined);
  const model = chosenModel === undefined
    ? messagesQuery.data?.lastUsedModel ?? me?.lastUsedModel ?? null : chosenModel;
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("build");
  const [allowOthers, setAllowOthers] = useState(false);
  const [usage, setUsage] = useState<{ used: number | null; limit: number | null }>({
    used: null,
    limit: null,
  });
  const [sendError, setSendError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [commandStatus, setCommandStatus] = useState<{ label: string; detail?: string } | null>(null);
  const [optimisticQueued, setOptimisticQueued] = useState<PendingMessageItem[]>([]);
  const [composerInitial, setComposerInitial] = useState("");
  const [visibleLimit, setVisibleLimit] = useState<number | null>(null);
  const [typingDots, setTypingDots] = useState(false);
  const [soulSaving, setSoulSaving] = useState(false);
  const [soulDone, setSoulDone] = useState(false);
  const [todoOpen, setTodoOpen] = useState(false);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceState, setVoiceState] = useState<VoiceCallDrawerState>({
    status: "idle",
    durationSeconds: 0,
    hasError: false,
  });
  const pageRef = useRef<HTMLDivElement | null>(null);
  const todoDrawerId = useId();
  const resumedRef = useRef<string | null>(null);
  const seedStartedRef = useRef<string | null>(null);
  const revealTimersRef = useRef<number[]>([]);
  const prevQueuedCountRef = useRef(0);
  const commandInFlightRef = useRef(false);
  const currentStreamRef = useRef<{ runId: string; startedAtMs: number } | null>(null);

  const currentUserName = me?.user?.name || me?.user?.email || t("common.you");

  const conversationIdRef = useRef<string | undefined>(conversationId);
  conversationIdRef.current = conversationId;

  const refetchMessages = messagesQuery.refetch;
  const refreshMessages = useCallback(async () => {
    if (!conversationId || conversationIdRef.current !== conversationId) return [];
    const result = await refetchMessages();
    if (conversationIdRef.current !== conversationId || !result.isSuccess) return [];
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
    return result.data.messages;
  }, [conversationId, queryClient, refetchMessages]);

  const { live, streaming, start, stop, clear } = useRunStream({
    onApprovalRequired: (approval) => {
      setApprovals((prev) =>
        prev.some((item) => item.id === approval.id) ? prev : [...prev, approval],
      );
    },
    onApprovalResolved: (approvalId) => {
      setApprovals((prev) => prev.filter((item) => item.id !== approvalId));
    },
    onAskQuestionRequested: (question) => {
      setPendingQuestions((prev) =>
        prev.some((item) => item.questionId === question.questionId)
          ? prev
          : [...prev, question],
      );
    },
    onAskQuestionResolved: (event) => {
      setPendingQuestions((prev) =>
        prev.filter((item) => item.questionId !== event.questionId),
      );
    },
    onUsage: (next) => {
      setUsage({ used: next.used, limit: next.limit });
    },
    onDone: (runId, _status, finalLive) => {
      const doneConversationId = conversationIdRef.current;
      if (currentStreamRef.current && currentStreamRef.current.runId !== runId) {
        return;
      }
      void (async () => {
        const persisted = await refreshMessages();
        if (conversationIdRef.current !== doneConversationId) return;
        if (currentStreamRef.current && currentStreamRef.current.runId !== runId) {
          return;
        }
        const runStartedMs = new Date(finalLive.startedAt).getTime();
        if (persisted.length > 0) {
          setOptimistic((prev) =>
            prev.filter((item) => {
              const createdMs = item.createdAt ? new Date(item.createdAt).getTime() : 0;
              return createdMs > runStartedMs;
            }),
          );
        }
        const hasRun = persisted.some((message) => message.runId === runId);
        const startedMs = runStartedMs - 1200;
        const hasAssistant = persisted.some(
          (message) =>
            message.role === "assistant" &&
            message.createdAt != null &&
            new Date(message.createdAt).getTime() >= startedMs,
        );
        void queryClient.invalidateQueries({ queryKey: ["tasks", doneConversationId] });
        void queryClient.invalidateQueries({
          queryKey: ["pending-messages", doneConversationId],
        });
        if (hasRun || hasAssistant) {
          currentStreamRef.current = null;
          clear();
        }
      })();
    },
    onDisconnect: (runId) => {
      const disconnectConversationId = conversationIdRef.current;
      if (currentStreamRef.current && currentStreamRef.current.runId !== runId) {
        return;
      }
      void (async () => {
        const result = await refetchMessages();
        if (!result.isSuccess || conversationIdRef.current !== disconnectConversationId) return;
        if (currentStreamRef.current && currentStreamRef.current.runId !== runId) return;
        const res = result.data;
        if (!res.activeRunId) {
          const startedAtMs = currentStreamRef.current?.startedAtMs ?? Date.now();
          currentStreamRef.current = null;
          setOptimistic((prev) =>
            prev.filter((item) => {
              const createdMs = item.createdAt ? new Date(item.createdAt).getTime() : 0;
              return createdMs > startedAtMs;
            }),
          );
          setPendingQuestions([]);
          clear();
        }
      })();
    },
  });

  const persisted = messagesQuery.data?.messages ?? [];
  const visiblePersisted =
    visibleLimit != null ? persisted.slice(0, visibleLimit) : persisted;
  const allAreAssistant =
    persisted.length > 0 && persisted.every((m) => m.role === "assistant");
  const isAtSoulStep =
    isMain &&
    persisted.length === 2 &&
    allAreAssistant &&
    !soulDone &&
    !live &&
    optimistic.length === 0 &&
    !typingDots;
  const showStarterChips =
    isMain &&
    !live &&
    optimistic.length === 0 &&
    !typingDots &&
    persisted.length >= 3 &&
    persisted.length <= 5 &&
    persisted[persisted.length - 1]?.role === "assistant";

  const mirrorConversation = conversationsQuery.data?.channelMirrors?.find(
    (item) => item.id === conversationId,
  );
  const queryKind =
    messagesQuery.data?.kind ||
    messagesQuery.data?.conversation?.kind ||
    mirrorConversation?.kind ||
    null;
  const isChannelMirror = queryKind === "channel_mirror" || Boolean(mirrorConversation);
  const isSideQuest =
    queryKind === "side_quest" ||
    Boolean(conversationsQuery.data?.sideQuests?.some((item) => item.id === conversationId));
  const isGroupMirror =
    isChannelMirror &&
    Boolean(
      typeof mirrorConversation?.isGroup === "boolean"
        ? mirrorConversation.isGroup
        : /^Group:\s/i.test(
            mirrorConversation?.title ??
              messagesQuery.data?.conversation?.title ??
              "",
          ),
    );
  const timezone = me?.timezone || null;

  const builtinSkills = useMemo(() => buildBuiltinSkills(t), [t]);
  const skills = useMemo<Skill[]>(() => {
    const serverSkills = skillsQuery.data ?? [];
    if (serverSkills.length > 0) return serverSkills;
    return builtinSkills;
  }, [builtinSkills, skillsQuery.data]);

  // Reset transient state when switching conversations.
  useEffect(() => {
    for (const timer of revealTimersRef.current) window.clearTimeout(timer);
    revealTimersRef.current = [];
    clear();
    setOptimistic([]);
    setApprovals([]);
    setPendingQuestions([]);
    setNotice(null);
    setCommandStatus(null);
    setOptimisticQueued([]);
    setComposerInitial("");
    setChosenModel(undefined);
    setPermissionMode("build");
    setAllowOthers(false);
    setSendError(null);
    commandInFlightRef.current = false;
    setUsage({ used: null, limit: null });
    setVisibleLimit(null);
    setTypingDots(false);
    setSoulDone(false);
    setTodoOpen(false);
    setVoiceOpen(false);
    setVoiceState({ status: "idle", durationSeconds: 0, hasError: false });
    prevQueuedCountRef.current = 0;
    currentStreamRef.current = null;
    resumedRef.current = null;
    seedStartedRef.current = null;
  }, [conversationId, clear]);

  useEffect(() => {
    return () => {
      for (const timer of revealTimersRef.current) window.clearTimeout(timer);
      revealTimersRef.current = [];
    };
  }, []);

  // Sync server state into local UI state when a conversation snapshot arrives.
  useEffect(() => {
    const data = messagesQuery.data;
    if (!data) return;
    setApprovals(data.pendingApprovals ?? []);
    if (data.pendingQuestions) setPendingQuestions(data.pendingQuestions);
    if (data.permissionMode) setPermissionMode(data.permissionMode);
    setAllowOthers(Boolean(data.allowOthersPersonalResources));
  }, [messagesQuery.data]);

  // Resume an in-flight run after reload or approval resume.
  useEffect(() => {
    const active = messagesQuery.data?.activeRunId;
    if (!active || streaming || resumedRef.current === active) return;
    resumedRef.current = active;
    currentStreamRef.current = { runId: active, startedAtMs: Date.now() };
    start(active, 0);
  }, [messagesQuery.data?.activeRunId, streaming, start]);

  // Seed conversational onboarding messages directly into Postgres on first open of empty main chat.
  useEffect(() => {
    if (!isMain || !conversationId) return;
    if (messagesQuery.isLoading || messagesQuery.isError) return;
    if (persisted.length > 0 || optimistic.length > 0 || live) return;
    if (seedStartedRef.current === conversationId) return;
    seedStartedRef.current = conversationId;
    void (async () => {
      try {
        const res = await api.postOnboarding(conversationId, {
          action: "seed",
          language: lang,
        });
        if (!res.seeded || res.messages.length === 0) return;
        queryClient.setQueryData(["messages", conversationId], (prev: unknown) => {
          const base = (prev && typeof prev === "object" ? prev : {}) as Record<string, unknown>;
          return { ...base, messages: res.messages };
        });
        setVisibleLimit(1);
        setTypingDots(true);
        const timer = window.setTimeout(() => {
          setTypingDots(false);
          setVisibleLimit(null);
        }, 600);
        revealTimersRef.current.push(timer);
      } catch {
        // Ignore onboarding seed failure; user can still type normally.
      }
    })();
  }, [
    isMain,
    conversationId,
    messagesQuery.isLoading,
    messagesQuery.isError,
    persisted.length,
    optimistic.length,
    live,
    lang,
    queryClient,
  ]);

  const submitSoulReply = async (input: {
    nickname?: string;
    note?: string;
    skipped?: boolean;
  }) => {
    if (!conversationId) return;
    setSoulSaving(true);
    try {
      const prevLen = persisted.length;
      const res = await api.postOnboarding(conversationId, {
        action: "soul_reply",
        nickname: input.nickname,
        note: input.note,
        skipped: input.skipped,
        language: lang,
      });
      setSoulDone(true);
      if (res.soulSaved) {
        await queryClient.invalidateQueries({ queryKey: ["memory"] });
      }
      if (res.messages.length > 0) {
        queryClient.setQueryData(["messages", conversationId], (prev: unknown) => {
          const base = (prev && typeof prev === "object" ? prev : {}) as Record<string, unknown>;
          const current = Array.isArray(base.messages) ? base.messages : [];
          return { ...base, messages: [...current, ...res.messages] };
        });
        const newTotal = prevLen + res.messages.length;
        // Reveal user reply + ack immediately, then stagger the capability intro.
        if (res.messages.length >= 2) {
          setVisibleLimit(newTotal - 1);
          setTypingDots(true);
          const timer = window.setTimeout(() => {
            setTypingDots(false);
            setVisibleLimit(null);
          }, 550);
          revealTimersRef.current.push(timer);
        }
      } else {
        await refreshMessages();
      }
    } finally {
      setSoulSaving(false);
    }
  };

  const handleSoulSave = async (input: { nickname: string; note: string }) => {
    await submitSoulReply({
      nickname: input.nickname,
      note: input.note,
      skipped: !input.nickname && !input.note,
    });
  };

  const handleSoulSkip = async () => {
    await submitSoulReply({ skipped: true });
  };

  const handleModelChange = (next: ModelRef | null) => {
    setChosenModel(next);
    saveModelPreferences({ lastUsedModel: next });
  };

  const handlePermissionChange = (next: PermissionMode) => {
    setPermissionMode(next);
    if (conversationId) {
      void api.patchConversation(conversationId, { permissionMode: next }).catch(() => undefined);
    }
  };

  const handleAllowOthers = async (next: boolean) => {
    if (!conversationId) return;
    const prev = allowOthers;
    setAllowOthers(next);
    try {
      await api.patchConversation(conversationId, { allowOthersPersonalResources: next });
    } catch (error) {
      setAllowOthers(prev);
      setSendError(errorText(error, t("common.error")));
    }
  };

  const pendingMessagesQuery = useQuery({
    queryKey: ["pending-messages", conversationId],
    queryFn: ({ signal }) => api.getPendingMessages(conversationId as string, signal),
    enabled: Boolean(conversationId) && !isChannelMirror,
    staleTime: 1_000,
    retry: false,
    refetchInterval: streaming ? 1_500 : false,
  });
  const queuedMessages = useMemo(
    () => [...(pendingMessagesQuery.data ?? []), ...optimisticQueued],
    [pendingMessagesQuery.data, optimisticQueued],
  );
  const pendingCount = pendingMessagesQuery.data?.length ?? 0;
  useEffect(() => {
    if (streaming && pendingCount < prevQueuedCountRef.current) void refreshMessages();
    prevQueuedCountRef.current = pendingCount;
  }, [pendingCount, streaming, refreshMessages]);

  const changeQueued = async (pendingId: string, patch?: { steer: true } | { content: string }) => {
    if (!conversationId) return;
    const key = ["pending-messages", conversationId];
    try {
      let item: PendingMessageItem | undefined;
      if (patch) item = (await api.updatePendingMessage(conversationId, pendingId, patch)).item;
      else await api.deletePendingMessage(conversationId, pendingId);
      if (conversationIdRef.current !== conversationId) return;
      // A poll started before this write must not undo it. Never restore a consumed row.
      await queryClient.cancelQueries({ queryKey: key });
      if (conversationIdRef.current !== conversationId) return;
      queryClient.setQueryData<PendingMessageItem[]>(key, (rows) => {
        if (!rows) return;
        if (item) return rows.map((row) => row.id === pendingId ? item : row);
        const remaining = rows.filter((row) => row.id !== pendingId);
        // A local deletion does not append a new message to the conversation.
        if (remaining.length < rows.length) prevQueuedCountRef.current = remaining.length;
        return remaining;
      });
    } catch (error) {
      if (conversationIdRef.current !== conversationId) return;
      setSendError(errorText(error, t("common.error")));
      void queryClient.invalidateQueries({ queryKey: key });
    }
  };

  const handleSend = async (
    content: string,
    attachments: Attachment[],
    selectedModel: ModelRef | null,
    mode: PermissionMode,
  ): Promise<boolean> => {
    if (!conversationId) return false;
    setSendError(null);
    setNotice(null);
    setPermissionMode(mode);
    const sendConversationId = conversationId;
    const wasStreaming = streaming;
    const hadUnpersistedLive = !wasStreaming && Boolean(live);
    const now = new Date().toISOString();
    const optimisticId = `optimistic-${Date.now()}`;
    const message: ChatMessage = {
      id: optimisticId,
      role: "user",
      content,
      createdAt: now,
      authorName: currentUserName,
      attachments: attachments.map((att) => ({
        kind: att.mimeType.startsWith("image/") ? "image" : "file",
        url: attachmentRawUrl(att.storageKey),
        filename: att.filename,
        mimeType: att.mimeType,
        sizeBytes: att.sizeBytes,
        storageKey: att.storageKey,
      })),
    };
    const queued = { id: optimisticId, content, attachments, steer: false, createdAt: now };
    if (wasStreaming) setOptimisticQueued((prev) => [...prev, queued]);
    else setOptimistic((prev) => [...prev, message]);
    try {
      const res = await api.sendMessage(sendConversationId, {
        content,
        attachments,
        ...(selectedModel ? { model: selectedModel } : {}),
        permissionMode: mode,
        steer: false,
        interrupt: false,
      });
      if (conversationIdRef.current !== sendConversationId) return true;
      if (res.queued) {
        setOptimistic((prev) => prev.filter((item) => item.id !== optimisticId));
        const key = ["pending-messages", sendConversationId];
        await queryClient.cancelQueries({ queryKey: key });
        if (conversationIdRef.current !== sendConversationId) return true;
        queryClient.setQueryData<PendingMessageItem[]>(key, (rows) =>
          rows?.some((row) => row.id === res.messageId) ? rows : [...(rows ?? []), { ...queued, id: res.messageId }],
        );
        setOptimisticQueued((prev) => prev.filter((item) => item.id !== optimisticId));
        // A different tab may have started the run while this tab was idle.
        if (currentStreamRef.current?.runId !== res.runId) {
          void refreshMessages();
          void queryClient.invalidateQueries({ queryKey: key });
        }
        return true;
      }
      setOptimisticQueued((prev) => prev.filter((item) => item.id !== optimisticId));
      const key = ["messages", sendConversationId];
      const snapshot = queryClient.getQueryData<MessagesResponse>(key);
      if (hadUnpersistedLive || wasStreaming || !snapshot || snapshot.activeRunId ||
          snapshot.pendingApprovals?.length || queryClient.isFetching({ queryKey: key })) {
        // Reconcile overlapping turns before replacing the previous live reply.
        await refreshMessages();
        if (conversationIdRef.current !== sendConversationId) return true;
      }
      // The POST confirms the user row even if a concurrent history read failed.
      const updated = queryClient.setQueryData<MessagesResponse>(key, (current) => current && ({
        ...current,
        activeRunId: res.runId,
        permissionMode: mode,
        lastUsedModel: selectedModel ?? current.lastUsedModel,
        messages: current.messages.some((row) => row.id === res.messageId)
          ? current.messages
          : [...current.messages, { ...message, id: res.messageId }],
      }));
      if (updated) setOptimistic((prev) => prev.filter((item) => item.id !== optimisticId));
      currentStreamRef.current = { runId: res.runId, startedAtMs: Date.now() };
      resumedRef.current = res.runId;
      start(res.runId, 0);
      return true;
    } catch (error) {
      if (conversationIdRef.current !== sendConversationId) return false;
      setOptimistic((prev) => prev.filter((item) => item.id !== optimisticId));
      setOptimisticQueued((prev) => prev.filter((item) => item.id !== optimisticId));
      setSendError(errorText(error, t("common.error")));
      return false;
    }
  };

  const cancel = useMutation({
    mutationFn: api.cancelRun,
    onMutate: () => setSendError(null),
    onSuccess: (_, runId) => {
      if (currentStreamRef.current?.runId !== runId) return;
      stop();
      currentStreamRef.current = null;
      queryClient.setQueryData<MessagesResponse>(["messages", conversationId], (snapshot) =>
        snapshot?.activeRunId === runId ? { ...snapshot, activeRunId: null } : snapshot,
      );
      setPendingQuestions([]);
      setNotice(t("chat.runCancelled"));
    },
    onError: (error, runId) => {
      if (currentStreamRef.current?.runId === runId) setSendError(errorText(error, t("common.error")));
    },
  });

  const handleCommand = async (
    command: string,
    payload?: { text: string; attachments: Attachment[] },
  ) => {
    if (!conversationId || commandInFlightRef.current) return;
    setSendError(null);
    setNotice(null);
    const followUpText = payload?.text?.trim() ?? "";
    const followUpAttachments = payload?.attachments ?? [];
    const statusLabel =
      command === "/compact"
        ? t("chat.commandRunningCompact")
        : command === "/new"
          ? t("chat.commandRunningNew")
          : command === "/btw"
            ? t("chat.commandRunningBtw")
            : command === "/undo"
              ? t("chat.commandRunningUndo")
              : t("chat.commandRunningGeneric", { command });
    commandInFlightRef.current = true;
    setCommandStatus({
      label: statusLabel,
      ...(followUpText && (command === "/compact" || command === "/btw" || command === "/new")
        ? { detail: followUpText }
        : {}),
    });
    try {
      if (command === "/btw") {
        const res = await api.createSideQuest({ parentConversationId: conversationId });
        const newId = res.id ?? res.conversationId;
        void queryClient.invalidateQueries({ queryKey: ["conversations"] });
        if (!newId) throw new Error(t("common.error"));
        if (conversationIdRef.current === conversationId) {
          if (followUpText || followUpAttachments.length > 0) {
            await api.sendMessage(newId, {
              content: followUpText,
              attachments: followUpAttachments,
              ...(model ? { model } : {}),
              permissionMode,
              steer: false,
              interrupt: false,
            });
          }
          if (conversationIdRef.current === conversationId) navigate(`/c/${newId}`);
        }
        return;
      }
      if (!COMMANDS.includes(command as (typeof COMMANDS)[number])) return;
      const instruction = command === "/compact" && followUpText ? followUpText : undefined;
      const res = await api.sendCommand(
        conversationId,
        command as (typeof COMMANDS)[number],
        undefined,
        instruction,
      );
      if (conversationIdRef.current !== conversationId) return;
      if (command === "/help") {
        setNotice(
          res.content ||
            res.message ||
            (res.help?.length ? res.help.join("\n") : t("chat.slashHelpTitle")),
        );
        return;
      }
      if (command === "/compact") {
        setNotice(
          res.message ||
            (res.compacted
              ? t("chat.commandCompacted", { count: res.summarizedCount ?? 0 })
              : t("chat.commandNothingToCompact")),
        );
      } else if (command === "/undo") {
        setNotice(
          res.message ||
            ((res.undone ?? 0) > 0
              ? t("chat.commandUndone", { count: res.undone ?? 0 })
              : t("chat.commandNothingToUndo")),
        );
      } else if (res.message) {
        setNotice(res.message);
      }
      if (command === "/new" || command === "/undo") {
        currentStreamRef.current = null;
        clear();
        setOptimistic([]);
      }
      await refreshMessages();
      if (conversationIdRef.current !== conversationId) return;
      if (command === "/new" && (followUpText || followUpAttachments.length > 0)) {
        setCommandStatus(null);
        if (!await handleSend(followUpText, followUpAttachments, model, permissionMode)) return "retry-message" as const;
      }
    } catch (error) {
      if (conversationIdRef.current !== conversationId) return;
      setSendError(errorText(error, t("common.error")));
      throw error;
    } finally {
      if (conversationIdRef.current === conversationId) {
        commandInFlightRef.current = false;
        setCommandStatus(null);
      }
    }
  };

  const handleAttach = async (file: File): Promise<Attachment> => {
    let workspaces = queryClient.getQueryData<Workspace[]>(["workspaces"]);
    if (!workspaces) {
      workspaces = await api.getWorkspaces();
      queryClient.setQueryData(["workspaces"], workspaces);
    }
    let workspace = workspaces[0];
    if (!workspace) {
      workspace = await api.createWorkspace({ name: "Personal" });
      workspaces = [workspace];
      queryClient.setQueryData(["workspaces"], workspaces);
    }
    return api.uploadAttachment(workspace.id, file);
  };

  const handleDecision = async (
    approvalId: string,
    input: {
      decision: "approved" | "rejected";
      reason?: string;
      secretValues?: Record<string, string>;
      alwaysAllow?: boolean;
    },
  ) => {
    await api.decideApproval(approvalId, input);
    setApprovals((prev) => prev.filter((item) => item.id !== approvalId));
    if (conversationId) {
      void queryClient.invalidateQueries({ queryKey: ["messages", conversationId] });
      void queryClient.invalidateQueries({ queryKey: ["conversations"] });
    }
  };

  const handleAnswerQuestion = async (
    questionId: string,
    answers: AskQuestionAnswers,
  ) => {
    if (!conversationId) return;
    try {
      await api.answerQuestion(conversationId, questionId, answers);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
    }
    setPendingQuestions((prev) =>
      prev.filter((item) => item.questionId !== questionId),
    );
    void queryClient.invalidateQueries({ queryKey: ["messages", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
  };

  const handleDismissQuestion = async (questionId: string, reason?: string) => {
    if (!conversationId) return;
    try {
      await api.dismissQuestion(conversationId, questionId, reason);
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 409)) throw error;
    }
    setPendingQuestions((prev) =>
      prev.filter((item) => item.questionId !== questionId),
    );
    void queryClient.invalidateQueries({ queryKey: ["messages", conversationId] });
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
  };

  const latestTodos = useMemo(
    () => extractLatestTodos(visiblePersisted, live?.toolCalls),
    [visiblePersisted, live?.toolCalls],
  );
  const hasTodos = Boolean(latestTodos && latestTodos.length > 0);
  useEffect(() => {
    if (!hasTodos) setTodoOpen(false);
  }, [hasTodos]);

  const handleVoiceMessagesUpdated = useCallback(() => {
    void refreshMessages();
    if (conversationId) {
      void queryClient.invalidateQueries({ queryKey: ["tasks", conversationId] });
    }
  }, [refreshMessages, queryClient, conversationId]);

  const handleVoiceStateChange = useCallback((next: VoiceCallDrawerState) => {
    setVoiceState((prev) =>
      prev.status === next.status &&
      prev.durationSeconds === next.durationSeconds &&
      prev.hasError === next.hasError
        ? prev
        : next,
    );
  }, []);

  const starterPrompt = (prompt: string) => setComposerInitial(prompt);

  if (!paramId && conversationsQuery.isLoading && !conversationId) {
    return (
      <div className="flex h-full items-center justify-center text-sm text-muted">
        <Spinner className="mr-2 h-4 w-4" />
        {t("common.loading")}
      </div>
    );
  }

  if (!conversationId) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
        <OvOLogo size={48} />
        <p className="text-sm text-muted">{t("common.error")}</p>
        <Button variant="secondary" size="sm" onClick={() => void conversationsQuery.refetch()}>
          <RefreshCw className="h-3.5 w-3.5" />
          {t("common.retry")}
        </Button>
      </div>
    );
  }

  return (
    <div ref={pageRef} className="@container relative flex h-full min-h-0 flex-col">
      <ChatHeader
        streaming={streaming}
        isChannelMirror={isChannelMirror}
        isGroupMirror={isGroupMirror}
        isSideQuest={isSideQuest}
        allowOthers={allowOthers}
        onAllowOthers={(next) => void handleAllowOthers(next)}
        devices={devicesQuery.data?.devices ?? []}
        devicesLoading={devicesQuery.isLoading}
        backgroundTasks={backgroundTasks}
        onKillTask={handleKillTask}
        voiceModels={voiceModels}
        voiceOpen={voiceOpen}
        voiceStatus={voiceState.hasError ? "error" : voiceState.status}
        voiceDurationSeconds={voiceState.durationSeconds}
        onToggleVoice={() => setVoiceOpen((prev) => !prev)}
        todos={latestTodos}
        todoOpen={todoOpen}
        onToggleTodos={() => setTodoOpen((prev) => !prev)}
        todoDrawerId={todoDrawerId}
      />
      {!isChannelMirror && (voiceModels.length > 0 || voiceOpen || voiceState.status === "active" || voiceState.status === "connecting" || voiceState.status === "ending") ? (
        <VoiceCallDrawer
          key={conversationId}
          open={voiceOpen}
          onClose={() => setVoiceOpen(false)}
          conversationId={conversationId}
          models={voiceModels}
          conversationPermissionMode={permissionMode}
          onMessagesUpdated={handleVoiceMessagesUpdated}
          onStateChange={handleVoiceStateChange}
        />
      ) : null}
      <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden">
        <TodoDrawer
          todos={latestTodos}
          open={todoOpen}
          onOpenChange={setTodoOpen}
          containerRef={pageRef}
          drawerId={todoDrawerId}
        />
        <ChatThread
          currentUserName={currentUserName}
          onStarter={starterPrompt}
          onPairDevice={() => navigate("/devices")}
          loading={messagesQuery.isLoading}
          isError={messagesQuery.isError}
          onRetry={() => void messagesQuery.refetch()}
          persisted={visiblePersisted}
          optimistic={optimistic}
          live={live}
          streaming={streaming}
          typingDots={typingDots}
          showSoulCard={isAtSoulStep}
          soulSaving={soulSaving}
          onSoulSave={handleSoulSave}
          onSoulSkip={handleSoulSkip}
          showStarterChips={showStarterChips}
          approvals={approvals}
          questions={pendingQuestions}
          notice={notice}
          commandStatus={commandStatus}
          sendError={sendError}
          timezone={timezone}
          onDecision={handleDecision}
          onAnswerQuestion={handleAnswerQuestion}
          onDismissQuestion={handleDismissQuestion}
        />
      </div>
      <ChatComposerBar
        key={conversationId}
        readOnly={isChannelMirror}
        hasNoModel={me?.hasAnyModel === false && !model}
        onSend={handleSend}
        onStop={() => live && cancel.mutate(live.runId)}
        stopping={cancel.isPending && cancel.variables === live?.runId}
        streaming={streaming}
        model={model}
        onModelChange={handleModelChange}
        permissionMode={permissionMode}
        onPermissionModeChange={handlePermissionChange}
        contextUsed={usage.used ?? undefined}
        contextLimit={usage.limit}
        onCommand={handleCommand}
        skills={skills}
        onAttach={handleAttach}
        initialText={composerInitial}
        onInitialTextConsumed={() => setComposerInitial("")}
        queuedMessages={queuedMessages}
        onSteerQueued={(id) => changeQueued(id, { steer: true })}
        onEditQueued={(id, content) => changeQueued(id, { content })}
        onDeleteQueued={changeQueued}
      />
    </div>
  );
}
