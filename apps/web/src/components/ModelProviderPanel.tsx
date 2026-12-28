import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  ChevronDown,
  Cpu,
  Phone,
  Plus,
  Share2,
  Trash2,
  TriangleAlert,
} from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { ResourceShareDialog } from "./ResourceShareDialog";
import { parseModelIds } from "../lib/format";
import {
  PROVIDER_PRESETS,
  capabilityDescKey,
  capabilityTitleKey,
  findProviderPreset,
  providerLabel,
} from "../lib/models";
import type {
  CreateProviderCredentialInput,
  ModelCapability,
  ProviderCredential,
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
  return capability === "voice_realtime" ? (
    <Phone className="h-4 w-4" />
  ) : (
    <Cpu className="h-4 w-4" />
  );
}

export function ModelProviderPanel({
  capability,
  orgId,
  credentials,
  defaultOpen = false,
  startWithFormOpen = false,
  oauthReturnTo,
  topContent,
  onSaved,
}: {
  capability: ModelCapability;
  orgId?: string | null;
  credentials: ProviderCredential[];
  defaultOpen?: boolean;
  startWithFormOpen?: boolean;
  oauthReturnTo?: "/setup" | "/settings?tab=models";
  topContent?: ReactNode;
  onSaved?: (credential?: ProviderCredential) => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [showForm, setShowForm] = useState(startWithFormOpen);
  const [presetId, setPresetId] = useState<string>("openai");
  const [apiKey, setApiKey] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelIdsRaw, setModelIdsRaw] = useState("");
  const [supportsVision, setSupportsVision] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
    latencyMs?: number;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [connectingOAuth, setConnectingOAuth] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [shareCred, setShareCred] = useState<ProviderCredential | null>(null);

  const isVoice = capability === "voice_realtime";
  const availablePresets = useMemo(
    () =>
      isVoice
        ? PROVIDER_PRESETS.filter(
            (option) => option.provider === "openai" || option.provider === "google",
          )
        : PROVIDER_PRESETS,
    [isVoice],
  );
  const preset =
    availablePresets.find((option) => option.id === presetId) ??
    availablePresets[0] ??
    findProviderPreset(presetId);
  const isCustom = !isVoice && Boolean(preset.isCustom);

  const grouped = useMemo(() => {
    const map = new Map<string, ProviderCredential[]>();
    for (const cred of credentials) {
      const key = (cred.label || providerLabel(cred.provider, cred.baseUrl)).trim();
      const list = map.get(key) ?? [];
      list.push(cred);
      map.set(key, list);
    }
    return Array.from(map.entries());
  }, [credentials]);

  const refresh = async () => {
    const tasks = [
      queryClient.invalidateQueries({ queryKey: ["credentials"] }),
      queryClient.invalidateQueries({ queryKey: ["catalog", capability] }),
    ];
    if (isVoice) {
      tasks.push(queryClient.invalidateQueries({ queryKey: ["voice-models"] }));
    }
    await Promise.all(tasks);
  };

  const resetForm = () => {
    setPresetId("openai");
    setApiKey("");
    setShowAdvanced(false);
    setLabel("");
    setBaseUrl("");
    setModelIdsRaw("");
    setSupportsVision(false);
    setTestResult(null);
    setFormError(null);
  };

  const effectiveBaseUrl = () => {
    const trimmed = baseUrl.trim();
    if (trimmed) return trimmed;
    return preset.baseUrl;
  };

  const handleTest = async () => {
    setFormError(null);
    setNotice(null);
    if (!apiKey.trim()) {
      setFormError(t("settings.modelsApiKeyRequired"));
      return;
    }
    const targetBaseUrl = effectiveBaseUrl();
    if (isCustom && !targetBaseUrl) {
      setFormError(t("settings.modelsCustomBaseUrlRequired"));
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const modelIds = parseModelIds(modelIdsRaw);
      const result = await api.testConnection({
        provider: preset.provider,
        baseUrl: targetBaseUrl,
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
    if (!apiKey.trim()) {
      setFormError(t("settings.modelsApiKeyRequired"));
      return;
    }
    const targetBaseUrl = effectiveBaseUrl();
    if (isCustom && !targetBaseUrl) {
      setFormError(t("settings.modelsCustomBaseUrlRequired"));
      return;
    }
    const resolvedLabel = label.trim() || preset.label;
    setSaving(true);
    try {
      const input: CreateProviderCredentialInput = {
        label: resolvedLabel,
        orgId: orgId ?? null,
        provider: preset.provider,
        baseUrl: targetBaseUrl,
        apiKey: apiKey.trim(),
        capability,
        modelIds: parseModelIds(modelIdsRaw),
        ...(isCustom ? { supportsVision } : {}),
      };
      const created = await api.createCredential(input);
      resetForm();
      setShowForm(false);
      setNotice(t("settings.providerSaved"));
      await refresh();
      onSaved?.(created);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("common.error"));
    } finally {
      setSaving(false);
    }
  };

  const handleOpenRouterOAuth = async () => {
    if (!oauthReturnTo) return;
    setFormError(null);
    setNotice(null);
    setConnectingOAuth(true);
    try {
      const { authorizeUrl } = await api.startOpenRouterOAuth({
        orgId: orgId ?? null,
        returnTo: oauthReturnTo,
      });
      window.location.assign(authorizeUrl);
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("common.error"));
      setConnectingOAuth(false);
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
        {isVoice ? <InlineAlert tone="info">{t("settings.voiceProvidersNote")}</InlineAlert> : null}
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
                    {providerLabel(items[0]?.provider, items[0]?.baseUrl)}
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
                          <Badge tone="default">{providerLabel(cred.provider, cred.baseUrl)}</Badge>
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
                              {t("settings.catalogAutoHint")}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-3 text-[11px] text-faint">
                          <span>{cred.apiKeyMasked || t("settings.apiKeyMasked")}</span>
                          {cred.isShared ? (
                            <span className="rounded bg-accent/15 px-1.5 py-0.5 text-[10px] font-medium text-accent">
                              {cred.shareRole ?? "shared"}
                            </span>
                          ) : null}
                        </div>
                      </div>
                      {cred.isShared ? null : confirmDeleteId === cred.id ? (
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
                        <div className="flex shrink-0 items-center gap-1">
                          {!orgId ? (
                            <Button
                              size="iconSm"
                              variant="ghost"
                              onClick={() => setShareCred(cred)}
                              title="Share"
                              aria-label="Share"
                            >
                              <Share2 className="h-3.5 w-3.5" />
                            </Button>
                          ) : null}
                          <Button
                            size="iconSm"
                            variant="ghost"
                            onClick={() => setConfirmDeleteId(cred.id)}
                            title={t("settings.deleteProvider")}
                            aria-label={t("settings.deleteProvider")}
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </Button>
                        </div>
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
            <Field label={t("settings.provider")}>
              <Select
                value={presetId}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setPresetId(nextId);
                  setBaseUrl("");
                  setTestResult(null);
                  setFormError(null);
                }}
              >
                {availablePresets.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.isCustom ? t("settings.openaiCompatible") : option.label}
                  </option>
                ))}
              </Select>
            </Field>

            {isCustom ? (
              <>
                <Field label={t("settings.providerLabel")}>
                  <Input
                    value={label}
                    onChange={(event) => setLabel(event.target.value)}
                    placeholder={t("settings.providerLabelPlaceholder")}
                  />
                </Field>
                <Field label={t("settings.baseUrl")} hint={preset.displayBaseUrl}>
                  <Input
                    value={baseUrl}
                    onChange={(event) => setBaseUrl(event.target.value)}
                    placeholder={preset.displayBaseUrl}
                  />
                </Field>
              </>
            ) : null}

            {!isVoice && preset.id === "openrouter" && oauthReturnTo ? (
              <div className="space-y-2.5 rounded-lg border border-accent/25 bg-accent/[0.04] p-3">
                <Button
                  variant="primary"
                  size="sm"
                  className="w-full justify-center"
                  onClick={() => void handleOpenRouterOAuth()}
                  disabled={connectingOAuth || saving || testing}
                >
                  {connectingOAuth ? <Spinner className="h-3.5 w-3.5" /> : null}
                  {t("settings.connectOpenRouter")}
                </Button>
                <p className="text-center text-[11px] text-faint">
                  {t("settings.openrouterOrApiKey")}
                </p>
              </div>
            ) : null}

            <Field label={t("settings.apiKey")}>
              <Input
                type="password"
                autoComplete="off"
                value={apiKey}
                onChange={(event) => setApiKey(event.target.value)}
                placeholder={t("settings.apiKeyPlaceholder")}
              />
            </Field>

            {isCustom ? (
              <>
                <Field
                  label={`${t("settings.modelIds")} (${t("common.optional")})`}
                  hint={t("settings.modelIdsHint")}
                >
                  <Textarea
                    value={modelIdsRaw}
                    onChange={(event) => setModelIdsRaw(event.target.value)}
                    placeholder={preset.modelPlaceholder}
                    className="min-h-[64px] font-mono text-xs"
                  />
                </Field>
                <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-border/70 bg-bg/30 px-3 py-2.5">
                  <input
                    type="checkbox"
                    checked={supportsVision}
                    onChange={(event) => setSupportsVision(event.target.checked)}
                    className="mt-0.5 h-4 w-4 accent-[#2DD4BF]"
                  />
                  <span className="min-w-0">
                    <span className="block text-xs font-medium text-text">
                      {t("settings.customSupportsVision")}
                    </span>
                    <span className="mt-0.5 block text-[11px] leading-relaxed text-faint">
                      {t("settings.customSupportsVisionHint")}
                    </span>
                  </span>
                </label>
              </>
            ) : null}

            <div className="pt-0.5">
              <button
                type="button"
                onClick={() => setShowAdvanced((prev) => !prev)}
                className="inline-flex cursor-pointer items-center gap-1 text-[11px] font-medium text-muted transition-colors hover:text-text"
              >
                <ChevronDown
                  className={cn(
                    "h-3.5 w-3.5 transition-transform",
                    showAdvanced && "rotate-180",
                  )}
                />
                {t("settings.advancedOptions")}
              </button>
              {showAdvanced ? (
                <div className="mt-3 space-y-3 rounded-lg border border-border/70 bg-bg/30 p-3">
                  {!isCustom ? (
                    <>
                      <Field label={`${t("settings.providerLabel")} (${t("common.optional")})`}>
                        <Input
                          value={label}
                          onChange={(event) => setLabel(event.target.value)}
                          placeholder={preset.label}
                        />
                      </Field>
                      <Field
                        label={`${t("settings.baseUrl")} (${t("common.optional")})`}
                        hint={preset.displayBaseUrl}
                      >
                        <Input
                          value={baseUrl}
                          onChange={(event) => setBaseUrl(event.target.value)}
                          placeholder={preset.displayBaseUrl}
                        />
                      </Field>
                      <Field
                        label={`${t("settings.modelIds")} (${t("common.optional")})`}
                        hint={t("settings.modelIdsHint")}
                      >
                        <Textarea
                          value={modelIdsRaw}
                          onChange={(event) => setModelIdsRaw(event.target.value)}
                          placeholder={
                            isVoice
                              ? t("settings.voiceModelIdsPlaceholder")
                              : preset.modelPlaceholder
                          }
                          className="min-h-[64px] font-mono text-xs"
                        />
                      </Field>
                    </>
                  ) : null}
                </div>
              ) : null}
            </div>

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
      {shareCred ? (
        <ResourceShareDialog
          open={Boolean(shareCred)}
          onClose={() => setShareCred(null)}
          resourceType="provider_credential"
          resourceId={shareCred.id}
          resourceName={shareCred.label}
          onSaved={() => void refresh()}
        />
      ) : null}
    </CollapsibleSection>
  );
}
