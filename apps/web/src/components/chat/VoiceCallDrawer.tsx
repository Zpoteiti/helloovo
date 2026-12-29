import { useEffect, useMemo, useState } from "react";
import {
  CheckCircle2,
  Loader2,
  Mic,
  MicOff,
  Phone,
  PhoneOff,
  X,
  XCircle,
} from "lucide-react";
import { formatDuration } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { buildVoiceModelSources } from "../../lib/modelPicker";
import {
  PERMISSION_MODES,
  PERMISSION_RANK,
  clampPermissionMode,
  permissionLabelKey,
} from "../../lib/models";
import { useVoiceCall } from "../../lib/voice/useVoiceCall";
import type { ModelRef, PermissionMode, VoiceModelOption } from "../../lib/types";
import { ModelPicker } from "../ModelPicker";
import { Badge, Button, Field, InlineAlert, Select, Spinner, cn } from "../ui";
import type { VoiceButtonStatus } from "./VoiceCallButton";

export interface VoiceCallDrawerState {
  status: VoiceButtonStatus;
  durationSeconds: number;
  hasError: boolean;
}

export function VoiceCallDrawer({
  open,
  onClose,
  conversationId,
  models,
  conversationPermissionMode,
  onMessagesUpdated,
  onStateChange,
}: {
  open: boolean;
  onClose: () => void;
  conversationId: string;
  models: VoiceModelOption[];
  conversationPermissionMode: PermissionMode;
  onMessagesUpdated: () => void;
  onStateChange?: (state: VoiceCallDrawerState) => void;
}) {
  const { t } = useI18n();
  const voiceCall = useVoiceCall({
    conversationId,
    onMessagesUpdated,
  });
  const {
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
  } = voiceCall;

  const [selectedKey, setSelectedKey] = useState<string>(() =>
    models[0] ? `${models[0].credentialId}::${models[0].modelId}` : "",
  );
  const [selectedVoice, setSelectedVoice] = useState<string>(
    () => models[0]?.defaultVoice ?? "",
  );
  const [selectedReasoning, setSelectedReasoning] = useState<ModelRef["reasoning"]>("provider-default");
  const [permissionMode, setPermissionMode] = useState<PermissionMode>(
    conversationPermissionMode,
  );

  const voiceSources = useMemo(
    () =>
      buildVoiceModelSources(models, {
        personal: t("chat.voiceScopePersonal"),
        shared: t("chat.voiceScopeShared"),
      }),
    [models, t],
  );

  useEffect(() => {
    onStateChange?.({ status, durationSeconds, hasError: Boolean(error) });
  }, [status, durationSeconds, error, onStateChange]);

  const selectedModel = useMemo(() => {
    if (models.length === 0) return null;
    return (
      models.find((item) => `${item.credentialId}::${item.modelId}` === selectedKey) ??
      models[0] ??
      null
    );
  }, [models, selectedKey]);

  useEffect(() => {
    if (!selectedModel) {
      if (selectedKey !== "") setSelectedKey("");
      if (selectedVoice !== "") setSelectedVoice("");
      return;
    }
    const nextKey = `${selectedModel.credentialId}::${selectedModel.modelId}`;
    if (nextKey !== selectedKey) {
      setSelectedKey(nextKey);
      setSelectedVoice(selectedModel.defaultVoice ?? selectedModel.voices[0] ?? "");
    }
  }, [selectedModel, selectedKey, selectedVoice]);

  useEffect(() => {
    setPermissionMode((prev) => clampPermissionMode(prev, conversationPermissionMode));
  }, [conversationPermissionMode]);

  if (!open) return null;

  const isConnecting = status === "connecting";
  const isActive = status === "active";
  const isEnding = status === "ending";
  const isInCall = isConnecting || isActive || isEnding;

  const allowedModes = PERMISSION_MODES.filter(
    (mode) => PERMISSION_RANK[mode] <= PERMISSION_RANK[conversationPermissionMode],
  );

  const permissionLabel = (mode: PermissionMode): string => t(permissionLabelKey(mode));

  const protocolLabel = (protocol: VoiceModelOption["protocol"]): string =>
    protocol === "gemini_live_ws"
      ? t("chat.voiceProtocolGemini")
      : t("chat.voiceProtocolWebrtc");

  const taskStatusLabel = (taskStatus: string): string => {
    if (taskStatus === "running") return t("chat.voiceTaskRunning");
    if (taskStatus === "completed") return t("chat.voiceTaskCompleted");
    if (taskStatus === "failed") return t("chat.voiceTaskFailed");
    if (taskStatus === "cancelled") return t("chat.voiceTaskCancelled");
    if (taskStatus === "interrupted") return t("chat.voiceTaskInterrupted");
    return taskStatus;
  };

  const statusText = (() => {
    if (status === "connecting") return t("chat.voiceStatusConnecting");
    if (status === "active") return t("chat.voiceStatusActive");
    if (status === "ending") return t("chat.voiceStatusEnding");
    if (status === "error") return t("chat.voiceStatusError");
    return t("chat.voiceStatusIdle");
  })();

  const handlePickerChange = (next: ModelRef | null) => {
    if (!next) return;
    const nextKey = `${next.credentialId}::${next.modelId}`;
    if (nextKey !== selectedKey) {
      setSelectedKey(nextKey);
      const matched = models.find(
        (item) => `${item.credentialId}::${item.modelId}` === nextKey,
      );
      setSelectedVoice(matched?.defaultVoice ?? matched?.voices[0] ?? "");
    }
    setSelectedReasoning(next.reasoning ?? "provider-default");
  };

  const handleStart = () => {
    if (!selectedModel || isInCall) return;
    const clamped = clampPermissionMode(permissionMode, conversationPermissionMode);
    void start({
      credentialId: selectedModel.credentialId,
      modelId: selectedModel.modelId,
      ...(selectedVoice ? { voice: selectedVoice } : {}),
      permissionMode: clamped,
    });
  };

  const handleStop = () => {
    void stop();
  };

  return (
    <aside
      aria-label={t("chat.voiceCallTitle")}
      className="absolute top-16 right-3 z-30 flex max-h-[calc(100%-5rem)] w-[calc(100%-1.5rem)] max-w-sm flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl shadow-black/35"
    >
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-4 py-3">
        <div className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "h-2 w-2 shrink-0 rounded-full",
              isActive
                ? "animate-pulse-dot bg-emerald-400"
                : isConnecting || isEnding
                  ? "animate-pulse-dot bg-accent"
                  : status === "error"
                    ? "bg-danger"
                    : "bg-faint",
            )}
          />
          <span className="truncate text-sm font-semibold text-text">
            {t("chat.voiceCallTitle")}
          </span>
          <span className="truncate text-[11px] text-muted">{statusText}</span>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {isActive || isEnding ? (
            <span className="font-mono text-xs text-accent tabular-nums">
              {formatDuration(durationSeconds)}
            </span>
          ) : null}
          <Button
            variant="ghost"
            size="iconSm"
            onClick={onClose}
            aria-label={t("chat.voiceClose")}
            title={t("chat.voiceClose")}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </div>

      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3.5">
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

        {!isInCall ? (
          models.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
              {t("chat.voiceNoModels")}
            </p>
          ) : (
            <div className="space-y-3">
              <div className="space-y-1.5">
                <span className="block text-xs font-medium tracking-wide text-muted">
                  {t("chat.voiceModel")}
                </span>
                <ModelPicker
                  capability="voice_realtime"
                  sourcesOverride={voiceSources}
                  allowCustomModel={false}
                  showCapabilityFilter={false}
                  showReasoning
                  placement="bottom"
                  align="right"
                  value={
                    selectedModel
                      ? {
                          credentialId: selectedModel.credentialId,
                          modelId: selectedModel.modelId,
                          reasoning: selectedReasoning,
                        }
                      : null
                  }
                  onChange={handlePickerChange}
                  className="w-full"
                  buttonClassName="h-9 w-full max-w-none"
                />
              </div>

              {selectedModel ? (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone="accent">{protocolLabel(selectedModel.protocol)}</Badge>
                  <Badge tone="default">
                    {selectedModel.scope === "personal"
                      ? t("chat.voiceScopePersonal")
                      : selectedModel.orgName || t("chat.voiceScopeShared")}
                  </Badge>
                </div>
              ) : null}

              {selectedModel && selectedModel.voices.length > 0 ? (
                <Field label={t("chat.voiceName")}>
                  <Select
                    value={selectedVoice}
                    onChange={(event) => setSelectedVoice(event.target.value)}
                  >
                    {!selectedModel.voices.includes("") ? (
                      <option value="">{t("chat.voiceDefaultVoice")}</option>
                    ) : null}
                    {selectedModel.voices.map((voiceName) => (
                      <option key={voiceName} value={voiceName}>
                        {voiceName}
                      </option>
                    ))}
                  </Select>
                </Field>
              ) : null}

              <Field
                label={t("chat.voicePermission")}
                hint={
                  conversationPermissionMode !== "unrestricted"
                    ? t("chat.voicePermissionClampHint")
                    : undefined
                }
              >
                <Select
                  value={permissionMode}
                  onChange={(event) =>
                    setPermissionMode(event.target.value as PermissionMode)
                  }
                >
                  {allowedModes.map((mode) => (
                    <option key={mode} value={mode}>
                      {permissionLabel(mode)}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
          )
        ) : (
          <div className="space-y-3.5">
            {activeCall ? (
              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                <Badge tone="accent">{protocolLabel(activeCall.protocol)}</Badge>
                <span className="truncate font-mono text-muted">{activeCall.modelId}</span>
                {activeCall.voice ? (
                  <Badge tone="default">{activeCall.voice}</Badge>
                ) : null}
                <Badge tone="default">{permissionLabel(activeCall.permissionMode)}</Badge>
              </div>
            ) : null}

            <div className="space-y-2 rounded-xl border border-border bg-surface2/60 p-3">
              {!userCaption && !assistantCaption ? (
                <p className="text-xs leading-relaxed text-faint">
                  {t("chat.voiceCaptionsEmpty")}
                </p>
              ) : (
                <>
                  {userCaption ? (
                    <div className="space-y-0.5 text-right">
                      <p className="text-[10px] font-medium tracking-wide text-faint uppercase">
                        {t("common.you")}
                      </p>
                      <p className="text-xs leading-relaxed text-text">{userCaption}</p>
                    </div>
                  ) : null}
                  {assistantCaption ? (
                    <div className="space-y-0.5">
                      <p className="text-[10px] font-medium tracking-wide text-accent uppercase">
                        {t("chat.assistantName")}
                      </p>
                      <p className="text-xs leading-relaxed text-text">
                        {assistantCaption}
                      </p>
                    </div>
                  ) : null}
                </>
              )}
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between">
                <span className="text-[11px] font-semibold tracking-wide text-muted uppercase">
                  {t("chat.voiceTasksTitle")}
                </span>
                {tasks.length > 0 ? (
                  <span className="text-[10px] text-faint">{tasks.length}</span>
                ) : null}
              </div>
              {tasks.length === 0 ? (
                <p className="rounded-lg border border-dashed border-border px-2.5 py-2.5 text-[11px] text-faint">
                  {t("chat.voiceNoTasks")}
                </p>
              ) : (
                <div className="max-h-36 divide-y divide-border/60 overflow-y-auto rounded-lg border border-border bg-surface2/40">
                  {tasks.map((task) => {
                    const running = task.status === "running";
                    const completed = task.status === "completed";
                    return (
                      <div key={task.id} className="space-y-0.5 px-2.5 py-2">
                        <div className="flex items-center gap-1.5">
                          {running ? (
                            <Loader2 className="h-3 w-3 shrink-0 animate-spin text-accent" />
                          ) : completed ? (
                            <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-400" />
                          ) : (
                            <XCircle className="h-3 w-3 shrink-0 text-danger" />
                          )}
                          <span className="truncate text-xs font-medium text-text">
                            {task.role}
                          </span>
                          {task.needsApproval ? (
                            <Badge tone="warning" className="ml-auto px-1.5 py-0 text-[10px]">
                              {t("chat.voiceNeedsApproval")}
                            </Badge>
                          ) : (
                            <span className="ml-auto shrink-0 text-[10px] text-faint">
                              {taskStatusLabel(task.status)}
                            </span>
                          )}
                        </div>
                        <p className="line-clamp-2 text-[11px] leading-snug text-muted">
                          {task.summary && !running ? task.summary : task.label}
                        </p>
                        {task.modelId ? (
                          <p className="truncate font-mono text-[10px] text-faint">
                            {task.modelId}
                          </p>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2 border-t border-border bg-surface2/30 px-4 py-3">
        {!isInCall ? (
          <Button
            variant="primary"
            size="md"
            className="w-full"
            onClick={handleStart}
            disabled={!selectedModel}
          >
            <Phone className="h-4 w-4" />
            {t("chat.voiceStart")}
          </Button>
        ) : (
          <>
            <Button
              variant={muted ? "secondary" : "ghost"}
              size="md"
              className={cn(
                "flex-1 border",
                muted
                  ? "border-warning/40 bg-warning/10 text-warning hover:bg-warning/15"
                  : "border-border",
              )}
              onClick={toggleMute}
              disabled={!isActive}
              aria-pressed={muted}
              title={muted ? t("chat.voiceUnmute") : t("chat.voiceMute")}
            >
              {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
              {muted ? t("chat.voiceMuted") : t("chat.voiceMute")}
            </Button>
            <Button
              variant="danger"
              size="md"
              className="flex-1"
              onClick={handleStop}
              disabled={isEnding}
            >
              {isEnding ? (
                <Spinner className="h-4 w-4" />
              ) : (
                <PhoneOff className="h-4 w-4" />
              )}
              {t("chat.voiceHangUp")}
            </Button>
          </>
        )}
      </div>
    </aside>
  );
}
