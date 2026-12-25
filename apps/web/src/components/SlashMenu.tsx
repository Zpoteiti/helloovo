import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import { Sparkles, WandSparkles } from "lucide-react";
import { useI18n } from "../lib/i18n";
import { cn } from "./ui";

export interface SlashItem {
  id: string;
  command: string;
  label: string;
  description: string;
  kind: "command" | "skill";
  icon?: ReactNode;
}

export function SlashMenu({
  items,
  activeIndex,
  onSelect,
  onHover,
  className,
}: {
  items: SlashItem[];
  activeIndex: number;
  onSelect: (item: SlashItem) => void;
  onHover: (index: number) => void;
  className?: string;
}) {
  const { t } = useI18n();
  const activeRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    activeRef.current?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  if (items.length === 0) {
    return (
      <div
        className={cn(
          "absolute bottom-full left-0 z-30 mb-2 w-full max-w-md rounded-xl border border-border bg-surface p-3 text-xs text-muted shadow-2xl shadow-black/30",
          className,
        )}
      >
        {t("chat.slashNoResults")}
      </div>
    );
  }

  let flatIndex = -1;
  const renderGroup = (kind: "command" | "skill") => {
    const groupItems = items.map((item, index) => ({ item, index })).filter(({ item }) => item.kind === kind);
    if (groupItems.length === 0) return null;
    return (
      <div className="p-1.5">
        <div className="px-2 py-1 text-[10px] font-semibold tracking-[0.12em] text-faint uppercase">
          {kind === "command" ? t("chat.slashCommands") : t("chat.slashSkills")}
        </div>
        {groupItems.map(({ item, index }) => {
          flatIndex += 1;
          const active = index === activeIndex;
          return (
            <button
              key={item.id}
              ref={active ? activeRef : undefined}
              type="button"
              onMouseEnter={() => onHover(index)}
              onMouseDown={(event) => {
                event.preventDefault();
                onSelect(item);
              }}
              className={cn(
                "flex w-full cursor-pointer items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors",
                active ? "bg-accent/12" : "hover:bg-surface2",
              )}
            >
              <span
                className={cn(
                  "flex h-7 w-7 shrink-0 items-center justify-center rounded-md border",
                  active
                    ? "border-accent/30 bg-accent/15 text-accent"
                    : "border-border bg-surface2 text-muted",
                )}
              >
                {item.icon ??
                  (item.kind === "command" ? (
                    <Sparkles className="h-3.5 w-3.5" />
                  ) : (
                    <WandSparkles className="h-3.5 w-3.5" />
                  ))}
              </span>
              <span className="min-w-0 flex-1">
                <span className="flex items-baseline gap-2">
                  <span className="font-mono text-xs font-medium text-text">{item.command}</span>
                  {item.kind === "skill" ? (
                    <span className="truncate text-[11px] text-faint">{item.label}</span>
                  ) : null}
                </span>
                <span className="block truncate text-[11px] text-muted">{item.description}</span>
              </span>
            </button>
          );
        })}
      </div>
    );
  };

  return (
    <div
      className={cn(
        "absolute bottom-full left-0 z-30 mb-2 max-h-80 w-full max-w-md overflow-y-auto rounded-xl border border-border bg-surface shadow-2xl shadow-black/30",
        className,
      )}
      role="listbox"
    >
      {renderGroup("command")}
      {renderGroup("skill")}
    </div>
  );
}
