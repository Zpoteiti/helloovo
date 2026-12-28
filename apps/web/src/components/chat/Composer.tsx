import { useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, KeyboardEvent } from "react";
import {
  Brain,
  ChevronDown,
  Eye,
  FileText,
  Paperclip,
  Send,
  ShieldCheck,
  Square,
  X,
  Zap,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../../lib/api";
import { formatBytes } from "../../lib/format";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import type {
  Attachment,
  ModelRef,
  PermissionMode,
  ReasoningTier,
  Skill,
} from "../../lib/types";
import { permissionLabelKey, resolveReasoningTiersForModel } from "../../lib/models";
import { ModelPicker } from "../ModelPicker";
import { SlashMenu } from "../SlashMenu";
import type { SlashItem } from "../SlashMenu";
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

const REASONING_TIERS: Array<{
  value: ReasoningTier;
  labelKey:
    | "chat.reasoningDefault"
    | "chat.reasoningNone"
    | "chat.reasoningMinimal"
    | "chat.reasoningLow"
    | "chat.reasoningMedium"
    | "chat.reasoningHigh"
    | "chat.reasoningXhigh"
    | "chat.reasoningMax";
}> = [
  { value: "provider-default", labelKey: "chat.reasoningDefault" },
  { value: "none", labelKey: "chat.reasoningNone" },
  { value: "minimal", labelKey: "chat.reasoningMinimal" },
  { value: "low", labelKey: "chat.reasoningLow" },
  { value: "medium", labelKey: "chat.reasoningMedium" },
  { value: "high", labelKey: "chat.reasoningHigh" },
  { value: "xhigh", labelKey: "chat.reasoningXhigh" },
  { value: "max", labelKey: "chat.reasoningMax" },
];

function slugifySkill(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "skill";
}

export function Composer({
  onSend,
  onStop,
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
  streaming: boolean;
  model: ModelRef | null;
  onModelChange: (model: ModelRef | null) => void;
  permissionMode: PermissionMode;
  onPermissionModeChange: (mode: PermissionMode) => void;
  contextUsed?: number;
  contextLimit?: number | null;
  onCommand: (command: string) => void;
  skills: Skill[];
  onAttach: (file: File) => Promise<Attachment>;
  disabled?: boolean;
  initialText?: string;
  onInitialTextConsumed?: () => void;
}) {
  const { t } = useI18n();
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [attaching, setAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashClosed, setSlashClosed] = useState(false);
  const [reasoningOpen, setReasoningOpen] = useState(false);
  const [permissionOpen, setPermissionOpen] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const composingRef = useRef(false);
  const reasoningRef = useClickOutside<HTMLDivElement>(
    () => setReasoningOpen(false),
    reasoningOpen,
  );
  const permissionRef = useClickOutside<HTMLDivElement>(
    () => setPermissionOpen(false),
    permissionOpen,
  );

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
      },
      {
        id: "cmd-btw",
        command: "/btw",
        label: "btw",
        description: t("chat.slashBtwTitle"),
        kind: "command",
      },
      {
        id: "cmd-compact",
        command: "/compact",
        label: "compact",
        description: t("chat.slashCompactTitle"),
        kind: "command",
      },
      {
        id: "cmd-undo",
        command: "/undo",
        label: "undo",
        description: t("chat.slashUndoTitle"),
        kind: "command",
      },
      {
        id: "cmd-help",
        command: "/help",
        label: "help",
        description: t("chat.slashHelpTitle"),
        kind: "command",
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

  const slashQuery = text.startsWith("/") && !/\s/.test(text) ? text.slice(1).toLowerCase() : null;
  const slashItems = useMemo(() => {
    if (slashQuery === null) return [];
    const all = [...commandItems, ...skillItems];
    if (!slashQuery) return all;
    return all.filter((item) => {
      const hay = `${item.command} ${item.label} ${item.description}`.toLowerCase();
      return hay.includes(slashQuery);
    });
  }, [slashQuery, commandItems, skillItems]);

  const slashMenuOpen = slashQuery !== null && !slashClosed && !disabled;
  const activeIndex = slashItems.length > 0 ? slashIndex % slashItems.length : 0;

  useEffect(() => {
    setSlashIndex(0);
    setSlashClosed(false);
  }, [text]);

  const selectSlash = (item: SlashItem) => {
    if (item.kind === "command") {
      setText("");
      setSlashClosed(false);
      onCommand(item.command);
    } else {
      setText(`${item.command} `);
      setSlashClosed(true);
      textareaRef.current?.focus();
    }
  };

  const handleSend = async () => {
    if (disabled || submitting) return;
    const content = text.trim();
    if (!content && attachments.length === 0) return;
    const wasStreaming = streaming;
    if (wasStreaming) {
      setText("");
      setAttachments([]);
      setAttachError(null);
      setSlashClosed(false);
    }
    setSubmitting(true);
    try {
      const safeModel = model ? { ...model, reasoning: safeReasoning } : null;
      const accepted = await onSend(content, attachments, safeModel, permissionMode);
      if (accepted && !wasStreaming) {
        setText("");
        setAttachments([]);
        setAttachError(null);
        setSlashClosed(false);
      } else if (!accepted && wasStreaming) {
        setText(content);
        setAttachments(attachments);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || event.nativeEvent.isComposing) return;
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

  const credentialsQuery = useQuery({
    queryKey: ["credentials"],
    queryFn: api.getCredentials,
    staleTime: 60_000,
    enabled: Boolean(model),
    retry: false,
  });

  const catalogQuery = useQuery({
    queryKey: ["catalog", "chat"],
    queryFn: () => api.getCatalog("chat"),
    staleTime: 10 * 60_000,
    enabled: Boolean(model),
    retry: false,
  });

  const selectedCredential = useMemo(() => {
    if (!model || !credentialsQuery.data) return null;
    const all = [
      ...credentialsQuery.data.personal,
      ...credentialsQuery.data.orgs.flatMap((org) => org.credentials),
    ];
    return all.find((cred) => cred.id === model.credentialId) ?? null;
  }, [model, credentialsQuery.data]);

  const availableReasoningTiers = useMemo(() => {
    if (!model) return [];
    const allowed = new Set(
      resolveReasoningTiersForModel(
        model.modelId,
        selectedCredential,
        catalogQuery.data ?? [],
      ),
    );
    return REASONING_TIERS.filter((item) => allowed.has(item.value));
  }, [model, selectedCredential, catalogQuery.data]);

  const currentReasoning = model?.reasoning ?? "provider-default";
  const safeReasoning = availableReasoningTiers.some((item) => item.value === currentReasoning)
    ? currentReasoning
    : "provider-default";
  const reasoningItem =
    availableReasoningTiers.find((item) => item.value === safeReasoning) ?? REASONING_TIERS[0]!;
  const permission = PERMISSIONS.find((item) => item.value === permissionMode) ?? PERMISSIONS[1]!;
  const PermissionIcon = permission.icon;
  const hasDraft = text.trim().length > 0 || attachments.length > 0;
  const canSend = hasDraft && !disabled;
  const showStopButton = streaming && !hasDraft;

  return (
    <div className="relative w-full">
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
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {attachments.map((attachment) => (
              <span
                key={attachment.storageKey}
                className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2 py-1 text-[11px] text-text"
              >
                <FileText className="h-3.5 w-3.5 shrink-0 text-accent" />
                <span className="max-w-[180px] truncate">{attachment.filename}</span>
                <span className="shrink-0 text-faint">{formatBytes(attachment.sizeBytes)}</span>
                <button
                  type="button"
                  onClick={() =>
                    setAttachments((prev) =>
                      prev.filter((item) => item.storageKey !== attachment.storageKey),
                    )
                  }
                  className="ml-0.5 flex h-4 w-4 cursor-pointer items-center justify-center rounded text-faint hover:bg-surface3 hover:text-text"
                  title={t("chat.removeAttachment")}
                  aria-label={t("chat.removeAttachment")}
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
          onChange={(event) => setText(event.target.value)}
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
          placeholder={t("chat.placeholder")}
          className="max-h-[200px] w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-sm leading-relaxed text-text placeholder:text-faint focus:outline-none disabled:cursor-not-allowed sm:px-4 sm:pt-3.5"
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
            className="min-w-0 shrink [&>button]:max-w-full"
          />

          {model && availableReasoningTiers.length > 1 ? (
            <div ref={reasoningRef} className="relative">
              <button
                type="button"
                onClick={() => setReasoningOpen((prev) => !prev)}
                disabled={disabled}
                title={t("chat.reasoningLabel")}
                className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2 text-xs text-muted transition-colors hover:border-border-strong hover:text-text disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Brain
                  className={cn(
                    "h-3.5 w-3.5 shrink-0",
                    safeReasoning !== "provider-default" && safeReasoning !== "none"
                      ? "text-accent"
                      : "text-muted",
                  )}
                />
                <span className="hidden whitespace-nowrap sm:inline">
                  {t(reasoningItem.labelKey)}
                </span>
                <ChevronDown
                  className={cn(
                    "h-3 w-3 text-faint transition-transform",
                    reasoningOpen && "rotate-180",
                  )}
                />
              </button>
              {reasoningOpen ? (
                <div className="animate-fade-up absolute bottom-full left-0 z-50 mb-2 w-44 rounded-xl border border-border bg-surface p-1.5 shadow-2xl shadow-black/40">
                  <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-faint uppercase">
                    {t("chat.reasoningLabel")}
                  </p>
                  {availableReasoningTiers.map((item) => {
                    const active = item.value === safeReasoning;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => {
                          onModelChange({ ...model, reasoning: item.value });
                          setReasoningOpen(false);
                        }}
                        className={cn(
                          "flex w-full cursor-pointer items-center rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors",
                          active
                            ? "bg-accent/10 font-medium text-accent"
                            : "text-text hover:bg-surface2",
                        )}
                      >
                        {t(item.labelKey)}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>
          ) : null}

          <div ref={permissionRef} className="relative">
            <button
              type="button"
              onClick={() => setPermissionOpen((prev) => !prev)}
              disabled={disabled}
              title={t("chat.permissionMode")}
              className="inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2 text-xs text-muted transition-colors hover:border-border-strong hover:text-text disabled:cursor-not-allowed disabled:opacity-50"
            >
              <PermissionIcon className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="hidden whitespace-nowrap sm:inline">{t(permission.titleKey)}</span>
              <ChevronDown
                className={cn("h-3 w-3 text-faint transition-transform", permissionOpen && "rotate-180")}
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
              title={t("chat.stopGenerating")}
              aria-label={t("chat.stopGenerating")}
              className="h-8 w-8 shrink-0 rounded-xl sm:h-9 sm:w-9"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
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
