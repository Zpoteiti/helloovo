import { Link } from "react-router";
import { Settings2 } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type {
  Attachment,
  ModelRef,
  PendingMessageItem,
  PermissionMode,
  Skill,
} from "../../lib/types";
import { Composer, type ComposerCommandHandler } from "./Composer";
import { QueuedMessagesBar } from "./QueuedMessagesBar";

export function ChatComposerBar({
  readOnly,
  hasNoModel,
  onSend,
  onStop,
  stopping,
  streaming,
  model,
  onModelChange,
  permissionMode,
  onPermissionModeChange,
  contextUsed,
  contextLimit,
  onCommand,
  skills,
  onAttach,
  initialText,
  onInitialTextConsumed,
  queuedMessages = [],
  onSteerQueued,
  onEditQueued,
  onDeleteQueued,
}: {
  readOnly: boolean;
  hasNoModel: boolean;
  onSend: (
    content: string,
    attachments: Attachment[],
    model: ModelRef | null,
    permissionMode: PermissionMode,
  ) => Promise<boolean>;
  onStop: () => void;
  stopping: boolean;
  streaming: boolean;
  model: ModelRef | null;
  onModelChange: (model: ModelRef | null) => void;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  contextUsed?: number;
  contextLimit?: number | null;
  onCommand: ComposerCommandHandler;
  skills: Skill[];
  onAttach: (file: File) => Promise<Attachment>;
  initialText?: string;
  onInitialTextConsumed?: () => void;
  queuedMessages?: PendingMessageItem[];
  onSteerQueued?: (pendingId: string) => Promise<void>;
  onEditQueued?: (pendingId: string, content: string) => Promise<void>;
  onDeleteQueued?: (pendingId: string) => Promise<void>;
}) {
  const { t } = useI18n();

  if (readOnly) {
    return (
      <div className="ovo-composer-bar shrink-0 border-t border-border bg-surface/60 px-4 py-3 text-center text-xs text-muted">
        {t("chat.channelReadonly")}
      </div>
    );
  }

  return (
    <div className="ovo-composer-bar shrink-0 border-t border-border bg-bg/85 px-2.5 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] backdrop-blur sm:px-4 sm:py-3">
      <div className="mx-auto w-full max-w-3xl">
        {hasNoModel ? (
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface2/60 px-3 py-2 text-xs text-muted">
            <span className="flex items-center gap-2">
              <Settings2 className="h-3.5 w-3.5 shrink-0" />
              {t("chat.noModelBanner")}
            </span>
            <Link
              to="/settings"
              className="font-medium text-accent underline-offset-2 hover:underline"
            >
              {t("settings.tabModels")}
            </Link>
          </div>
        ) : null}
        {queuedMessages.length > 0 && onSteerQueued && onEditQueued && onDeleteQueued ? (
          <QueuedMessagesBar
            items={queuedMessages}
            onSteer={onSteerQueued}
            onEdit={onEditQueued}
            onDelete={onDeleteQueued}
          />
        ) : null}
        <Composer
          onSend={onSend}
          onStop={onStop}
          stopping={stopping}
          streaming={streaming}
          model={model}
          onModelChange={onModelChange}
          permissionMode={permissionMode}
          onPermissionModeChange={onPermissionModeChange}
          contextUsed={contextUsed}
          contextLimit={contextLimit}
          onCommand={onCommand}
          skills={skills}
          onAttach={onAttach}
          initialText={initialText}
          onInitialTextConsumed={onInitialTextConsumed}
        />
      </div>
    </div>
  );
}
