import { useState } from "react";
import {
  FolderOpen,
  Mail,
  Monitor,
  Sparkles,
} from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { Button, Modal, Spinner, Textarea } from "../ui";
import { OvOLogo } from "../Logo";

export function ChatOnboarding({
  userName,
  onStarter,
  onPairDevice,
}: {
  userName: string;
  onStarter: (prompt: string) => void;
  onPairDevice: () => void;
}) {
  const { t } = useI18n();
  const cards = [
    {
      key: "connect",
      icon: <Mail className="h-4 w-4" />,
      title: t("chat.starterConnect"),
      description: t("chat.starterConnectPrompt"),
      onClick: () => onStarter(t("chat.starterConnectPrompt")),
    },
    {
      key: "pair",
      icon: <Monitor className="h-4 w-4" />,
      title: t("chat.starterPair"),
      description: t("chat.starterPairPrompt"),
      onClick: onPairDevice,
    },
    {
      key: "workspace",
      icon: <FolderOpen className="h-4 w-4" />,
      title: t("chat.starterWorkspace"),
      description: t("chat.starterWorkspacePrompt"),
      onClick: () => onStarter(t("chat.starterWorkspacePrompt")),
    },
    {
      key: "ask",
      icon: <Sparkles className="h-4 w-4" />,
      title: t("chat.starterAsk"),
      description: t("chat.starterAskPrompt"),
      onClick: () => onStarter(t("chat.starterAskPrompt")),
    },
  ];

  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col items-center px-4 py-10 text-center sm:py-16">
      <div className="relative mb-5">
        <div className="absolute inset-0 -z-10 rounded-full bg-accent/20 blur-2xl" />
        <OvOLogo size={64} />
      </div>
      <h1 className="font-serif text-3xl leading-tight font-medium tracking-tight text-balance text-text sm:text-4xl">
        {t("chat.welcomeTitle", { name: userName })}
      </h1>
      <p className="mt-3 max-w-lg font-serif text-base leading-relaxed text-muted">
        {t("chat.welcomeSubtitle")}
      </p>

      <div className="mt-8 grid w-full gap-2.5 sm:grid-cols-2">
        {cards.map((card) => (
          <button
            key={card.key}
            type="button"
            onClick={card.onClick}
            className="group flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-surface/70 p-3.5 text-left transition-all hover:-translate-y-0.5 hover:border-accent/35 hover:bg-surface"
          >
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-muted transition-colors group-hover:border-accent/30 group-hover:bg-accent/10 group-hover:text-accent">
              {card.icon}
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-medium text-text">{card.title}</span>
              <span className="mt-0.5 line-clamp-2 block text-xs leading-relaxed text-muted">
                {card.description}
              </span>
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}

export function SoulNamingModal({
  open,
  onClose,
  onSave,
  saving,
}: {
  open: boolean;
  onClose: () => void;
  onSave: (content: string) => Promise<void>;
  saving: boolean;
}) {
  const { t } = useI18n();
  const [content, setContent] = useState("");
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    setError(null);
    try {
      await onSave(content.trim());
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !saving && onClose()}
      title={t("chat.soulModalTitle")}
      description={t("chat.soulModalBody")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            {t("chat.soulModalSkip")}
          </Button>
          <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("chat.soulModalSave")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <Textarea
          value={content}
          onChange={(event) => setContent(event.target.value)}
          placeholder={t("chat.soulModalPlaceholder")}
          rows={4}
          autoFocus
        />
        {error ? <p className="text-xs text-danger">{error}</p> : null}
      </div>
    </Modal>
  );
}
