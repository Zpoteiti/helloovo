import { isComposing } from "../../lib/keyboard";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, KeyboardEvent } from "react";
import {
  ChevronDown,
  CornerDownRight,
  Eye,
  FileText,
  HelpCircle,
  Minimize2,
  Paperclip,
  RotateCw,
  Send,
  ShieldCheck,
  Square,
  Undo2,
  WandSparkles,
  X,
  Zap,
} from "lucide-react";
import { BrowserDraftContext } from "../../lib/browserDraft";
import { attachmentRawUrl } from "../../lib/api";
import { formatBytes } from "../../lib/format";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import type {
  Attachment,
  ModelRef,
  PermissionMode,
  Skill,
} from "../../lib/types";
import { permissionLabelKey } from "../../lib/models";
import { ModelPicker } from "../ModelPicker";
import { SlashMenu } from "../SlashMenu";
import type { SlashItem } from "../SlashMenu";
import {
  composeMessageWithSkills,
  findActiveSlashToken,
  removeSlashToken,
  unpackChipToText,
} from "./slashTokens";
import { ContextRing } from "../ContextRing";
import { Button, Spinner, cn } from "../ui";

const PERMISSIONS: Array<{
  value: PermissionMode;
  icon: typeof Eye;
  titleKey: "chat.permissionReadOnly" | "chat.permissionAsk" | "chat.permissionTurbo";
  descKey:
    | "chat.permissionReadOnlyDesc"
    | "chat.permissionAskDesc"
    | "chat.permissionTurboDesc";
}> = [
  {
    value: "plan",
    icon: Eye,
    titleKey: permissionLabelKey("plan"),
    descKey: "chat.permissionReadOnlyDesc",
  },
  {
    value: "build",
    icon: ShieldCheck,
    titleKey: permissionLabelKey("build"),
    descKey: "chat.permissionAskDesc",
  },
  {
    value: "unrestricted",
    icon: Zap,
    titleKey: permissionLabelKey("unrestricted"),
    descKey: "chat.permissionTurboDesc",
  },
];

function slugifySkill(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "skill";
}

export interface ComposerCommandPayload {
  text: string;
  attachments: Attachment[];
}

export type ComposerCommandHandler = (
  command: string, payload: ComposerCommandPayload,
) => Promise<void | "retry-message">;

export function Composer({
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
  disabled = false,
  initialText,
  onInitialTextConsumed,
}: {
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
  disabled?: boolean;
  initialText?: string;
  onInitialTextConsumed?: () => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [caret, setCaret] = useState(0);
  const [pendingCommand, setPendingCommand] = useState<SlashItem | null>(null);
  const [selectedSkills, setSelectedSkills] = useState<SlashItem[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashClosed, setSlashClosed] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const permissionRef = useClickOutside<HTMLDivElement>(
    () => setPermissionOpen(false),
    permissionOpen,
  );

  const browserDraft = useContext(BrowserDraftContext);
  useEffect(() => browserDraft?.attach((excerpt) => {
    setText((current) => current ? `${current}\n\n${excerpt}` : excerpt);
    setSlashClosed(true);
    textareaRef.current?.focus();
  }), [browserDraft]);

  useEffect(() => {
    if (initialText) {
      setText(initialText);
      onInitialTextConsumed?.();
      textareaRef.current?.focus();
    }
  }, [initialText, onInitialTextConsumed]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 200)}px`;
  }, [text]);

  const commandItems = useMemo<SlashItem[]>(
    () => [
      {
        id: "cmd-new",
        command: "/new",
        label: "new",
        description: t("chat.slashNewTitle"),
        kind: "command",
        icon: <RotateCw className="h-3.5 w-3.5" />,
      },
      {
        id: "cmd-btw",
        command: "/btw",
        label: "btw",
        description: t("chat.slashBtwTitle"),
        kind: "command",
        icon: <CornerDownRight className="h-3.5 w-3.5" />,
      },
      {
        id: "cmd-compact",
        command: "/compact",
        label: "compact",
        description: t("chat.slashCompactTitle"),
        kind: "command",
        icon: <Minimize2 className="h-3.5 w-3.5" />,
      },
      {
        id: "cmd-undo",
        command: "/undo",
        label: "undo",
        description: t("chat.slashUndoTitle"),
        kind: "command",
        icon: <Undo2 className="h-3.5 w-3.5" />,
      },
      {
        id: "cmd-help",
        command: "/help",
        label: "help",
        description: t("chat.slashHelpTitle"),
        kind: "command",
        icon: <HelpCircle className="h-3.5 w-3.5" />,
      },
    ],
    [t],
  );

  const skillItems = useMemo<SlashItem[]>(() => {
    const seen = new Set<string>();
    const result: SlashItem[] = [];
    for (const skill of skills) {
      const slug = slugifySkill(skill.name);
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      result.push({
        id: `skill-${slug}`,
        command: `/${slug}`,
        label: skill.name,
        description: skill.description || t("mcp.skill"),
        kind: "skill",
      });
    }
    return result;
  }, [skills, t]);

  const activeSlashToken = useMemo(() => findActiveSlashToken(text, caret), [text, caret]);
  const slashItems = useMemo(() => {
    if (!activeSlashToken) return [];
    const selectedSkillIds = new Set(selectedSkills.map((s) => s.id));
    // Enforce at most one session command chip per message (prevents `/compact /new`).
    const availableCommands = pendingCommand ? [] : commandItems;
    const availableSkills = skillItems.filter((item) => !selectedSkillIds.has(item.id));
    const all = [...availableCommands, ...availableSkills];
    if (!activeSlashToken.query) return all;
    return all.filter((item) => {
      const hay = `${item.command} ${item.label} ${item.description}`.toLowerCase();
      return hay.includes(activeSlashToken.query);
    });
  }, [activeSlashToken, commandItems, skillItems, pendingCommand, selectedSkills]);

  const slashMenuOpen = activeSlashToken !== null && !slashClosed && !disabled;
  const activeIndex = slashItems.length > 0 ? slashIndex % slashItems.length : 0;

  useEffect(() => {
    setSlashIndex(0);
    setSlashClosed(false);
  }, [text, caret]);

  const restoreCaret = (pos: number) => {
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(pos, pos);
    });
  };

  const selectSlash = (item: SlashItem) => {
    if (activeSlashToken) {
      const removed = removeSlashToken(text, activeSlashToken);
      setText(removed.text);
      setCaret(removed.caret);
      restoreCaret(removed.caret);
    } else {
      restoreCaret(caret);
    }
    if (item.kind === "command") {
      if (!pendingCommand) {
        setPendingCommand(item);
      }
    } else {
      setSelectedSkills((prev) =>
        prev.some((existing) => existing.id === item.id) ? prev : [...prev, item],
      );
    }
    setSlashClosed(true);
  };

  const handleSend = async () => {
    if (disabled || attaching || submitting) return;
    const composed = composeMessageWithSkills(selectedSkills.map(s => s.command), text);
    if (!pendingCommand && !composed && attachments.length === 0) return;

    // Clear only the submitted draft. Edits and browser excerpts arriving during the request belong to the next turn.
    setPendingCommand(null);
    setSelectedSkills([]);
    setText("");
    setCaret(0);
    setAttachments([]);
    setAttachError(null);
    setSlashClosed(false);
    setSubmitting(true);
    const restore = () => {
      setText(current => [text, current].filter(Boolean).join("\n\n"));
      setCaret(current => current || text.length);
      setSelectedSkills(current => [...selectedSkills, ...current.filter(s => !selectedSkills.some(old => old.id === s.id))]);
      setAttachments(current => [...attachments, ...current.filter(a => !attachments.some(old => old.storageKey === a.storageKey))]);
    };
    try {
      if (pendingCommand) {
        const result = await onCommand(pendingCommand.command, { text: composed, attachments });
        if (result === "retry-message") restore();
      } else if (!await onSend(composed, attachments, model, permissionMode)) {
        restore();
      }
    } catch (error) {
      // ChatPage displays the request error. Only restore the command if the command itself failed.
      console.warn("Chat submission failed", error instanceof Error ? error.name : typeof error);
      setPendingCommand(current => current ?? pendingCommand);
      restore();
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || isComposing(event)) return;
    if (slashMenuOpen) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setSlashIndex((prev) => (slashItems.length ? (prev + 1) % slashItems.length : 0));
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setSlashIndex((prev) =>
          slashItems.length ? (prev - 1 + slashItems.length) % slashItems.length : 0,
        );
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        setSlashClosed(true);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && slashItems.length > 0) {
        event.preventDefault();
        const item = slashItems[activeIndex];
        if (item) selectSlash(item);
        return;
      }
    }
    if (
      event.key === "Backspace" &&
      event.currentTarget.selectionStart === 0 &&
      event.currentTarget.selectionEnd === 0 &&
      (selectedSkills.length > 0 || pendingCommand !== null)
    ) {
      event.preventDefault();
      if (selectedSkills.length > 0) {
        const lastSkill = selectedSkills[selectedSkills.length - 1]!;
        setSelectedSkills((prev) => prev.slice(0, -1));
        const unpacked = unpackChipToText(lastSkill.command, text);
        setText(unpacked.text);
        setCaret(unpacked.caret);
        restoreCaret(unpacked.caret);
      } else if (pendingCommand) {
        const unpacked = unpackChipToText(pendingCommand.command, text);
        setPendingCommand(null);
        setText(unpacked.text);
        setCaret(unpacked.caret);
        restoreCaret(unpacked.caret);
      }
      return;
    }
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void handleSend();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(event.clipboardData?.items ?? []);
    const files: File[] = [];
    for (const item of items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    const dt = new DataTransfer();
    for (const file of files) dt.items.add(file);
    void handleFiles(dt.files);
  };

  const handleFiles = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setAttaching(true);
    setAttachError(null);
    try {
      for (const file of Array.from(files)) {
        try {
          const attachment = await onAttach(file);
          setAttachments((prev) => [...prev, attachment]);
        } catch (error) {
          setAttachError(error instanceof Error ? error.message : t("chat.attachFailed"));
        }
      }
    } finally {
      setAttaching(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const permission = PERMISSIONS.find((item) => item.value === permissionMode) ?? PERMISSIONS[1]!;
  const PermissionIcon = permission.icon;
  const hasDraft =
    pendingCommand !== null ||
    selectedSkills.length > 0 ||
    text.trim().length > 0 ||
    attachments.length > 0;
  const canSend = hasDraft && !disabled && !attaching;
  const showStopButton = streaming && !hasDraft;
  const placeholderText = pendingCommand
    ? pendingCommand.command === "/compact"
      ? t("chat.slashCompactPlaceholder")
      : pendingCommand.command === "/new"
        ? t("chat.slashNewPlaceholder")
        : pendingCommand.command === "/btw"
          ? t("chat.slashBtwPlaceholder")
          : t("chat.slashRunPlaceholder", { command: pendingCommand.command })
    : t("chat.placeholder");

  return (
    <div className="relative w-full" data-ovo-composer="1">
      {attachError ? (
        <p className="mb-2 rounded-lg border border-danger/25 bg-danger/10 px-3 py-1.5 text-xs text-danger">
          {attachError}
        </p>
      ) : null}
      <div
        className={cn(
          "relative rounded-2xl border border-border bg-surface shadow-lg shadow-black/20 transition-colors focus-within:border-accent/40",
          disabled && "opacity-60",
        )}
      >
        {slashMenuOpen ? (
          <SlashMenu
            items={slashItems}
            activeIndex={activeIndex}
            onHover={setSlashIndex}
            onSelect={selectSlash}
          />
        ) : null}

        {attachments.length > 0 ? (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {attachments.map((attachment) => {
              const isImg = attachment.mimeType.startsWith("image/");
              const isPdf =
                attachment.mimeType.toLowerCase() === "application/pdf" ||
                attachment.filename.toLowerCase().endsWith(".pdf");
              const remove = () =>
                setAttachments((prev) =>
                  prev.filter((item) => item.storageKey !== attachment.storageKey),
                );
              if (isImg) {
                return (
                  <div
                    key={attachment.storageKey}
                    className="group relative h-16 w-16 shrink-0 overflow-hidden rounded-xl border border-border bg-surface2"
                    title={attachment.filename}
                  >
                    <img
                      src={attachmentRawUrl(attachment.storageKey)}
                      alt={attachment.filename}
                      className="h-full w-full object-cover"
                    />
                    <button
                      type="button"
                      onClick={remove}
                      className="absolute top-1 right-1 flex h-5 w-5 cursor-pointer items-center justify-center rounded-full bg-black/70 text-white transition-opacity hover:bg-black/90 sm:opacity-0 sm:group-hover:opacity-100"
                      title={t("chat.removeAttachment")}
                      aria-label={t("chat.removeAttachment")}
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                );
              }
              return (
                <span
                  key={attachment.storageKey}
                  className="inline-flex max-w-full items-center gap-2 rounded-xl border border-border bg-surface2 px-2.5 py-1.5 text-[11px] text-text"
                >
                  <span
                    className={cn(
                      "flex h-6 w-6 shrink-0 items-center justify-center rounded-md border text-[9px] font-bold",
                      isPdf
                        ? "border-danger/30 bg-danger/10 text-danger"
                        : "border-border bg-surface text-accent",
                    )}
                  >
                    {isPdf ? "PDF" : <FileText className="h-3.5 w-3.5" />}
                  </span>
                  <span className="max-w-[160px] truncate font-medium">
                    {attachment.filename}
                  </span>
                  <span className="shrink-0 text-faint">
                    {formatBytes(attachment.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    onClick={remove}
                    className="ml-0.5 flex h-4 w-4 cursor-pointer items-center justify-center rounded text-faint hover:bg-surface3 hover:text-text"
                    title={t("chat.removeAttachment")}
                    aria-label={t("chat.removeAttachment")}
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              );
            })}
          </div>
        ) : null}

        {pendingCommand || selectedSkills.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5 px-3 pt-2.5 sm:px-4 sm:pt-3">
            {pendingCommand ? (
              <span
                data-ovo-command-chip={pendingCommand.label}
                className="inline-flex items-center gap-1.5 rounded-lg border border-accent/35 bg-accent/12 px-2 py-0.5 text-xs font-medium text-accent"
              >
                {pendingCommand.icon}
                <span className="font-mono">{pendingCommand.label}</span>
                <button
                  type="button"
                  onClick={() => {
                    setPendingCommand(null);
                    restoreCaret(caret);
                  }}
                  aria-label={t("chat.slashRemoveChip", { label: pendingCommand.command })}
                  className="ml-0.5 flex h-4 w-4 cursor-pointer items-center justify-center rounded text-accent/70 hover:bg-accent/15 hover:text-accent"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ) : null}
            {selectedSkills.map((skill) => (
              <span
                key={skill.id}
                data-ovo-skill-chip={skill.label}
                className="inline-flex items-center gap-1 rounded-lg border border-border-strong bg-surface2 px-2 py-0.5 text-xs font-medium text-text"
              >
                <WandSparkles className="h-3 w-3 shrink-0 text-accent" />
                <span className="max-w-[160px] truncate">{skill.label}</span>
                <button
                  type="button"
                  onClick={() => {
                    setSelectedSkills((prev) => prev.filter((item) => item.id !== skill.id));
                    restoreCaret(caret);
                  }}
                  aria-label={t("chat.slashRemoveChip", { label: skill.command })}
                  className="ml-0.5 flex h-4 w-4 cursor-pointer items-center justify-center rounded text-faint hover:bg-surface3 hover:text-text"
                >
                  <X className="h-3 w-3" />
                </button>
              </span>
            ))}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          value={text}
          onChange={(event) => {
            setText(event.target.value);
            setCaret(event.target.selectionStart ?? event.target.value.length);
          }}
          onClick={(event) => {
            setCaret(event.currentTarget.selectionStart ?? 0);
          }}
          onKeyUp={(event) => {
            setCaret(event.currentTarget.selectionStart ?? 0);
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          rows={1}
          disabled={disabled}
          placeholder={placeholderText}
          className={cn(
            "max-h-[200px] w-full resize-none bg-transparent px-3 pb-1 text-sm leading-relaxed text-text placeholder:text-faint focus:outline-none disabled:cursor-not-allowed sm:px-4",
            pendingCommand || selectedSkills.length > 0 ? "pt-1.5" : "pt-2.5 sm:pt-3.5",
          )}
        />

        <div className="flex flex-nowrap items-center gap-1 px-2 pt-1 pb-2 sm:px-2.5 sm:pb-2.5">
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={(event) => void handleFiles(event.target.files)}
          />
          <Button
            variant="ghost"
            size="iconSm"
            onClick={() => fileInputRef.current?.click()}
            disabled={attaching || disabled}
            title={t("chat.attach")}
            aria-label={t("chat.attach")}
          >
            {attaching ? <Spinner className="h-4 w-4" /> : <Paperclip className="h-4 w-4" />}
          </Button>

          <ModelPicker
            capability="chat"
            value={model}
            onChange={onModelChange}
            placement="top"
            align="left"
            showCapabilityFilter={false}
            showReasoning
            className="min-w-0 shrink [&>button]:max-w-full"
          />

          <div ref={permissionRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setPermissionOpen((prev) => !prev)}
              disabled={disabled}
              title={t("chat.permissionMode")}
              aria-label={t("chat.permissionMode")}
              className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-border bg-surface2 px-1.5 text-xs text-muted transition-colors hover:border-border-strong hover:text-text disabled:cursor-not-allowed disabled:opacity-50 sm:gap-1.5 sm:px-2"
            >
              <PermissionIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="hidden whitespace-nowrap sm:inline">{t(permission.titleKey)}</span>
              <ChevronDown
                className={cn("hidden h-3 w-3 text-faint transition-transform sm:inline", permissionOpen && "rotate-180")}
              />
            </button>
            {permissionOpen ? (
              <div className="animate-fade-up absolute bottom-full left-0 z-50 mb-2 w-64 rounded-xl border border-border bg-surface p-1.5 shadow-2xl shadow-black/40">
                {PERMISSIONS.map((item) => {
                  const Icon = item.icon;
                  const active = item.value === permissionMode;
                  return (
                    <button
                      key={item.value}
                      type="button"
                      onClick={() => {
                        onPermissionModeChange(item.value);
                        setPermissionOpen(false);
                      }}
                      className={cn(
                        "flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors",
                        active ? "bg-accent/10" : "hover:bg-surface2",
                      )}
                    >
                      <Icon
                        className={cn(
                          "mt-0.5 h-3.5 w-3.5 shrink-0",
                          active ? "text-accent" : "text-muted",
                        )}
                      />
                      <span className="min-w-0">
                        <span
                          className={cn(
                            "block text-xs font-medium",
                            active ? "text-accent" : "text-text",
                          )}
                        >
                          {t(item.titleKey)}
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-relaxed text-faint">
                          {t(item.descKey)}
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>

          <span className="flex-1" />

          <ContextRing used={contextUsed} limit={contextLimit} />

          {showStopButton ? (
            <Button
              variant="danger"
              size="icon"
              onClick={onStop}
              disabled={stopping}
              aria-busy={stopping}
              title={t("chat.stopGenerating")}
              aria-label={t("chat.stopGenerating")}
              className="h-8 w-8 shrink-0 rounded-xl sm:h-9 sm:w-9"
            >
              {stopping ? <Spinner className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5 fill-current" />}
            </Button>
          ) : (
            <Button
              variant="primary"
              size="icon"
              onClick={() => void handleSend()}
              disabled={!canSend || submitting}
              title={
                streaming
                  ? t("chat.queuedSendWhileRunning")
                  : t("chat.sendMessage")
              }
              aria-label={
                streaming
                  ? t("chat.queuedSendWhileRunning")
                  : t("chat.sendMessage")
              }
              className="h-8 w-8 shrink-0 rounded-xl sm:h-9 sm:w-9"
            >
              {submitting ? <Spinner className="h-4 w-4" /> : <Send className="h-4 w-4" />}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
