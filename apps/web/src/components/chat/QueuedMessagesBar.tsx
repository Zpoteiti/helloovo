import { isEnter } from "../../lib/keyboard";
import { useState } from "react";
import {
  ArrowRight,
  ChevronDown,
  Paperclip,
  Pencil,
  Trash2,
} from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { PendingMessageItem } from "../../lib/types";
import { Badge, Button, Input, Spinner, cn } from "../ui";

export function QueuedMessagesBar({
  items,
  onSteer,
  onEdit,
  onDelete,
}: {
  items: PendingMessageItem[];
  onSteer: (pendingId: string) => Promise<void>;
  onEdit: (pendingId: string, content: string) => Promise<void>;
  onDelete: (pendingId: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  if (items.length === 0) return null;

  const runAction = async (id: string, action: () => Promise<void>) => {
    setBusyId(id);
    try {
      await action();
    } finally {
      setBusyId((prev) => (prev === id ? null : prev));
    }
  };

  const startEdit = (item: PendingMessageItem) => {
    setEditingId(item.id);
    setDraft(item.content);
  };

  const commitEdit = async (item: PendingMessageItem) => {
    const trimmed = draft.trim();
    if (!trimmed) return;
    if (trimmed === item.content.trim()) {
      setEditingId(null);
      return;
    }
    await runAction(item.id, async () => {
      await onEdit(item.id, trimmed);
      setEditingId(null);
    });
  };

  return (
    <div className="mb-2 overflow-hidden rounded-xl border border-border bg-surface/95 shadow-sm">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition-colors hover:bg-surface2/60"
      >
        <span className="text-xs font-semibold text-text">
          {t("chat.queuedTitle")}
        </span>
        <Badge tone="default" className="h-4.5 min-w-4.5 justify-center px-1.5 text-[10px]">
          {items.length}
        </Badge>
        <span className="min-w-0 flex-1 truncate text-[11px] text-faint">
          {t("chat.queuedSubtitle")}
        </span>
        <ChevronDown
          className={cn(
            "h-3.5 w-3.5 shrink-0 text-faint transition-transform",
            expanded && "rotate-180",
          )}
        />
      </button>

      {expanded ? (
        <div className="divide-y divide-border/70 border-t border-border/70">
          {items.map((item) => {
            const isEditing = editingId === item.id;
            const isBusy = busyId === item.id || item.id.startsWith("optimistic-");
            const attachmentCount = item.attachments?.length ?? 0;

            return (
              <div
                key={item.id}
                className="flex items-center gap-2 px-3 py-2 text-xs"
              >
                {isEditing ? (
                  <div className="flex min-w-0 flex-1 items-center gap-1.5">
                    <Input
                      value={draft}
                      autoFocus
                      disabled={isBusy}
                      onChange={(event) => setDraft(event.target.value)}
                      onKeyDown={(event) => {
                        if (isEnter(event)) {
                          event.preventDefault();
                          void commitEdit(item);
                        } else if (event.key === "Escape") {
                          event.preventDefault();
                          setEditingId(null);
                        }
                      }}
                      className="h-7 min-w-0 flex-1 text-xs"
                    />
                    <Button
                      variant="primary"
                      size="sm"
                      className="h-7 px-2 text-[11px]"
                      disabled={isBusy || !draft.trim()}
                      onClick={() => void commitEdit(item)}
                    >
                      {isBusy ? <Spinner className="h-3 w-3" /> : t("chat.queuedSave")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="h-7 px-2 text-[11px]"
                      disabled={isBusy}
                      onClick={() => setEditingId(null)}
                    >
                      {t("chat.queuedCancel")}
                    </Button>
                  </div>
                ) : (
                  <>
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      {attachmentCount > 0 ? (
                        <span
                          className="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-surface2 px-1.5 py-0.5 text-[10px] text-muted"
                          title={t("chat.queuedAttachments", { count: attachmentCount })}
                        >
                          <Paperclip className="h-2.5 w-2.5" />
                          {attachmentCount}
                        </span>
                      ) : null}
                      <span className="min-w-0 flex-1 truncate text-text">
                        {item.content ||
                          t("chat.queuedAttachments", { count: attachmentCount })}
                      </span>
                      {item.steer ? (
                        <Badge tone="accent" className="shrink-0 px-1.5 py-0 text-[10px]">
                          {t("chat.queuedSteering")}
                        </Badge>
                      ) : null}
                    </div>

                    <div className="flex shrink-0 items-center gap-0.5">
                      <Button
                        variant="ghost"
                        size="iconSm"
                        className={cn(
                          "h-7 w-7",
                          item.steer
                            ? "text-accent opacity-60"
                            : "text-muted hover:text-accent",
                        )}
                        disabled={isBusy || item.steer}
                        title={
                          item.steer
                            ? t("chat.queuedSteering")
                            : t("chat.queuedSteer")
                        }
                        aria-label={
                          item.steer
                            ? t("chat.queuedSteering")
                            : t("chat.queuedSteer")
                        }
                        onClick={() =>
                          void runAction(item.id, () => onSteer(item.id))
                        }
                      >
                        <ArrowRight className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="iconSm"
                        className="h-7 w-7 text-muted hover:text-text"
                        disabled={isBusy}
                        title={t("chat.queuedEdit")}
                        aria-label={t("chat.queuedEdit")}
                        onClick={() => startEdit(item)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                      </Button>
                      <Button
                        variant="ghost"
                        size="iconSm"
                        className="h-7 w-7 text-muted hover:text-danger"
                        disabled={isBusy}
                        title={t("chat.queuedDelete")}
                        aria-label={t("chat.queuedDelete")}
                        onClick={() =>
                          void runAction(item.id, () => onDelete(item.id))
                        }
                      >
                        {isBusy ? (
                          <Spinner className="h-3 w-3" />
                        ) : (
                          <Trash2 className="h-3.5 w-3.5" />
                        )}
                      </Button>
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
