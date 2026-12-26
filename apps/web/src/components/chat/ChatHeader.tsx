import { Globe, Lock, MessageCircle } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { Device } from "../../lib/types";
import { OvOLogo } from "../Logo";
import { Badge, Switch } from "../ui";
import { DevicesPopover } from "./DevicesPopover";
import { BackgroundTasksPopover } from "./BackgroundTasksPopover";
import { VoiceCallPopover } from "./VoiceCallPopover";
import type { BackgroundTask } from "../../lib/types";

export function ChatHeader({
  streaming,
  isChannelMirror,
  isGroupMirror,
  isSideQuest,
  allowOthers,
  onAllowOthers,
  devices,
  devicesLoading,
  voiceRealtimeReady,
  fastDecisionReady,
  backgroundTasks = [],
  onKillTask,
}: {
  streaming: boolean;
  isChannelMirror: boolean;
  isGroupMirror: boolean;
  isSideQuest: boolean;
  allowOthers: boolean;
  onAllowOthers: (next: boolean) => void;
  devices: Device[];
  devicesLoading: boolean;
  voiceRealtimeReady?: boolean;
  fastDecisionReady?: boolean;
  backgroundTasks?: BackgroundTask[];
  onKillTask?: (taskId: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const statusLabel = streaming ? t("chat.activeRun") : t("chat.statusReady");

  return (
    <>
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-bg/70 px-4 backdrop-blur">
        <div className="flex min-w-0 items-center gap-2.5">
          <OvOLogo size={24} />
          <span className="text-sm font-semibold text-text">{t("chat.assistantName")}</span>
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              streaming ? "animate-pulse-dot bg-accent" : "bg-emerald-400"
            }`}
          />
          <span className="hidden truncate text-xs text-muted sm:inline">{statusLabel}</span>
          {isChannelMirror ? (
            <Badge tone="info">
              <Lock className="h-3 w-3" />
              {t("chat.readOnlyBadge")}
            </Badge>
          ) : null}
          {isGroupMirror ? <Badge tone="default">{t("chat.groupMirrorBadge")}</Badge> : null}
          {isSideQuest ? (
            <Badge tone="accent">
              <MessageCircle className="h-3 w-3" />
              {t("nav.sideQuests")}
            </Badge>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {onKillTask && backgroundTasks.length > 0 ? (
            <BackgroundTasksPopover tasks={backgroundTasks} onKill={onKillTask} />
          ) : null}
          <VoiceCallPopover
            voiceRealtimeReady={voiceRealtimeReady}
            fastDecisionReady={fastDecisionReady}
          />
          <DevicesPopover devices={devices} loading={devicesLoading} />
          {typeof window !== "undefined" &&
          typeof (
            window as unknown as {
              ovoDesktop?: { cobrowserToggle?: () => Promise<unknown> };
            }
          ).ovoDesktop?.cobrowserToggle === "function" ? (
            <button
              type="button"
              data-ovo-cobrowser-trigger="1"
              onClick={() => {
                void (
                  window as unknown as {
                    ovoDesktop: { cobrowserToggle: () => Promise<unknown> };
                  }
                ).ovoDesktop.cobrowserToggle();
              }}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border border-accent/40 bg-surface2 px-2.5 text-xs font-medium text-text transition-colors hover:border-accent hover:bg-accent/10 hover:text-accent"
              title="Toggle helloovo Co-Browser"
            >
              <Globe className="h-3.5 w-3.5 text-accent" />
              <span className="hidden sm:inline">Browser</span>
            </button>
          ) : null}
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
