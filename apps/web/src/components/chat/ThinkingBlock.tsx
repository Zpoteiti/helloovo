import { useState } from "react";
import { Brain, ChevronDown } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import { cn } from "../ui";

export function ThinkingBlock({
  content,
  active,
}: {
  content: string;
  active?: boolean;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!content.trim()) return null;
  return (
    <div className="mb-3">
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium text-muted transition-colors hover:bg-surface2 hover:text-text"
        aria-expanded={open}
      >
        <Brain className={cn("h-3.5 w-3.5", active && "animate-pulse-dot text-accent")} />
        <span>{active ? t("chat.thinking") : t("chat.thought")}</span>
        <ChevronDown
          className={cn("h-3.5 w-3.5 text-faint transition-transform", open && "rotate-180")}
        />
      </button>
      {open ? (
        <div className="mt-1.5 border-l-2 border-border py-0.5 pl-3 font-serif text-sm leading-relaxed whitespace-pre-wrap text-muted italic">
          {content}
        </div>
      ) : null}
    </div>
  );
}
