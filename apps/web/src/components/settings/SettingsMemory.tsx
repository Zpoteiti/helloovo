import { isEnter } from "../../lib/keyboard";
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Brain,
  History,
  Pencil,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { api, errorText } from "../../lib/api";
import {
  appendMemoryLine,
  formatDateTime,
  parseMemorySections,
} from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { MemoryVersion } from "../../lib/types";
import { DeferredMarkdown } from "../DeferredMarkdown";
import { DreamCard } from "../automations/DreamCard";
import {
  Badge,
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  Spinner,
  Textarea,
} from "../ui";


export function SettingsMemory() {
  const { t, lang } = useI18n();
  const queryClient = useQueryClient();
  const memoryQuery = useQuery({
    queryKey: ["memory"],
    queryFn: api.getMemory,
    retry: false,
  });
  const automationsQuery = useQuery({
    queryKey: ["automations"],
    queryFn: api.getAutomations,
    retry: false,
  });
  const memory = memoryQuery.data;

  const [rememberText, setRememberText] = useState("");
  const [remembering, setRemembering] = useState(false);
  const [memoryNotice, setMemoryNotice] = useState<string | null>(null);
  const [memoryError, setMemoryError] = useState<string | null>(null);

  const [editingMemory, setEditingMemory] = useState(false);
  const [memoryDraft, setMemoryDraft] = useState("");
  const [savingMemory, setSavingMemory] = useState(false);

  const [soulDraft, setSoulDraft] = useState("");
  const [savingSoul, setSavingSoul] = useState(false);
  const [soulNotice, setSoulNotice] = useState<string | null>(null);
  const [soulError, setSoulError] = useState<string | null>(null);

  const [confirmRollback, setConfirmRollback] = useState<{
    doc: "memory" | "soul";
    version: number;
  } | null>(null);
  const [rollingBack, setRollingBack] = useState<string | null>(null);
  const [versionNotice, setVersionNotice] = useState<string | null>(null);

  useEffect(() => {
    if (!memory) return;
    if (!editingMemory) setMemoryDraft(memory.memory.content);
    setSoulDraft(memory.soul.content);
  }, [memory, editingMemory]);

  const sections = useMemo(
    () => parseMemorySections(memory?.memory.content ?? ""),
    [memory?.memory.content],
  );

  const versions = useMemo(() => {
    const list = [...(memory?.versions ?? [])];
    return list.sort((a: MemoryVersion, b: MemoryVersion) => {
      if (a.doc !== b.doc) return String(a.doc ?? "memory").localeCompare(String(b.doc ?? "memory"));
      return b.version - a.version;
    });
  }, [memory?.versions]);

  const invalidateMemory = () => queryClient.invalidateQueries({ queryKey: ["memory"] });

  const saveMemoryRaw = async (content: string, success: string) => {
    await api.putMemory(content);
    await invalidateMemory();
    setMemoryNotice(success);
    window.setTimeout(() => setMemoryNotice(null), 2500);
  };

  const handleRemember = async () => {
    const text = rememberText.trim();
    if (!text) return;
    setRemembering(true);
    setMemoryError(null);
    setMemoryNotice(null);
    try {
      const next = appendMemoryLine(memory?.memory.content ?? "", text);
      await saveMemoryRaw(next, t("settings.rememberSaved"));
      setRememberText("");
    } catch (err) {
      setMemoryError(errorText(err, t("common.error")));
    } finally {
      setRemembering(false);
    }
  };

  const handleSaveMemoryRaw = async () => {
    setSavingMemory(true);
    setMemoryError(null);
    setMemoryNotice(null);
    try {
      await saveMemoryRaw(memoryDraft, t("settings.memorySaved"));
      setEditingMemory(false);
    } catch (err) {
      setMemoryError(errorText(err, t("common.error")));
    } finally {
      setSavingMemory(false);
    }
  };

  const handleSaveSoul = async () => {
    setSavingSoul(true);
    setSoulError(null);
    setSoulNotice(null);
    try {
      await api.putSoul(soulDraft);
      await invalidateMemory();
      setSoulNotice(t("settings.soulSaved"));
      window.setTimeout(() => setSoulNotice(null), 2500);
    } catch (err) {
      setSoulError(errorText(err, t("common.error")));
    } finally {
      setSavingSoul(false);
    }
  };

  const handleRollback = async (doc: "memory" | "soul", version: number) => {
    setRollingBack(`${doc}-${version}`);
    setVersionNotice(null);
    setMemoryError(null);
    try {
      await api.rollbackMemory(doc, version);
      await invalidateMemory();
      setConfirmRollback(null);
      setVersionNotice(t("settings.rollbackDone"));
      window.setTimeout(() => setVersionNotice(null), 2500);
    } catch (err) {
      setMemoryError(errorText(err, t("common.error")));
    } finally {
      setRollingBack(null);
    }
  };

  if (memoryQuery.isLoading) {
    return (
      <div className="flex items-center gap-2 py-10 text-sm text-muted">
        <Spinner className="h-4 w-4" />
        {t("common.loading")}
      </div>
    );
  }

  if (memoryQuery.isError) {
    return <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>;
  }

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-muted">{t("settings.memoryDesc")}</p>
      {memoryError ? <InlineAlert tone="error">{memoryError}</InlineAlert> : null}

      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
              <Brain className="h-4 w-4" />
            </span>
            <div>
              <h3 className="flex items-center gap-2 text-sm font-semibold text-text">
                {t("settings.memoryFile")}
                <Badge tone="default">
                  {t("settings.version", { version: memory?.memory.version ?? 1 })}
                </Badge>
              </h3>
              <p className="mt-0.5 text-xs text-muted">{t("settings.memoryDesc")}</p>
            </div>
          </div>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => {
              setMemoryDraft(memory?.memory.content ?? "");
              setEditingMemory((prev) => !prev);
            }}
          >
            {editingMemory ? <X className="h-3.5 w-3.5" /> : <Pencil className="h-3.5 w-3.5" />}
            {editingMemory ? t("settings.cancelEdit") : t("settings.editMemory")}
          </Button>
        </div>

        {memoryNotice ? (
          <div className="mt-3">
            <InlineAlert tone="success">{memoryNotice}</InlineAlert>
          </div>
        ) : null}

        {editingMemory ? (
          <div className="mt-4 space-y-3">
            <Textarea
              value={memoryDraft}
              onChange={(event) => setMemoryDraft(event.target.value)}
              className="min-h-[240px] font-mono text-xs leading-relaxed"
            />
            <div className="flex justify-end gap-2">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => setEditingMemory(false)}
                disabled={savingMemory}
              >
                {t("settings.cancelEdit")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void handleSaveMemoryRaw()}
                disabled={savingMemory}
              >
                {savingMemory ? <Spinner className="h-3.5 w-3.5" /> : null}
                {t("settings.saveMemory")}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="mt-4 flex flex-wrap items-center gap-2">
              <Input
                value={rememberText}
                onChange={(event) => setRememberText(event.target.value)}
                placeholder={t("settings.rememberPlaceholder")}
                className="min-w-[200px] flex-1"
                onKeyDown={(event) => {
                  if (isEnter(event)) void handleRemember();
                }}
              />
              <Button
                variant="primary"
                size="md"
                onClick={() => void handleRemember()}
                disabled={remembering || !rememberText.trim()}
              >
                {remembering ? <Spinner className="h-3.5 w-3.5" /> : null}
                {t("settings.rememberBtn")}
              </Button>
            </div>
            <p className="mt-1.5 text-[11px] text-faint">{t("settings.rememberHint")}</p>

            <div className="mt-4">
              {sections.length === 0 || !memory?.memory.content.trim() ? (
                <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-xs text-muted">
                  {t("settings.memoryEmpty")}
                </p>
              ) : (
                <div className="grid gap-3 sm:grid-cols-2">
                  {sections.map((section, index) => (
                    <div
                      key={`${section.title}-${index}`}
                      className="rounded-xl border border-border bg-surface2/40 p-3.5"
                    >
                      <div className="mb-2 flex items-center gap-2">
                        <span className="h-1.5 w-1.5 rounded-full bg-accent" />
                        <h4 className="text-xs font-semibold tracking-wide text-text">
                          {section.title}
                        </h4>
                      </div>
                      {section.body ? (
                        <div className="[&_.prose-ovo]:text-[13px] [&_.prose-ovo]:leading-relaxed [&_.prose-ovo]:text-muted">
                          <DeferredMarkdown content={section.body} />
                        </div>
                      ) : (
                        <p className="text-xs text-faint">{t("common.noneYet")}</p>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </Card>

      <Card className="p-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
              <Sparkles className="h-4 w-4" />
            </span>
            <div>
              <h3 className="flex flex-wrap items-center gap-2 text-sm font-semibold text-text">
                {t("settings.soulFile")}
                <Badge tone="accent">{t("settings.soulUserOnly")}</Badge>
                <Badge tone="default">
                  {t("settings.version", { version: memory?.soul.version ?? 1 })}
                </Badge>
              </h3>
              <p className="mt-0.5 text-xs leading-relaxed text-muted">{t("settings.soulDesc")}</p>
            </div>
          </div>
        </div>
        {soulNotice ? (
          <div className="mt-3">
            <InlineAlert tone="success">{soulNotice}</InlineAlert>
          </div>
        ) : null}
        {soulError ? (
          <div className="mt-3">
            <InlineAlert tone="error">{soulError}</InlineAlert>
          </div>
        ) : null}
        <div className="mt-4 space-y-3">
          <Field hint={t("settings.soulNote")}>
            <Textarea
              value={soulDraft}
              onChange={(event) => setSoulDraft(event.target.value)}
              placeholder={t("settings.soulPlaceholder")}
              className="min-h-[150px] font-serif text-sm leading-relaxed"
            />
          </Field>
          <div className="flex justify-end">
            <Button
              variant="primary"
              size="sm"
              onClick={() => void handleSaveSoul()}
              disabled={savingSoul}
            >
              {savingSoul ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("settings.saveSoul")}
            </Button>
          </div>
        </div>
      </Card>

      <Card className="p-5">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-muted">
            <History className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-text">{t("settings.versionsTitle")}</h3>
            <p className="mt-0.5 text-xs text-muted">{t("settings.versionsDesc")}</p>
          </div>
        </div>

        {versionNotice ? (
          <div className="mt-3">
            <InlineAlert tone="success">{versionNotice}</InlineAlert>
          </div>
        ) : null}

        <div className="mt-4 space-y-2">
          {versions.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
              {t("settings.noVersions")}
            </p>
          ) : (
            versions.map((version) => {
              const doc: "memory" | "soul" = version.doc === "soul" ? "soul" : "memory";
              const key = `${doc}-${version.version}`;
              const isConfirming =
                confirmRollback?.doc === doc && confirmRollback.version === version.version;
              const preview =
                version.preview ||
                (version.content ? version.content.slice(0, 180) : "");
              return (
                <div
                  key={version.id ?? key}
                  className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border bg-surface2/40 px-3 py-2.5"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge tone={doc === "soul" ? "accent" : "default"}>
                        {doc === "soul" ? t("settings.soulDoc") : t("settings.memoryDoc")}
                      </Badge>
                      <span className="text-xs font-medium text-text">
                        {t("settings.version", { version: version.version })}
                      </span>
                      {version.createdAt ? (
                        <span className="text-[11px] text-faint">
                          {formatDateTime(version.createdAt, null, lang)}
                        </span>
                      ) : null}
                    </div>
                    {preview ? (
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted">
                        {preview}
                      </p>
                    ) : null}
                  </div>
                  {isConfirming ? (
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => void handleRollback(doc, version.version)}
                        disabled={rollingBack === key}
                      >
                        {rollingBack === key ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : (
                          <RotateCcw className="h-3.5 w-3.5" />
                        )}
                        {t("common.confirm")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmRollback(null)}>
                        {t("common.cancel")}
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="secondary"
                      onClick={() => setConfirmRollback({ doc, version: version.version })}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t("settings.rollback")}
                    </Button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </Card>

      <DreamCard config={automationsQuery.data?.dream} />
    </div>
  );
}
