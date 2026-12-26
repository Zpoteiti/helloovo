import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { HeartPulse } from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type {
  HeartbeatConfig,
  HeartbeatInterval,
  ModelRef,
  PermissionMode,
} from "../../lib/types";
import { ModelPicker } from "../ModelPicker";
import {
  Button,
  Card,
  Field,
  InlineAlert,
  Select,
  Spinner,
  Textarea,
  cn,
} from "../ui";

const INTERVALS: HeartbeatInterval[] = ["off", "30m", "1h", "2h", "6h"];

function intervalLabel(interval: HeartbeatInterval, t: ReturnType<typeof useI18n>["t"]): string {
  switch (interval) {
    case "off":
      return t("automations.intervalOff");
    case "30m":
      return "30m";
    case "1h":
      return "1h";
    case "2h":
      return "2h";
    default:
      return "6h";
  }
}

export function HeartbeatCard({ config }: { config?: HeartbeatConfig | null }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [prompt, setPrompt] = useState("");
  const [interval, setInterval] = useState<HeartbeatInterval>("off");
  const [model, setModel] = useState<ModelRef | null>(null);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>("ask");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!config) return;
    setPrompt(config.prompt ?? "");
    setInterval(config.interval ?? "off");
    setModel(config.model ?? null);
    setPermissionMode(config.permissionMode ?? "ask");
  }, [config]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await api.putHeartbeat({
        interval,
        prompt,
        model,
        permissionMode,
      });
      setSaved(true);
      await queryClient.invalidateQueries({ queryKey: ["automations"] });
      window.setTimeout(() => setSaved(false), 2500);
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-5">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-accent/25 bg-accent/10 text-accent">
          <HeartPulse className="h-5 w-5" />
        </span>
        <div>
          <h2 className="text-base font-semibold text-text">{t("automations.heartbeatTitle")}</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {t("automations.heartbeatDesc")}
          </p>
        </div>
      </div>

      <div className="mt-4 space-y-4">
        <Field label={t("automations.heartbeatPrompt")}>
          <Textarea
            value={prompt}
            onChange={(event) => setPrompt(event.target.value)}
            placeholder={t("automations.heartbeatPromptPlaceholder")}
            className="min-h-[140px] text-sm leading-relaxed"
          />
        </Field>

        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="mb-1.5 text-xs font-medium tracking-wide text-muted">
              {t("automations.interval")}
            </p>
            <div className="flex flex-wrap items-center gap-1 rounded-lg border border-border bg-surface2/50 p-1">
              {INTERVALS.map((value) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setInterval(value)}
                  className={cn(
                    "cursor-pointer rounded-md px-3 py-1.5 text-xs font-medium transition-colors",
                    interval === value
                      ? "bg-accent/15 text-accent shadow-sm"
                      : "text-muted hover:bg-surface3 hover:text-text",
                  )}
                >
                  {intervalLabel(value, t)}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-end gap-3">
            <div>
              <p className="mb-1.5 text-xs font-medium tracking-wide text-muted">
                {t("automations.modelOptional")}
              </p>
              <ModelPicker
                capability="chat"
                value={model}
                onChange={setModel}
                allowClear
                placement="top"
                align="right"
                showCapabilityFilter={false}
              />
            </div>
            <div>
              <p className="mb-1.5 text-xs font-medium tracking-wide text-muted">
                {t("automations.permissionMode")}
              </p>
              <Select
                value={permissionMode}
                onChange={(event) => setPermissionMode(event.target.value as PermissionMode)}
                className="h-8 w-auto min-w-[130px] text-xs"
              >
                <option value="read_only">{t("chat.permissionReadOnly")}</option>
                <option value="ask">{t("chat.permissionAsk")}</option>
                <option value="turbo">{t("chat.permissionTurbo")}</option>
              </Select>
            </div>
          </div>
          {permissionMode === "ask" ? (
            <p className="w-full text-[11px] text-faint">
              In unattended runs, Build only auto-allows cloud workspace file edits, web access, and messaging; any action requiring confirmation is automatically denied.
            </p>
          ) : null}
        </div>

        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {saved ? <InlineAlert tone="success">{t("automations.heartbeatSaved")}</InlineAlert> : null}

        <div className="flex justify-end">
          <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("automations.saveHeartbeat")}
          </Button>
        </div>
      </div>
    </Card>
  );
}
