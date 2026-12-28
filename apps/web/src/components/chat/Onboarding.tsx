import { useState } from "react";
import { FolderOpen, Mail, Monitor, Sparkles } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { Button, Field, Input, Spinner, Textarea } from "../ui";

export function OnboardingStarterChips({
  onStarter,
  onPairDevice,
}: {
  onStarter: (prompt: string) => void;
  onPairDevice: () => void;
}) {
  const { t } = useI18n();
  const chips = [
    {
      key: "connect",
      icon: <Mail className="h-3.5 w-3.5" />,
      label: t("chat.starterConnect"),
      onClick: () => onStarter(t("chat.starterConnectPrompt")),
    },
    {
      key: "pair",
      icon: <Monitor className="h-3.5 w-3.5" />,
      label: t("chat.starterPair"),
      onClick: onPairDevice,
    },
    {
      key: "workspace",
      icon: <FolderOpen className="h-3.5 w-3.5" />,
      label: t("chat.starterWorkspace"),
      onClick: () => onStarter(t("chat.starterWorkspacePrompt")),
    },
    {
      key: "ask",
      icon: <Sparkles className="h-3.5 w-3.5" />,
      label: t("chat.starterAsk"),
      onClick: () => onStarter(t("chat.starterAskPrompt")),
    },
  ];

  return (
    <div className="animate-fade-up ml-9 flex flex-wrap gap-2">
      {chips.map((chip) => (
        <button
          key={chip.key}
          type="button"
          onClick={chip.onClick}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-border bg-surface px-3 py-1.5 text-xs font-medium text-muted transition-colors hover:border-accent/40 hover:bg-accent/10 hover:text-text"
        >
          <span className="text-accent">{chip.icon}</span>
          {chip.label}
        </button>
      ))}
    </div>
  );
}

/**
 * Inline, non-blocking HITL-style onboarding card embedded inside the chat flow
 * so the user sees OvO's greetings and can freely type or skip instead of hitting
 * a blurred full-screen modal.
 */
export function SoulOnboardingCard({
  onSave,
  onSkip,
  saving,
}: {
  onSave: (input: { nickname: string; note: string }) => Promise<void>;
  onSkip: () => Promise<void>;
  saving: boolean;
}) {
  const { t } = useI18n();
  const [nickname, setNickname] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    setError(null);
    try {
      await onSave({ nickname: nickname.trim(), note: note.trim() });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    }
  };

  const handleSkip = async () => {
    setError(null);
    try {
      await onSkip();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    }
  };

  return (
    <div className="animate-fade-up ml-9 overflow-hidden rounded-xl border border-accent/30 bg-accent/[0.04] p-4">
      <div className="flex items-start gap-2.5">
        <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/30 bg-accent/10 text-accent">
          <Sparkles className="h-3.5 w-3.5" />
        </span>
        <div className="min-w-0 flex-1 space-y-3">
          <div>
            <p className="text-sm font-semibold text-text">{t("chat.soulCardTitle")}</p>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">
              {t("chat.soulModalBody")}
            </p>
          </div>
          <Field label={t("chat.soulCardNickname")}>
            <Input
              value={nickname}
              onChange={(event) => setNickname(event.target.value)}
              placeholder={t("chat.soulCardNicknamePlaceholder")}
              disabled={saving}
            />
          </Field>
          <Field label={t("chat.soulCardNote")}>
            <Textarea
              value={note}
              onChange={(event) => setNote(event.target.value)}
              placeholder={t("chat.soulModalPlaceholder")}
              rows={2}
              disabled={saving}
            />
          </Field>
          {error ? <p className="text-xs text-danger">{error}</p> : null}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => void handleSkip()}
              disabled={saving}
            >
              {t("chat.soulCardSkip")}
            </Button>
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleSave()}
              disabled={saving}
            >
              {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("chat.soulCardSave")}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
