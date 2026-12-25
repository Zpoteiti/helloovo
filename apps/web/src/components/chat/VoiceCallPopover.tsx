import { useState } from "react";
import { useNavigate } from "react-router";
import { Phone, Settings2 } from "lucide-react";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import { Badge, Button, cn } from "../ui";

export function VoiceCallPopover({
  voiceRealtimeReady,
  fastDecisionReady,
}: {
  voiceRealtimeReady?: boolean;
  fastDecisionReady?: boolean;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useClickOutside<HTMLDivElement>(() => setOpen(false), open);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        title={t("chat.voiceTitle")}
        aria-label={t("chat.voiceTitle")}
        aria-expanded={open}
        className={cn(
          "inline-flex h-8 w-8 cursor-pointer items-center justify-center rounded-full border transition-colors",
          voiceRealtimeReady
            ? "border-accent/30 bg-accent/10 text-accent hover:bg-accent/15"
            : "border-border bg-surface2 text-muted hover:text-text",
        )}
      >
        <Phone className="h-3.5 w-3.5" />
      </button>

      {open ? (
        <div className="animate-fade-up absolute top-full right-0 z-50 mt-2 w-80 overflow-hidden rounded-xl border border-border bg-surface shadow-2xl shadow-black/40">
          <div className="border-b border-border px-3.5 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-semibold text-text">{t("chat.voiceTitle")}</span>
              <Badge tone="default">{t("chat.voiceComingSoon")}</Badge>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-muted">
              {t("chat.voiceDesc")}
            </p>
          </div>
          <div className="space-y-2 p-3">
            <div className="flex items-center justify-between rounded-lg border border-border bg-surface2/50 px-3 py-2 text-xs">
              <span className="text-text">{t("settings.realtimeVoiceModels")}</span>
              <Badge tone={voiceRealtimeReady ? "success" : "warning"}>
                {voiceRealtimeReady ? t("chat.voiceReady") : t("chat.voiceMissing")}
              </Badge>
            </div>
            <div className="flex items-center justify-between rounded-lg border border-border bg-surface2/50 px-3 py-2 text-xs">
              <span className="text-text">{t("settings.fastDecisionModels")}</span>
              <Badge tone={fastDecisionReady ? "success" : "default"}>
                {fastDecisionReady ? t("chat.voiceReady") : t("chat.voiceOptional")}
              </Badge>
            </div>
          </div>
          <div className="border-t border-border p-2">
            <Button
              variant="secondary"
              size="sm"
              className="w-full"
              onClick={() => {
                setOpen(false);
                navigate("/settings");
              }}
            >
              <Settings2 className="h-3.5 w-3.5" />
              {t("chat.voiceConfigureModels")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
