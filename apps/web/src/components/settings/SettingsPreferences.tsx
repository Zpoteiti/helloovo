import { useEffect, useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Globe, Languages, Moon, Palette, Sun } from "lucide-react";
import { api } from "../../lib/api";
import { sessionQuery, useAuth } from "../../lib/auth";
import { getBrowserTimezone } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { Language } from "../../lib/i18n";
import { useTheme } from "../../lib/theme";
import { Button, Card, Field, InlineAlert, Select, Spinner, cn } from "../ui";
import { SavedApprovalsCard } from "./SavedApprovalsCard";

const COMMON_TIMEZONES = [
  "UTC",
  "Pacific/Honolulu",
  "America/Anchorage",
  "America/Los_Angeles",
  "America/Denver",
  "America/Chicago",
  "America/New_York",
  "America/Toronto",
  "America/Mexico_City",
  "America/Sao_Paulo",
  "America/Argentina/Buenos_Aires",
  "Europe/London",
  "Europe/Dublin",
  "Europe/Lisbon",
  "Europe/Paris",
  "Europe/Berlin",
  "Europe/Madrid",
  "Europe/Rome",
  "Europe/Amsterdam",
  "Europe/Stockholm",
  "Europe/Warsaw",
  "Europe/Athens",
  "Europe/Istanbul",
  "Europe/Moscow",
  "Africa/Cairo",
  "Africa/Lagos",
  "Africa/Johannesburg",
  "Asia/Jerusalem",
  "Asia/Dubai",
  "Asia/Karachi",
  "Asia/Kolkata",
  "Asia/Dhaka",
  "Asia/Bangkok",
  "Asia/Jakarta",
  "Asia/Shanghai",
  "Asia/Hong_Kong",
  "Asia/Taipei",
  "Asia/Singapore",
  "Asia/Manila",
  "Asia/Seoul",
  "Asia/Tokyo",
  "Australia/Perth",
  "Australia/Sydney",
  "Pacific/Auckland",
];

export function SettingsPreferences() {
  const { t, lang, setLang } = useI18n();
  const { theme, setTheme } = useTheme();
  const { me, updateMe } = useAuth();
  const client = useQueryClient();
  const detected = useMemo(() => getBrowserTimezone(), []);
  const [timezone, setTimezone] = useState(me?.timezone || detected);
  const [savingTz, setSavingTz] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (me?.timezone) setTimezone(me.timezone);
  }, [me?.timezone]);

  const timezoneOptions = useMemo(() => {
    const set = new Set(COMMON_TIMEZONES);
    set.add(detected);
    set.add(timezone);
    return Array.from(set);
  }, [detected, timezone]);

  const handleTimezone = async (next: string) => {
    setTimezone(next);
    setSavingTz(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await api.patchMe({ timezone: next });
      updateMe((current) => ({ ...current, timezone: updated.timezone }));
      setNotice(t("common.saved"));
      window.setTimeout(() => setNotice(null), 2200);
    } catch (err) {
      setTimezone(me?.timezone || detected);
      setError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setSavingTz(false);
    }
  };

  const language = useMutation({
    scope: { id: `language:${me?.user.id}` },
    mutationFn: async (next: Language) => {
      if (me && client.getQueryData(sessionQuery.queryKey)?.user.id === me.user.id) {
        const updated = await api.patchMe({ language: next });
        updateMe((current) => ({ ...current, language: updated.language }));
      }
    },
    onError: (err) => setError(err.message),
  });

  const handleLanguage = (next: Language) => {
    setLang(next);
    setError(null);
    setNotice(null);
    language.mutate(next);
  };

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-muted">{t("settings.preferencesDesc")}</p>
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

      <Card className="divide-y divide-border">
        <div className="p-5">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
              <Globe className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-sm font-semibold text-text">{t("settings.timezone")}</h3>
                  <p className="mt-0.5 text-xs text-muted">{t("settings.timezoneDesc")}</p>
                </div>
                {savingTz ? <Spinner className="h-4 w-4 text-muted" /> : null}
              </div>
              <div className="mt-3 flex flex-wrap items-start gap-2">
                <div className="w-full max-w-sm">
                  <Field
                    hint={`${t("settings.timezoneAuto")}: ${detected}`}
                  >
                    <Select
                      value={timezone}
                      onChange={(event) => void handleTimezone(event.target.value)}
                      disabled={savingTz}
                    >
                      {timezoneOptions.map((zone) => (
                        <option key={zone} value={zone}>
                          {zone}
                        </option>
                      ))}
                    </Select>
                  </Field>
                </div>
                {timezone !== detected ? (
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleTimezone(detected)}
                    disabled={savingTz}
                    className="h-9"
                  >
                    {t("settings.useDetectedTimezone")}
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>

        <div className="p-5">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
              <Languages className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-text">{t("settings.language")}</h3>
              <p className="mt-0.5 text-xs text-muted">{t("settings.languageDesc")}</p>
              <div className="mt-3 grid max-w-md grid-cols-2 gap-2">
                {(
                  [
                    { value: "en", label: t("settings.languageEn"), sub: "English" },
                    { value: "zh", label: t("settings.languageZh"), sub: "中文" },
                  ] as Array<{ value: Language; label: string; sub: string }>
                ).map((option) => {
                  const active = lang === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => handleLanguage(option.value)}
                      className={cn(
                        "cursor-pointer rounded-xl border px-3.5 py-2.5 text-left transition-colors",
                        active
                          ? "border-accent/40 bg-accent/10"
                          : "border-border bg-surface2/40 hover:border-border-strong",
                      )}
                    >
                      <span
                        className={cn(
                          "block text-sm font-medium",
                          active ? "text-accent" : "text-text",
                        )}
                      >
                        {option.label}
                      </span>
                      <span className="mt-0.5 block text-[11px] text-faint">{option.sub}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>

        <div className="p-5">
          <div className="flex items-start gap-3">
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
              <Palette className="h-4 w-4" />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-sm font-semibold text-text">{t("settings.theme")}</h3>
              <p className="mt-0.5 text-xs text-muted">{t("settings.themeDesc")}</p>
              <div className="mt-3 grid max-w-md grid-cols-2 gap-2">
                {(
                  [
                    { value: "dark", label: t("settings.themeDark"), icon: Moon },
                    { value: "light", label: t("settings.themeLight"), icon: Sun },
                  ] as Array<{ value: "dark" | "light"; label: string; icon: typeof Moon }>
                ).map((option) => {
                  const Icon = option.icon;
                  const active = theme === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => setTheme(option.value)}
                      className={cn(
                        "flex cursor-pointer items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition-colors",
                        active
                          ? "border-accent/40 bg-accent/10"
                          : "border-border bg-surface2/40 hover:border-border-strong",
                      )}
                    >
                      <Icon
                        className={cn("h-4 w-4", active ? "text-accent" : "text-muted")}
                      />
                      <span
                        className={cn(
                          "text-sm font-medium",
                          active ? "text-accent" : "text-text",
                        )}
                      >
                        {option.label}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </Card>

      <SavedApprovalsCard />
    </div>
  );
}
