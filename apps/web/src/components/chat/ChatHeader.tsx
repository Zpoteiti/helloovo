import { Lock, Menu, MessageCircle } from "lucide-react";
import { useNavigate } from "react-router";
import { useI18n } from "../../lib/i18n";
import type { Device } from "../../lib/types";
import { useMobileMenu } from "../Layout";
import { OvOLogo } from "../Logo";
import { Badge, Switch } from "../ui";
import { DevicesPopover } from "./DevicesPopover";
import { BackgroundTasksPopover } from "./BackgroundTasksPopover";
import { TodoHeaderTrigger } from "./TodoPanel";
import { VoiceCallButton, type VoiceButtonStatus } from "./VoiceCallButton";
import type { BackgroundTask, TodoItem, VoiceModelOption } from "../../lib/types";

export function ChatHeader({
  streaming,
  isChannelMirror,
  isGroupMirror,
  isSideQuest,
  allowOthers,
  onAllowOthers,
  devices,
  devicesLoading,
  backgroundTasks = [],
  onKillTask,
  voiceModels = [],
  voiceOpen = false,
  voiceStatus = "idle",
  voiceDurationSeconds = 0,
  onToggleVoice,
  todos = null,
  todoOpen = false,
  onToggleTodos,
  todoDrawerId = "",
}: {
  streaming: boolean;
  isChannelMirror: boolean;
  isGroupMirror: boolean;
  isSideQuest: boolean;
  allowOthers: boolean;
  onAllowOthers: (next: boolean) => void;
  devices: Device[];
  devicesLoading: boolean;
  backgroundTasks?: BackgroundTask[];
  onKillTask?: (taskId: string) => Promise<void>;
  voiceModels?: VoiceModelOption[];
  voiceOpen?: boolean;
  voiceStatus?: VoiceButtonStatus;
  voiceDurationSeconds?: number;
  onToggleVoice?: () => void;
  todos?: readonly TodoItem[] | null;
  todoOpen?: boolean;
  onToggleTodos?: () => void;
  todoDrawerId?: string;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const { isMobile, drawerOpen, openMobileDrawer } = useMobileMenu();
  const statusLabel = streaming ? t("chat.activeRun") : t("chat.statusReady");

  return (
    <>
      <header className="ovo-chat-header flex min-h-12 shrink-0 items-center justify-between gap-1.5 border-b border-border bg-bg/85 px-2.5 pt-[max(0.25rem,env(safe-area-inset-top))] pb-1 backdrop-blur sm:h-14 sm:min-h-0 sm:gap-3 sm:px-4 sm:py-0">
        <div className="flex min-w-0 items-center gap-1.5 sm:gap-2.5">
          {isMobile ? (
            <button
              type="button"
              onClick={openMobileDrawer}
              aria-label={t("nav.expand")}
              aria-expanded={drawerOpen}
              aria-controls="ovo-mobile-drawer"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-text transition-colors hover:bg-surface2"
            >
              <Menu className="h-5 w-5" />
            </button>
          ) : null}
          <button
            type="button"
            onClick={() => navigate("/")}
            aria-label={t("chat.assistantName")}
            className="flex min-w-0 cursor-pointer items-center gap-1.5 rounded-lg transition-opacity hover:opacity-80 sm:gap-2.5"
          >
            <OvOLogo size={isMobile ? 22 : 24} />
            <span className="truncate font-serif text-[15px] font-semibold text-text sm:font-sans sm:text-sm">
              {t("chat.assistantName")}
            </span>
          </button>
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              streaming ? "animate-pulse-dot bg-accent" : "bg-emerald-400"
            }`}
          />
          <span className="hidden truncate text-xs text-muted sm:inline">{statusLabel}</span>
          {isChannelMirror ? (
            <Badge tone="info" className="hidden sm:inline-flex">
              <Lock className="h-3 w-3" />
              {t("chat.readOnlyBadge")}
            </Badge>
          ) : null}
          {isGroupMirror ? (
            <Badge tone="default" className="hidden sm:inline-flex">
              {t("chat.groupMirrorBadge")}
            </Badge>
          ) : null}
          {isSideQuest ? (
            <Badge tone="accent" className="hidden sm:inline-flex">
              <MessageCircle className="h-3 w-3" />
              {t("nav.sideQuests")}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-1 sm:gap-2">
          {!isChannelMirror && onToggleVoice && voiceModels.length > 0 ? (
            <VoiceCallButton
              models={voiceModels}
              open={voiceOpen}
              status={voiceStatus}
              durationSeconds={voiceDurationSeconds}
              onClick={onToggleVoice}
            />
          ) : null}
          {onToggleTodos ? (
            <TodoHeaderTrigger
              todos={todos}
              open={todoOpen}
              onToggle={onToggleTodos}
              controlsId={todoDrawerId}
            />
          ) : null}
          {onKillTask && backgroundTasks.length > 0 ? (
            <BackgroundTasksPopover tasks={backgroundTasks} onKill={onKillTask} />
          ) : null}
          <div className="ovo-header-devices">
            <DevicesPopover devices={devices} loading={devicesLoading} />
          </div>
        </div>
      </header>

      {isChannelMirror ? (
        <div className="shrink-0 border-b border-border bg-surface2/60 px-4 py-2.5">
          <div className="mx-auto flex max-w-3xl flex-wrap items-center gap-2.5 text-xs text-muted">
            <Lock className="h-3.5 w-3.5 shrink-0 text-info" />
            <span className="min-w-[200px] flex-1">{t("chat.channelReadonly")}</span>
            {isGroupMirror ? (
              <span className="flex items-center gap-2 text-[11px] text-text">
                {t("chat.groupShareToggle")}
                <Switch
                  checked={allowOthers}
                  onChange={onAllowOthers}
                  label={t("chat.groupShareToggle")}
                />
              </span>
            ) : null}
          </div>
        </div>
      ) : null}

      {isSideQuest ? (
        <div className="shrink-0 border-b border-border bg-accent/5 px-4 py-2">
          <div className="mx-auto flex max-w-3xl items-center gap-2 text-xs text-accent">
            <MessageCircle className="h-3.5 w-3.5 shrink-0" />
            {t("chat.sideQuestBanner")}
          </div>
        </div>
      ) : null}
    </>
  );
}
