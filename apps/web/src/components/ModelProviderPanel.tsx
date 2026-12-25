import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  AudioLines,
  CheckCircle2,
  ChevronDown,
  Cpu,
  Plus,
  Trash2,
  TriangleAlert,
  Zap,
} from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { parseModelIds } from "../lib/format";
import {
  PROVIDER_OPTIONS,
  capabilityDescKey,
  capabilityTitleKey,
  providerDefaultBaseUrl,
  providerLabel,
  providerModelPlaceholder,
} from "../lib/models";
import type {
  CreateProviderCredentialInput,
  ModelCapability,
  ProviderCredential,
  ProviderKind,
} from "../lib/types";
import {
  Badge,
  Button,
  CollapsibleSection,
  Field,
  InlineAlert,
  Input,
  Select,
  Spinner,
  Textarea,
  cn,
} from "./ui";

function CapabilityIcon({ capability }: { capability: ModelCapability }) {
  if (capability === "fast_decision") return <Zap className="h-4 w-4" />;
  if (capability === "voice_realtime") return <AudioLines className="h-4 w-4" />;
  return <Cpu className="h-4 w-4" />;
}

export function ModelProviderPanel({
  capability,
  orgId,
  credentials,
  defaultOpen = false,
  startWithFormOpen = false,
  topContent,
  onSaved,
}: {
  capability: ModelCapability;
  orgId?: string | null;
  credentials: ProviderCredential[];
  defaultOpen?: boolean;
  startWithFormOpen?: boolean;
  topContent?: ReactNode;
  onSaved?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(startWithFormOpen);
  const [label, setLabel] = useState("");
  const [provider, setProvider] = useState<ProviderKind>("openai");
  const [baseUrl, setBaseUrl] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [modelIdsRaw, setModelIdsRaw] = useState("");
  const [budget, setBudget] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const grouped = useMemo(() => {
    const map = new Map<string, ProviderCredential[]>();
    for (const cred of credentials) {
      const key = (cred.label || providerLabel(cred.provider)).trim();
      const list = map.get(key) ?? [];
      list.push(cred);
      map.set(key, list);
    }
    return Array.from(map.entries());
  }, [credentials]);

  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["credentials"] }),
      queryClient.invalidateQueries({ queryKey: ["catalog", capability] }),
    ]);
  };

  const resetForm = () => {
    setLabel("");
    setProvider("openai");
    setBaseUrl("");
    setApiKey("");
    setModelIdsRaw("");
    setBudget("");
    setTestResult(null);
    setFormError(null);
  };

  const handleTest = async () => {
    setFormError(null);
    setNotice(null);
    if (!apiKey.trim()) {
      setFormError(t("settings.modelsRequired"));
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const modelIds = parseModelIds(modelIdsRaw);
      const result = await api.testConnection({
        provider,
        baseUrl: baseUrl.trim() || null,
        apiKey: apiKey.trim(),
        modelId: modelIds[0],
        capability,
      });
      setTestResult({
        ok: Boolean(result.ok),
        message: result.message || (result.ok ? "OK" : "Failed"),
        latencyMs: result.latencyMs,
      });
    } catch (error) {
      setTestResult({
        ok: false,
        message: error instanceof Error ? error.message : t("common.error"),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async () => {
    setFormError(null);
    setNotice(null);
    if (!label.trim() || !apiKey.trim()) {
      setFormError(t("settings.modelsRequired"));
      return;
    }
    const budgetNumber = budget.trim() ? Number(budget) : null;
    if (budgetNumber != null && (Number.isNaN(budgetNumber) || budgetNumber < 0)) {
      setFormError(t("settings.modelsRequired"));
      return;
    }
    setSaving(true);
    try {
      const input: CreateProviderCredentialInput = {
        label: label.trim(),
        orgId: orgId ?? null,
        provider,
        baseUrl: baseUrl.trim() || null,
        apiKey: apiKey.trim(),
        capability,
        modelIds: parseModelIds(modelIdsRaw),
        monthlyBudgetUsd: budgetNumber,
      };
      await api.createCredential(input);
      resetForm();
      setShowForm(false);
      setNotice(t("settings.providerSaved"));
      await refresh();
      onSaved?.();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("common.error"));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    setDeletingId(id);
    setNotice(null);
    try {
      await api.deleteCredential(id);
      setConfirmDeleteId(null);
      setNotice(t("settings.providerDeleted"));
      await refresh();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("common.error"));
    } finally {
      setDeletingId(null);
    }
  };

  return (
    <CollapsibleSection
      defaultOpen={defaultOpen}
      icon={<CapabilityIcon capability={capability} />}
      title={
        <span className="flex items-center gap-2">
          {t(capabilityTitleKey(capability))}
          {credentials.length > 0 ? (
            <Badge tone="default">{credentials.length}</Badge>
          ) : null}
        </span>
      }
      description={t(capabilityDescKey(capability))}
    >
      <div className="space-y-4">
        {topContent}
        {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}
        {formError && !showForm ? <InlineAlert tone="error">{formError}</InlineAlert> : null}

        {grouped.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
            {t("settings.noProviders")}
          </p>
        ) : (
          <div className="space-y-4">
            {grouped.map(([groupLabel, items]) => (
              <div key={groupLabel} className="space-y-2">
                <div className="flex items-center gap-2">
                  <h4 className="text-xs font-semibold tracking-wide text-text">{groupLabel}</h4>
                  <span className="text-[11px] text-faint">
                    {providerLabel(items[0]?.provider)}
                  </span>
                  <span className="ml-auto text-[11px] text-faint">
                    {t("settings.modelsInGroup", {
                      count: items.reduce((sum, item) => sum + (item.modelIds?.length ?? 0), 0),
                    })}
                  </span>
                </div>
                {items.map((cred) => (
                  <div
                    key={cred.id}
                    className="rounded-lg border border-border bg-surface2/50 p-3"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-medium text-text">{cred.label}</span>
                          <Badge tone="default">{providerLabel(cred.provider)}</Badge>
                          {cred.baseUrl ? (
                            <span className="max-w-[260px] truncate font-mono text-[11px] text-faint">
                              {cred.baseUrl}
                            </span>
                          ) : null}
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {(cred.modelIds ?? []).length > 0 ? (
                            (cred.modelIds ?? []).map((modelId) => (
                              <span
                                key={modelId}
                                className="rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted"
                              >
                                {modelId}
                              </span>
                            ))
                          ) : (
                            <span className="text-[11px] text-faint">
                              {t("chat.modelPickerEmpty")}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-faint">
                          <span>{cred.apiKeyMasked || t("settings.apiKeyMasked")}</span>
                          {cred.monthlyBudgetUsd != null ? (
                            <span>${cred.monthlyBudgetUsd}/mo</span>
                          ) : null}
                        </div>
                      </div>
                      {confirmDeleteId === cred.id ? (
                        <div className="flex shrink-0 items-center gap-1.5">
                          <Button
                            size="sm"
                            variant="danger"
                            onClick={() => handleDelete(cred.id)}
                            disabled={deletingId === cred.id}
                          >
                            {deletingId === cred.id ? (
                              <Spinner className="h-3.5 w-3.5" />
                            ) : (
                              <Trash2 className="h-3.5 w-3.5" />
                            )}
                            {t("common.confirm")}
                          </Button>
                          <Button size="sm" variant="ghost" onClick={() => setConfirmDeleteId(null)}>
                            {t("common.cancel")}
                          </Button>
                        </div>
                      ) : (
                        <Button
                          size="iconSm"
                          variant="ghost"
                          onClick={() => setConfirmDeleteId(cred.id)}
                          title={t("settings.deleteProvider")}
                          aria-label={t("settings.deleteProvider")}
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}

        {!showForm ? (
          <Button variant="secondary" size="sm" onClick={() => setShowForm(true)}>
            <Plus className="h-3.5 w-3.5" />
            {t("settings.addProvider")}
          </Button>
        ) : (
          <div className="space-y-3 rounded-xl border border-border bg-surface2/40 p-3.5">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label={t("settings.providerLabel")}>
                <Input
                  value={label}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder={t("settings.providerLabelPlaceholder")}
                />
              </Field>
              <Field label={t("settings.provider")}>
                <Select
                  value={provider}
                  onChange={(event) => {
                    setProvider(event.target.value as ProviderKind);
                    setTestResult(null);
                  }}
                >
                  {PROVIDER_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label === "OpenAI-compatible"
                        ? t("settings.openaiCompatible")
                        : option.label}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>

            <Field
              label={`${t("settings.baseUrl")} (${t("common.optional")})`}
              hint={providerDefaultBaseUrl(provider)}
            >
              <Input
                value={baseUrl}
                onChange={(event) => setBaseUrl(event.target.value)}
                placeholder={providerDefaultBaseUrl(provider)}
              />
            </Field>

            <Field label={t("settings.apiKey")}>
              <Input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={t("settings.apiKeyPlaceholder")}
              />
            </Field>

            <Field label={`${t("settings.modelIds")} (${t("common.optional")})`} hint={t("settings.modelIdsHint")}>
              <Textarea
                value={modelIdsRaw}
                onChange={(event) => setModelIdsRaw(event.target.value)}
                placeholder={providerModelPlaceholder(provider)}
                className="min-h-[64px] font-mono text-xs"
              />
            </Field>

            <Field label={`${t("settings.monthlyBudget")} (${t("common.optional")})`}>
              <Input
                type="number"
                min={0}
                step="0.01"
                value={budget}
                onChange={(event) => setBudget(event.target.value)}
                placeholder={t("settings.monthlyBudgetPlaceholder")}
              />
            </Field>

            {formError ? <InlineAlert tone="error">{formError}</InlineAlert> : null}
            {testResult ? (
              <InlineAlert tone={testResult.ok ? "success" : "error"}>
                <span className="flex items-center gap-1.5">
                  {testResult.ok ? (
                    <CheckCircle2 className="h-3.5 w-3.5" />
                  ) : (
                    <TriangleAlert className="h-3.5 w-3.5" />
                  )}
                  {testResult.ok
                    ? t("settings.testSuccess", { latency: testResult.latencyMs ?? 0 })
                    : `${t("settings.testFailed")}: ${testResult.message}`}
                </span>
                {testResult.ok && testResult.message ? (
                  <span className="mt-0.5 block text-[11px] text-muted">{testResult.message}</span>
                ) : null}
              </InlineAlert>
            ) : null}

            <p className="text-[11px] leading-relaxed text-faint">
              {t("settings.connectionHint")}
            </p>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={handleTest}
                disabled={testing || saving}
              >
                {testing ? <Spinner className="h-3.5 w-3.5" /> : null}
                {testing ? t("common.testing") : t("common.testConnection")}
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={handleSave}
                disabled={saving || testing}
              >
                {saving ? <Spinner className="h-3.5 w-3.5" /> : null}
                {t("settings.saveProvider")}
              </Button>
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  resetForm();
                  setShowForm(false);
                }}
                disabled={saving}
              >
                {t("common.cancel")}
              </Button>
            </div>
          </div>
        )}
      </div>
    </CollapsibleSection>
  );
}

export function ProviderGroupChevron({ open }: { open?: boolean }) {
  return (
    <ChevronDown
      className={cn("h-4 w-4 text-faint transition-transform", open && "rotate-180")}
    />
  );
}
