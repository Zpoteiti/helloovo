import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Clock, Plus, Trash2, Webhook, X } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { CronTask, WebhookTask } from "../../lib/types";
import {
  Badge,
  Button,
  Card,
  CopyButton,
  Field,
  InlineAlert,
  Input,
  Spinner,
  Switch,
  Textarea,
} from "../ui";

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError || error instanceof Error ? error.message : fallback;
}

export function CronsCard({ crons }: { crons: CronTask[] }) {
  const { t, lang } = useI18n();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [schedule, setSchedule] = useState("");
  const [prompt, setPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const create = async () => {
    if (!name.trim() || !schedule.trim() || !prompt.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.createCron({
        name: name.trim(),
        schedule: schedule.trim(),
        prompt: prompt.trim(),
        enabled: true,
      });
      setName("");
      setSchedule("");
      setPrompt("");
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["automations"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setSaving(false);
    }
  };

  const remove = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await api.deleteCron(id);
      setConfirmId(null);
      await queryClient.invalidateQueries({ queryKey: ["automations"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-accent">
            <Clock className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-text">{t("automations.cronsTitle")}</h3>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
              {t("automations.cronsDesc")}
            </p>
          </div>
        </div>
        <Button variant="ghost" size="iconSm" onClick={() => setOpen((prev) => !prev)} title={t("automations.addCron")}>
          {open ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
        </Button>
      </div>

      {error ? (
        <div className="mt-3">
          <InlineAlert tone="error">{error}</InlineAlert>
        </div>
      ) : null}

      {open ? (
        <div className="mt-3 space-y-2.5 rounded-xl border border-border bg-surface2/40 p-3">
          <Field label={t("automations.cronName")}>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("automations.cronName")}
              className="h-8 text-xs"
            />
          </Field>
          <Field label={t("automations.cronSchedule")}>
            <Input
              value={schedule}
              onChange={(event) => setSchedule(event.target.value)}
              placeholder={t("automations.cronSchedulePlaceholder")}
              className="h-8 font-mono text-xs"
            />
          </Field>
          <Field label={t("automations.cronPrompt")}>
            <Textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t("automations.cronPromptPlaceholder")}
              className="min-h-[70px] text-xs"
            />
          </Field>
          <Button variant="primary" size="sm" onClick={() => void create()} disabled={saving}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("automations.createCron")}
          </Button>
        </div>
      ) : null}

      <div className="mt-4 flex-1 space-y-2">
        {crons.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
            {t("automations.noCrons")}
          </p>
        ) : (
          crons.map((cron) => (
            <div key={cron.id} className="rounded-lg border border-border bg-surface2/40 p-3">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-xs font-semibold text-text">
                      {cron.name || t("automations.cronsTitle")}
                    </span>
                    <Badge tone="default">
                      <span className="font-mono">{cron.schedule || cron.cron || cron.expression}</span>
                    </Badge>
                    {cron.enabled === false ? (
                      <Badge tone="default">{t("common.disabled")}</Badge>
                    ) : null}
                  </div>
                  {cron.prompt ? (
                    <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted">
                      {cron.prompt}
                    </p>
                  ) : null}
                  {cron.nextRunAt ? (
                    <p className="mt-1 text-[10px] text-faint">
                      {t("automations.nextRun")}: {formatDateTime(cron.nextRunAt, null, lang)}
                    </p>
                  ) : null}
                </div>
                {confirmId === cron.id ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => void remove(cron.id)}
                      disabled={busyId === cron.id}
                    >
                      {busyId === cron.id ? <Spinner className="h-3 w-3" /> : t("common.confirm")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="iconSm"
                    variant="ghost"
                    onClick={() => setConfirmId(cron.id)}
                    title={t("common.delete")}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            </div>
          ))
        )}
      </div>
    </Card>
  );
}

export function WebhooksCard({ webhooks }: { webhooks: WebhookTask[] }) {
  const { t, lang } = useI18n();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const create = async () => {
    if (!name.trim() || !prompt.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setSaving(true);
    setError(null);
    try {
      await api.createWebhook({ name: name.trim(), prompt: prompt.trim(), enabled: true });
      setName("");
      setPrompt("");
      setOpen(false);
      await queryClient.invalidateQueries({ queryKey: ["automations"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setSaving(false);
    }
  };

  const toggle = async (webhook: WebhookTask, next: boolean) => {
    setError(null);
    try {
      await api.updateWebhook(webhook.id, { enabled: next });
      await queryClient.invalidateQueries({ queryKey: ["automations"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    }
  };

  const remove = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await api.deleteWebhook(id);
      setConfirmId(null);
      await queryClient.invalidateQueries({ queryKey: ["automations"] });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusyId(null);
    }
  };

  const endpointOf = (webhook: WebhookTask) => {
    if (webhook.url) return webhook.url;
    const origin = typeof window !== "undefined" ? window.location.origin : "";
    return `${origin}/api/webhooks/${webhook.token ?? webhook.id}`;
  };

  return (
    <Card className="flex flex-col p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-accent">
            <Webhook className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-text">{t("automations.webhooksTitle")}</h3>
            <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
              {t("automations.webhooksDesc")}
            </p>
          </div>
        </div>
        <Button variant="ghost" size="iconSm" onClick={() => setOpen((prev) => !prev)} title={t("automations.addWebhook")}>
          {open ? <X className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
        </Button>
      </div>

      {error ? (
        <div className="mt-3">
          <InlineAlert tone="error">{error}</InlineAlert>
        </div>
      ) : null}

      {open ? (
        <div className="mt-3 space-y-2.5 rounded-xl border border-border bg-surface2/40 p-3">
          <Field label={t("automations.webhookName")}>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("automations.webhookName")}
              className="h-8 text-xs"
            />
          </Field>
          <Field label={t("automations.webhookPrompt")}>
            <Textarea
              value={prompt}
              onChange={(event) => setPrompt(event.target.value)}
              placeholder={t("automations.webhookPromptPlaceholder")}
              className="min-h-[70px] text-xs"
            />
          </Field>
          <Button variant="primary" size="sm" onClick={() => void create()} disabled={saving}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("automations.createWebhook")}
          </Button>
        </div>
      ) : null}

      <div className="mt-4 flex-1 space-y-2">
        {webhooks.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
            {t("automations.noWebhooks")}
          </p>
        ) : (
          webhooks.map((webhook) => {
            const endpoint = endpointOf(webhook);
            return (
              <div key={webhook.id} className="rounded-lg border border-border bg-surface2/40 p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-xs font-semibold text-text">
                        {webhook.name || t("automations.webhooksTitle")}
                      </span>
                      <Switch
                        checked={webhook.enabled !== false}
                        onChange={(next) => void toggle(webhook, next)}
                        label={t("automations.enabledLabel")}
                      />
                    </div>
                    {webhook.prompt ? (
                      <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-muted">
                        {webhook.prompt}
                      </p>
                    ) : null}
                    <div className="mt-2 flex items-center gap-1.5 rounded-md border border-border bg-bg/50 px-2 py-1">
                      <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted">
                        {endpoint}
                      </code>
                      <CopyButton text={endpoint} />
                    </div>
                    {webhook.lastRunAt ? (
                      <p className="mt-1.5 text-[10px] text-faint">
                        {t("automations.lastRun")}: {formatDateTime(webhook.lastRunAt, null, lang)}
                      </p>
                    ) : null}
                  </div>
                  {confirmId === webhook.id ? (
                    <div className="flex shrink-0 items-center gap-1">
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => void remove(webhook.id)}
                        disabled={busyId === webhook.id}
                      >
                        {busyId === webhook.id ? <Spinner className="h-3 w-3" /> : t("common.confirm")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)}>
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="iconSm"
                      variant="ghost"
                      onClick={() => setConfirmId(webhook.id)}
                      title={t("common.delete")}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>
    </Card>
  );
}
