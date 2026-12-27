import { Phone } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { VoiceModelOption } from "../../lib/types";
import { cn } from "../ui";

export type VoiceButtonStatus = "idle" | "connecting" | "active" | "ending" | "error";

function formatCallDuration(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function VoiceCallButton({
  models,
  open,
  status,
  durationSeconds = 0,
  onClick,
}: {
  models: VoiceModelOption[];
  open: boolean;
  status: VoiceButtonStatus;
  durationSeconds?: number;
  onClick: () => void;
}) {
  const { t } = useI18n();

  if (models.length === 0) return null;

  const isLive = status === "active" || status === "connecting" || status === "ending";
  const hasError = status === "error";
  const label = hasError
    ? t("chat.voiceStatusError")
    : isLive
      ? t("chat.voiceCallActive")
      : t("chat.voiceCall");

  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={open || isLive}
      className={cn(
        "relative inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors",
        hasError
          ? "border-danger/45 bg-danger/10 text-danger hover:bg-danger/15"
          : isLive
            ? "border-accent/45 bg-accent/12 text-accent hover:bg-accent/18"
            : open
              ? "border-border-strong bg-surface3 text-text"
              : "border-border bg-surface2 text-muted hover:border-border-strong hover:text-text",
      )}
    >
      <Phone className={cn("h-3.5 w-3.5", isLive && "animate-pulse")} />
      {hasError ? (
        <span
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-danger"
          aria-hidden="true"
        />
      ) : null}
      {status === "active" || (hasError && durationSeconds > 0) ? (
        <span className="font-mono text-[11px] tabular-nums">
          {formatCallDuration(durationSeconds)}
        </span>
      ) : status === "connecting" || status === "ending" ? (
        <span className="hidden sm:inline">{label}</span>
      ) : null}
    </button>
  );
}
