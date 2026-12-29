import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { MoonStar } from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useI18n } from "../../lib/i18n";
import type { DreamConfig, ModelRef } from "../../lib/types";
import { ModelPicker } from "../ModelPicker";
import { Button, Card, Field, InlineAlert, Input, Spinner, Switch, cn } from "../ui";

export function DreamCard({ config }: { config?: DreamConfig | null }) {
  const { t } = useI18n();
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const userTimezone = me?.timezone || "UTC";
  const [enabled, setEnabled] = useState(false);
  const [timeOfDay, setTimeOfDay] = useState("03:00");
  const [model, setModel] = useState<ModelRef | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!config) return;
    setEnabled(Boolean(config.enabled));
    setTimeOfDay(config.timeOfDay || "03:00");
    setModel(config.model ?? null);
  }, [config]);

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      await api.putDream({
        enabled,
        timeOfDay: timeOfDay || "03:00",
        model,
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
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-info/25 bg-info/10 text-info">
          <MoonStar className="h-5 w-5" />
        </span>
        <div>
          <h2 className="text-base font-semibold text-text">{t("automations.dreamTitle")}</h2>
          <p className="mt-1 text-xs leading-relaxed text-muted">{t("automations.dreamDesc")}</p>
        </div>
      </div>

      <div className="mt-4 space-y-4">
        <div className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface2/40 px-3.5 py-3">
          <div>
            <p className="text-sm font-medium text-text">{t("automations.dreamEnabled")}</p>
            <p className="mt-0.5 text-[11px] text-muted">{t("automations.dreamEnabledDesc")}</p>
          </div>
          <Switch checked={enabled} onChange={setEnabled} label={t("automations.dreamEnabled")} />
        </div>

        <div
          className={cn(
            "grid gap-4 sm:grid-cols-2",
            !enabled && "pointer-events-none opacity-50",
          )}
        >
          <Field label={`${t("automations.dreamTime")} · ${userTimezone}`}>
            <Input
              type="time"
              value={timeOfDay}
              onChange={(event) => setTimeOfDay(event.target.value)}
              disabled={!enabled}
              className="h-9 max-w-[160px]"
            />
          </Field>
          <div>
            <p className="mb-1.5 text-xs font-medium tracking-wide text-muted">
              {t("automations.dreamModel")}
            </p>
            <ModelPicker
              capability="chat"
              value={model}
              onChange={setModel}
              allowClear
              placement="bottom"
              align="right"
              showCapabilityFilter={false}
              buttonClassName={!enabled ? "pointer-events-none" : undefined}
            />
          </div>
        </div>

        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {saved ? <InlineAlert tone="success">{t("automations.dreamSaved")}</InlineAlert> : null}

        <div className="flex justify-end">
          <Button variant="primary" onClick={() => void handleSave()} disabled={saving}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("automations.saveDream")}
          </Button>
        </div>
      </div>
    </Card>
  );
}
