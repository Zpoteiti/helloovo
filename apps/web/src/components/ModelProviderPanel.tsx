import { useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  ChevronDown,
  Cpu,
  Pencil,
  Phone,
  Plus,
  Share2,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { ResourceShareDialog } from "./ResourceShareDialog";
import { parseModelIds } from "../lib/format";
import {
  CONCRETE_REASONING_TIERS,
  PROVIDER_PRESETS,
  capabilityDescKey,
  capabilityTitleKey,
  findProviderPreset,
  findProviderPresetForCredential,
  isCustomProviderCredential,
  providerLabel,
} from "../lib/models";
import type {
  ConcreteReasoningTier,
  CreateProviderCredentialInput,
  DiscoveredModel,
  ModelCapability,
  ModelEndpointConfig,
  ProviderCredential,
  UpdateProviderCredentialInput,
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

interface CustomEndpointDraft {
  modelId: string;
  supportsVision: boolean;
  contextWindowRaw: string;
  reasoningLevels: ConcreteReasoningTier[];
  fromModelsEndpoint: boolean;
  inputCostRaw: string;
  outputCostRaw: string;
  cacheReadRaw: string;
  cacheWriteRaw: string;
  pricingOverrideId?: string;
}

function priceOrNull(value: string): number | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function formatPriceRaw(value: number | null | undefined): string {
  return value != null && Number.isFinite(value) ? String(value) : "";
}

function CapabilityIcon({ capability }: { capability: ModelCapability }) {
  return capability === "voice_realtime" ? (
    <Phone className="h-4 w-4" />
  ) : (
    <Cpu className="h-4 w-4" />
  );
}

function discoveredToDraft(model: DiscoveredModel): CustomEndpointDraft {
  const levels = Array.isArray(model.reasoningLevels)
    ? model.reasoningLevels.filter((tier) =>
        (CONCRETE_REASONING_TIERS as readonly string[]).includes(tier),
      )
    : [];
  const hasMetadata =
    model.supportsVision !== undefined ||
    (model.contextWindow != null && model.contextWindow > 0) ||
    levels.length > 0;
  return {
    modelId: model.id,
    supportsVision: model.supportsVision === true,
    contextWindowRaw:
      model.contextWindow != null && model.contextWindow > 0
        ? String(model.contextWindow)
        : "",
    reasoningLevels: Array.from(new Set(levels)),
    fromModelsEndpoint: hasMetadata,
    inputCostRaw: "",
    outputCostRaw: "",
    cacheReadRaw: "",
    cacheWriteRaw: "",
  };
}

function credentialToDrafts(
  cred: ProviderCredential,
  overrideByModelId?: Map<
    string,
    {
      id: string;
      inputCostPerMillion?: number | null;
      outputCostPerMillion?: number | null;
      cacheReadCostPerMillion?: number | null;
      cacheWriteCostPerMillion?: number | null;
    }
  >,
): CustomEndpointDraft[] {
  const withOverride = (base: Omit<CustomEndpointDraft, "inputCostRaw" | "outputCostRaw" | "cacheReadRaw" | "cacheWriteRaw" | "pricingOverrideId">): CustomEndpointDraft => {
    const ov = overrideByModelId?.get(base.modelId.toLowerCase());
    return {
      ...base,
      inputCostRaw: formatPriceRaw(ov?.inputCostPerMillion),
      outputCostRaw: formatPriceRaw(ov?.outputCostPerMillion),
      cacheReadRaw: formatPriceRaw(ov?.cacheReadCostPerMillion),
      cacheWriteRaw: formatPriceRaw(ov?.cacheWriteCostPerMillion),
      pricingOverrideId: ov?.id,
    };
  };
  if (cred.endpoints && cred.endpoints.length > 0) {
    return cred.endpoints.map((ep) =>
      withOverride({
        modelId: ep.modelId,
        supportsVision: Boolean(ep.supportsVision),
        contextWindowRaw:
          ep.contextWindow != null && ep.contextWindow > 0
            ? String(ep.contextWindow)
            : "",
        reasoningLevels: ep.reasoningLevels ? [...ep.reasoningLevels] : [],
        fromModelsEndpoint: false,
      }),
    );
  }
  return (cred.modelIds ?? []).filter(Boolean).map((modelId) =>
    withOverride({
      modelId,
      supportsVision: Boolean(cred.supportsVision),
      contextWindowRaw: "",
      reasoningLevels: [],
      fromModelsEndpoint: false,
    }),
  );
}

function draftsToEndpoints(drafts: CustomEndpointDraft[]): ModelEndpointConfig[] {
  const result: ModelEndpointConfig[] = [];
  for (const draft of drafts) {
    const modelId = draft.modelId.trim();
    if (!modelId) continue;
    const parsedCtx = draft.contextWindowRaw.trim()
      ? Number.parseInt(draft.contextWindowRaw.trim(), 10)
      : NaN;
    const contextWindow =
      Number.isFinite(parsedCtx) && parsedCtx > 0
        ? Math.min(10_000_000, parsedCtx)
        : null;
    const reasoningLevels =
      draft.reasoningLevels.length > 0
        ? Array.from(new Set(draft.reasoningLevels))
        : null;
    result.push({
      modelId,
      supportsVision: draft.supportsVision,
      contextWindow,
      reasoningLevels,
    });
  }
  return result;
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
  const [editingId, setEditingId] = useState<string | null>(null);
  const [presetId, setPresetId] = useState<string>("openai");
  const [apiKey, setApiKey] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [label, setLabel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [modelIdsRaw, setModelIdsRaw] = useState("");
  const [customEndpoints, setCustomEndpoints] = useState<CustomEndpointDraft[]>([]);
  const [newModelId, setNewModelId] = useState("");
  const [discoveredModels, setDiscoveredModels] = useState<DiscoveredModel[]>([]);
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
  const isEditing = editingId !== null;

  const overridesQuery = useQuery({
    queryKey: ["pricing-overrides"],
    queryFn: api.getPricingOverrides,
    enabled: !isVoice,
    staleTime: 30_000,
    retry: false,
  });
  const overrideByModelId = useMemo(() => {
    const map = new Map<string, (NonNullable<typeof overridesQuery.data>)[number]>();
    for (const row of overridesQuery.data ?? []) {
      map.set(row.modelId.toLowerCase(), row);
    }
    return map;
  }, [overridesQuery.data]);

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
    setEditingId(null);
    setPresetId("openai");
    setApiKey("");
    setShowAdvanced(false);
    setLabel("");
    setBaseUrl("");
    setModelIdsRaw("");
    setCustomEndpoints([]);
    setNewModelId("");
    setDiscoveredModels([]);
    setTestResult(null);
    setFormError(null);
  };

  const startEdit = (cred: ProviderCredential) => {
    const custom = !isVoice && isCustomProviderCredential(cred);
    const matchedPreset = findProviderPresetForCredential(cred.provider, cred.baseUrl);
    setEditingId(cred.id);
    setPresetId(custom ? "openai_compatible" : (matchedPreset?.id ?? cred.provider));
    setLabel(cred.label);
    setBaseUrl(cred.baseUrl ?? "");
    setApiKey("");
    setModelIdsRaw((cred.modelIds ?? []).join(", "));
    setCustomEndpoints(custom ? credentialToDrafts(cred, overrideByModelId) : []);
    setNewModelId("");
    setDiscoveredModels([]);
    setShowAdvanced(!custom);
    setTestResult(null);
    setFormError(null);
    setNotice(null);
    setShowForm(true);
  };

  const effectiveBaseUrl = () => {
    const trimmed = baseUrl.trim();
    if (trimmed) return trimmed;
    return preset.baseUrl;
  };

  const addCustomModel = (modelIdRaw: string, discovered?: DiscoveredModel) => {
    const modelId = modelIdRaw.trim();
    if (!modelId) return;
    setCustomEndpoints((prev) => {
      if (prev.some((item) => item.modelId.toLowerCase() === modelId.toLowerCase())) {
        return prev;
      }
      const ov = overrideByModelId.get(modelId.toLowerCase());
      const base = discovered
        ? discoveredToDraft({ ...discovered, id: modelId })
        : {
            modelId,
            supportsVision: false,
            contextWindowRaw: "",
            reasoningLevels: [],
            fromModelsEndpoint: false,
            inputCostRaw: "",
            outputCostRaw: "",
            cacheReadRaw: "",
            cacheWriteRaw: "",
          };
      return [
        ...prev,
        ov
          ? {
              ...base,
              inputCostRaw: formatPriceRaw(ov.inputCostPerMillion),
              outputCostRaw: formatPriceRaw(ov.outputCostPerMillion),
              cacheReadRaw: formatPriceRaw(ov.cacheReadCostPerMillion),
              cacheWriteRaw: formatPriceRaw(ov.cacheWriteCostPerMillion),
              pricingOverrideId: ov.id,
            }
          : base,
      ];
    });
  };

  const handleAddAllDiscovered = () => {
    setCustomEndpoints((prev) => {
      const existing = new Set(prev.map((item) => item.modelId.toLowerCase()));
      const additions = discoveredModels
        .filter((item) => !existing.has(item.id.toLowerCase()))
        .map((item) => discoveredToDraft(item));
      return additions.length > 0 ? [...prev, ...additions] : prev;
    });
  };

  const updateCustomEndpoint = (
    index: number,
    updater: (current: CustomEndpointDraft) => CustomEndpointDraft,
  ) => {
    setCustomEndpoints((prev) =>
      prev.map((item, idx) => (idx === index ? updater(item) : item)),
    );
  };

  const toggleReasoningTier = (index: number, tier: ConcreteReasoningTier) => {
    updateCustomEndpoint(index, (current) => {
      const has = current.reasoningLevels.includes(tier);
      const next = has
        ? current.reasoningLevels.filter((item) => item !== tier)
        : [...current.reasoningLevels, tier];
      return {
        ...current,
        reasoningLevels: CONCRETE_REASONING_TIERS.filter((item) => next.includes(item)),
      };
    });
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
    setDiscoveredModels([]);
    try {
      const modelIds = isCustom
        ? customEndpoints.map((ep) => ep.modelId.trim()).filter(Boolean)
        : parseModelIds(modelIdsRaw);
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
      if (isCustom && result.ok && Array.isArray(result.models)) {
        setDiscoveredModels(result.models);
      }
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
    if (!isEditing && !apiKey.trim()) {
      setFormError(t("settings.modelsApiKeyRequired"));
      return;
    }
    const targetBaseUrl = effectiveBaseUrl();
    if (isCustom && !targetBaseUrl) {
      setFormError(t("settings.modelsCustomBaseUrlRequired"));
      return;
    }
    const resolvedLabel = label.trim() || preset.label;
    const endpoints = isCustom ? draftsToEndpoints(customEndpoints) : undefined;
    const modelIds = isCustom
      ? (endpoints ?? []).map((ep) => ep.modelId)
      : parseModelIds(modelIdsRaw);

    setSaving(true);
    try {
      let saved: ProviderCredential;
      if (editingId) {
        const patch: UpdateProviderCredentialInput = {
          label: resolvedLabel,
          provider: preset.provider,
          baseUrl: targetBaseUrl,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          capability,
          modelIds,
          ...(isCustom ? { endpoints: endpoints ?? [] } : {}),
        };
        saved = await api.updateCredential(editingId, patch);
      } else {
        const input: CreateProviderCredentialInput = {
          label: resolvedLabel,
          orgId: orgId ?? null,
          provider: preset.provider,
          baseUrl: targetBaseUrl,
          apiKey: apiKey.trim(),
          capability,
          modelIds,
          ...(isCustom ? { endpoints: endpoints ?? [] } : {}),
        };
        saved = await api.createCredential(input);
      }
      if (isCustom && customEndpoints.length > 0) {
        for (const draft of customEndpoints) {
          const modelId = draft.modelId.trim();
          if (!modelId) continue;
          const inputCost = priceOrNull(draft.inputCostRaw);
          const outputCost = priceOrNull(draft.outputCostRaw);
          const cacheRead = priceOrNull(draft.cacheReadRaw);
          const cacheWrite = priceOrNull(draft.cacheWriteRaw);
          const hasAnyPrice =
            inputCost !== null ||
            outputCost !== null ||
            cacheRead !== null ||
            cacheWrite !== null;
          if (hasAnyPrice) {
            await api.putPricingOverride({
              modelId,
              provider: resolvedLabel,
              inputCostPerMillion: inputCost,
              outputCostPerMillion: outputCost,
              cacheReadCostPerMillion: cacheRead,
              cacheWriteCostPerMillion: cacheWrite,
              contextWindow: null,
            });
          } else if (draft.pricingOverrideId) {
            await api.deletePricingOverride(draft.pricingOverrideId).catch(() => undefined);
          }
        }
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: ["pricing-overrides"] }),
          queryClient.invalidateQueries({ queryKey: ["usage"] }),
        ]);
      }
      resetForm();
      setShowForm(false);
      setNotice(t("settings.providerSaved"));
      await refresh();
      onSaved?.(saved);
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
      if (editingId === id) {
        resetForm();
        setShowForm(false);
      }
      setConfirmDeleteId(null);
      setNotice(t("settings.providerDeleted"));
      await refresh();
    } catch (error) {
      setFormError(error instanceof Error ? error.message : t("common.error"));
    } finally {
      setDeletingId(null);
    }
  };

  const addedModelIds = useMemo(
    () => new Set(customEndpoints.map((ep) => ep.modelId.toLowerCase())),
    [customEndpoints],
  );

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
                {items.map((cred) => {
                  const credIsCustom = !isVoice && isCustomProviderCredential(cred);
                  const epById = new Map(
                    (cred.endpoints ?? []).map((ep) => [ep.modelId, ep]),
                  );
                  return (
                    <div
                      key={cred.id}
                      className="rounded-lg border border-border bg-surface2/50 p-3"
                    >
                      <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="text-sm font-medium text-text">{cred.label}</span>
                            <Badge tone="default">
                              {providerLabel(cred.provider, cred.baseUrl)}
                            </Badge>
                            {cred.baseUrl ? (
                              <span className="max-w-[260px] truncate font-mono text-[11px] text-faint">
                                {cred.baseUrl}
                              </span>
                            ) : null}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            {(cred.modelIds ?? []).length > 0 ? (
                              (cred.modelIds ?? []).map((modelId) => {
                                const ep = epById.get(modelId);
                                return (
                                  <span
                                    key={modelId}
                                    className="inline-flex items-center gap-1 rounded-md border border-border bg-surface px-1.5 py-0.5 font-mono text-[11px] text-muted"
                                  >
                                    <span>{modelId}</span>
                                    {credIsCustom && ep?.supportsVision ? (
                                      <span className="rounded bg-accent/12 px-1 text-[9px] font-sans text-accent">
                                        {t("settings.customVisionLabel")}
                                      </span>
                                    ) : null}
                                    {credIsCustom && ep?.contextWindow ? (
                                      <span className="text-[10px] text-faint">
                                        · {Math.round(ep.contextWindow / 1000)}K
                                      </span>
                                    ) : null}
                                  </span>
                                );
                              })
                            ) : (
                              <span className="text-[11px] text-faint">
                                {credIsCustom
                                  ? t("settings.customModelsEmpty")
                                  : t("settings.catalogAutoHint")}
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
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setConfirmDeleteId(null)}
                            >
                              {t("common.cancel")}
                            </Button>
                          </div>
                        ) : (
                          <div className="flex shrink-0 items-center gap-1">
                            <Button
                              size="iconSm"
                              variant="ghost"
                              onClick={() => startEdit(cred)}
                              title={t("settings.editProvider")}
                              aria-label={t("settings.editProvider")}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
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
                  );
                })}
              </div>
            ))}
          </div>
        )}

        {!showForm ? (
          <Button
            variant="secondary"
            size="sm"
            onClick={() => {
              resetForm();
              setShowForm(true);
            }}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("settings.addProvider")}
          </Button>
        ) : (
          <div className="space-y-3 rounded-xl border border-border bg-surface2/40 p-3.5">
            {isEditing ? (
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-text">
                  {t("settings.editProvider")}
                </span>
              </div>
            ) : null}

            <Field label={t("settings.provider")}>
              <Select
                value={presetId}
                disabled={isEditing}
                onChange={(event) => {
                  const nextId = event.target.value;
                  setPresetId(nextId);
                  setBaseUrl("");
                  setDiscoveredModels([]);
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

            {!isEditing && !isVoice && preset.id === "openrouter" && oauthReturnTo ? (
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
                placeholder={
                  isEditing
                    ? t("settings.apiKeyKeepPlaceholder")
                    : t("settings.apiKeyPlaceholder")
                }
              />
            </Field>

            {isCustom ? (
              <div className="space-y-3 rounded-lg border border-border/70 bg-bg/30 p-3">
                <div className="space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-text">
                      {t("settings.customModelsTitle")}
                    </span>
                    <span className="text-[11px] text-faint">
                      {customEndpoints.length}
                    </span>
                  </div>
                  <p className="text-[11px] leading-relaxed text-faint">
                    {t("settings.customModelsHint")}
                  </p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    value={newModelId}
                    onChange={(event) => setNewModelId(event.target.value)}
                    placeholder={t("settings.customAddModelPlaceholder")}
                    className="min-w-[180px] flex-1 font-mono text-xs"
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        addCustomModel(newModelId);
                        setNewModelId("");
                      }
                    }}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!newModelId.trim()}
                    onClick={() => {
                      addCustomModel(newModelId);
                      setNewModelId("");
                    }}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    {t("settings.customAddModelBtn")}
                  </Button>
                </div>

                {discoveredModels.length > 0 ? (
                  <div className="space-y-2 rounded-lg border border-accent/25 bg-accent/[0.04] p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-medium text-accent">
                        {t("settings.customDiscoveredTitle")} ({discoveredModels.length})
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        className="h-6 px-2 text-[11px] text-accent"
                        onClick={handleAddAllDiscovered}
                      >
                        <Plus className="h-3 w-3" />
                        {t("settings.customAddAllDiscovered")}
                      </Button>
                    </div>
                    <div className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
                      {discoveredModels.map((model) => {
                        const added = addedModelIds.has(model.id.toLowerCase());
                        return (
                          <button
                            key={model.id}
                            type="button"
                            disabled={added}
                            onClick={() => addCustomModel(model.id, model)}
                            className={cn(
                              "inline-flex items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] transition-colors",
                              added
                                ? "cursor-default border-border/60 bg-surface/40 text-faint"
                                : "cursor-pointer border-accent/30 bg-surface text-text hover:border-accent/60 hover:bg-accent/10",
                            )}
                          >
                            {!added ? <Plus className="h-3 w-3 text-accent" /> : null}
                            <span>{model.id}</span>
                            {model.contextWindow ? (
                              <span className="text-[10px] text-faint">
                                {Math.round(model.contextWindow / 1000)}K
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : null}

                {customEndpoints.length === 0 ? (
                  <p className="rounded-md border border-dashed border-border px-3 py-3 text-center text-[11px] text-faint">
                    {t("settings.customModelsEmpty")}
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {customEndpoints.map((ep, index) => (
                      <div
                        key={`${ep.modelId}-${index}`}
                        className="space-y-2.5 rounded-lg border border-border bg-surface p-3"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                            <span className="truncate font-mono text-xs font-medium text-text">
                              {ep.modelId}
                            </span>
                            {ep.fromModelsEndpoint ? (
                              <Badge tone="accent" className="px-1.5 py-0 text-[10px]">
                                {t("settings.customFromModelsBadge")}
                              </Badge>
                            ) : null}
                          </div>
                          <Button
                            size="iconSm"
                            variant="ghost"
                            aria-label={t("settings.customRemoveModel")}
                            title={t("settings.customRemoveModel")}
                            onClick={() =>
                              setCustomEndpoints((prev) =>
                                prev.filter((_, idx) => idx !== index),
                              )
                            }
                          >
                            <X className="h-3.5 w-3.5" />
                          </Button>
                        </div>

                        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                          <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border/70 bg-surface2/40 px-2.5 py-2">
                            <input
                              type="checkbox"
                              checked={ep.supportsVision}
                              onChange={(event) =>
                                updateCustomEndpoint(index, (current) => ({
                                  ...current,
                                  supportsVision: event.target.checked,
                                }))
                              }
                              className="h-4 w-4 accent-[#2DD4BF]"
                            />
                            <span className="text-xs text-text">
                              {t("settings.customSupportsVision")}
                            </span>
                          </label>
                          <div className="flex items-center gap-2 rounded-md border border-border/70 bg-surface2/40 px-2.5 py-1.5">
                            <span className="shrink-0 text-[11px] text-muted">
                              {t("settings.customContextWindow")}
                            </span>
                            <Input
                              type="number"
                              min={1}
                              max={10000000}
                              value={ep.contextWindowRaw}
                              onChange={(event) =>
                                updateCustomEndpoint(index, (current) => ({
                                  ...current,
                                  contextWindowRaw: event.target.value,
                                }))
                              }
                              placeholder={t("settings.customContextWindowPlaceholder")}
                              className="h-7 min-w-0 flex-1 bg-surface font-mono text-xs"
                            />
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="text-[11px] text-muted">
                              {t("settings.customReasoningLevels")}
                            </span>
                            <span className="text-[10px] text-faint">
                              {t("settings.customReasoningDefaultOnly")}
                            </span>
                          </div>
                          <div className="flex flex-wrap gap-1.5">
                            {CONCRETE_REASONING_TIERS.map((tier) => {
                              const active = ep.reasoningLevels.includes(tier);
                              return (
                                <button
                                  key={tier}
                                  type="button"
                                  onClick={() => toggleReasoningTier(index, tier)}
                                  className={cn(
                                    "cursor-pointer rounded-md border px-2 py-1 font-mono text-[11px] transition-colors",
                                    active
                                      ? "border-accent/50 bg-accent/15 font-medium text-accent"
                                      : "border-border bg-surface2/50 text-muted hover:text-text",
                                  )}
                                >
                                  {tier}
                                </button>
                              );
                            })}
                          </div>
                        </div>

                        <details className="rounded-md border border-border/60 bg-surface2/25 px-2.5 py-1.5">
                          <summary className="flex cursor-pointer items-center justify-between text-[11px] font-medium text-muted hover:text-text">
                            <span>{t("settings.customPricingOptional")}</span>
                            <ChevronDown className="h-3 w-3 shrink-0" />
                          </summary>
                          <div className="mt-2 grid grid-cols-2 gap-2 pb-1 sm:grid-cols-4">
                            <Field label={t("usage.pricingInput")}>
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                value={ep.inputCostRaw}
                                onChange={(event) =>
                                  updateCustomEndpoint(index, (current) => ({
                                    ...current,
                                    inputCostRaw: event.target.value,
                                  }))
                                }
                                placeholder="0"
                                className="h-7 bg-surface font-mono text-xs"
                              />
                            </Field>
                            <Field label={t("usage.pricingOutput")}>
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                value={ep.outputCostRaw}
                                onChange={(event) =>
                                  updateCustomEndpoint(index, (current) => ({
                                    ...current,
                                    outputCostRaw: event.target.value,
                                  }))
                                }
                                placeholder="0"
                                className="h-7 bg-surface font-mono text-xs"
                              />
                            </Field>
                            <Field label={t("usage.pricingCacheRead")}>
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                value={ep.cacheReadRaw}
                                onChange={(event) =>
                                  updateCustomEndpoint(index, (current) => ({
                                    ...current,
                                    cacheReadRaw: event.target.value,
                                  }))
                                }
                                placeholder="0"
                                className="h-7 bg-surface font-mono text-xs"
                              />
                            </Field>
                            <Field label={t("usage.pricingCacheWrite")}>
                              <Input
                                type="number"
                                min="0"
                                step="any"
                                value={ep.cacheWriteRaw}
                                onChange={(event) =>
                                  updateCustomEndpoint(index, (current) => ({
                                    ...current,
                                    cacheWriteRaw: event.target.value,
                                  }))
                                }
                                placeholder="0"
                                className="h-7 bg-surface font-mono text-xs"
                              />
                            </Field>
                          </div>
                        </details>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            ) : (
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
                  </div>
                ) : null}
              </div>
            )}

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
                {isEditing ? t("settings.updateProvider") : t("settings.saveProvider")}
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
