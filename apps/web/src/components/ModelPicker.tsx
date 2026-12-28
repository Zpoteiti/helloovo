import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Brain,
  Building2,
  Check,
  ChevronDown,
  Cpu,
  Globe,
  Search,
  Sparkles,
  Star,
} from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useClickOutside } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import {
  CAPABILITIES,
  REASONING_TIERS,
  providerLabel,
  reasoningTierLabelKey,
  resolveReasoningTiersForModel,
} from "../lib/models";
import { mergeCatalogModels, readFavorites, writeFavorites } from "../lib/modelPicker";
import type { ModelOption, Source } from "../lib/modelPicker";
import type {
  ModelCapability,
  ModelRef,
  ProviderCredential,
  ReasoningTier,
} from "../lib/types";
import { cn } from "./ui";

function formatCompactTokens(value: number): string {
  if (value >= 1_000_000) {
    const num = value / 1_000_000;
    return `${num % 1 === 0 ? num.toFixed(0) : num.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const num = value / 1_000;
    return `${num % 1 === 0 ? num.toFixed(0) : num.toFixed(1)}K`;
  }
  return String(value);
}

function SelectTriggerContent({
  value,
  isOrg,
  isGlobal,
  isFree,
  reasoningChip,
}: {
  value?: ModelRef | null;
  isOrg: boolean;
  isGlobal: boolean;
  isFree: boolean;
  reasoningChip: string | null;
}) {
  const { t } = useI18n();
  const Icon = isFree ? Sparkles : isGlobal ? Globe : isOrg ? Building2 : Cpu;
  return (
    <>
      <Icon className="h-3.5 w-3.5 shrink-0 text-accent" />
      <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
        {value?.modelId || t("chat.selectModel")}
      </span>
      {reasoningChip ? (
        <span className="shrink-0 rounded bg-accent/12 px-1.5 py-0.5 text-[10px] font-medium leading-none text-accent">
          {reasoningChip}
        </span>
      ) : null}
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-faint" />
    </>
  );
}

export function ModelPicker({
  capability = "chat",
  value,
  onChange,
  allowClear = false,
  placement = "bottom",
  align = "left",
  showCapabilityFilter = true,
  showReasoning = false,
  className,
  buttonClassName,
}: {
  capability?: ModelCapability;
  value?: ModelRef | null;
  onChange: (value: ModelRef | null) => void;
  allowClear?: boolean;
  placement?: "top" | "bottom";
  align?: "left" | "right";
  showCapabilityFilter?: boolean;
  showReasoning?: boolean;
  className?: string;
  buttonClassName?: string;
}) {
  const { t } = useI18n();
  const { me, setMe } = useAuth();
  const [open, setOpen] = useState(false);
  const [filterCapability, setFilterCapability] = useState<ModelCapability>(capability);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [credentialId, setCredentialId] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [favOnly, setFavOnly] = useState(false);
  const [favorites, setFavorites] = useState<Set<string>>(() =>
    me?.favoriteModels?.length ? new Set(me.favoriteModels) : readFavorites(),
  );
  const [customModel, setCustomModel] = useState("");
  const [telemetrySaving, setTelemetrySaving] = useState(false);
  const [reasoningTarget, setReasoningTarget] = useState<{
    credential: ProviderCredential;
    modelId: string;
  } | null>(null);
  const wrapperRef = useClickOutside<HTMLDivElement>(() => setOpen(false), open);
  const reasoningPanelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) {
      setReasoningTarget(null);
      return;
    }
    setFilterCapability(capability);
    setQuery("");
    setFavOnly(false);
    setCustomModel("");
  }, [open, capability]);

  useEffect(() => {
    if (me?.favoriteModels && me.favoriteModels.length > 0) {
      setFavorites(new Set(me.favoriteModels));
    }
  }, [me?.favoriteModels]);

  useEffect(() => {
    writeFavorites(favorites);
  }, [favorites]);

  const credentialsQuery = useQuery({
    queryKey: ["credentials"],
    queryFn: api.getCredentials,
    staleTime: 60_000,
    enabled: open || Boolean(value),
    retry: false,
  });

  const catalogQuery = useQuery({
    queryKey: ["catalog", filterCapability],
    queryFn: () => api.getCatalog(filterCapability),
    staleTime: 10 * 60_000,
    enabled: open || (showReasoning && Boolean(value)),
    retry: false,
  });

  const sources = useMemo<Source[]>(() => {
    const data = credentialsQuery.data;
    if (!data) return [];
    const list: Source[] = [
      {
        id: "personal",
        name: t("chat.modelPickerPersonal"),
        credentials: data.personal.filter(
          (cred) => (cred.capability ?? "chat") === filterCapability,
        ),
      },
    ];
    for (const org of data.orgs) {
      list.push({
        id: org.orgId,
        name: org.orgName,
        credentials: org.credentials.filter(
          (cred) => (cred.capability ?? "chat") === filterCapability,
        ),
      });
    }
    const globalCreds = (data.global ?? []).filter(
      (cred) => (cred.capability ?? "chat") === filterCapability,
    );
    if (globalCreds.length > 0) {
      list.push({
        id: "global",
        name: t("chat.modelPickerGlobal"),
        credentials: globalCreds,
      });
    }
    return list.filter((source) => source.credentials.length > 0);
  }, [credentialsQuery.data, filterCapability, t]);

  const catalog = catalogQuery.data ?? [];

  const selectedSource = sources.find((source) => source.id === sourceId) ?? sources[0] ?? null;
  const selectedCredential =
    selectedSource?.credentials.find((cred) => cred.id === credentialId) ??
    selectedSource?.credentials[0] ??
    null;

  useEffect(() => {
    if (!open) return;
    if (sources.length === 0) {
      setSourceId(null);
      setCredentialId(null);
      return;
    }
    if (!sourceId || !sources.some((source) => source.id === sourceId)) {
      const matching = sources.find((source) =>
        source.credentials.some((cred) => cred.id === value?.credentialId),
      );
      const nextSource = matching ?? sources[0] ?? null;
      setSourceId(nextSource?.id ?? null);
      const nextCredential =
        nextSource?.credentials.find((cred) => cred.id === value?.credentialId) ??
        nextSource?.credentials[0] ??
        null;
      setCredentialId(nextCredential?.id ?? null);
      return;
    }
    if (
      selectedSource &&
      (!credentialId || !selectedSource.credentials.some((cred) => cred.id === credentialId))
    ) {
      setCredentialId(selectedSource.credentials[0]?.id ?? null);
    }
  }, [open, sources, sourceId, credentialId, selectedSource, value?.credentialId]);

  const allCredentials = useMemo<ProviderCredential[]>(() => {
    const data = credentialsQuery.data;
    if (!data) return [];
    return [
      ...data.personal,
      ...data.orgs.flatMap((org) => org.credentials),
      ...(data.global ?? []),
    ];
  }, [credentialsQuery.data]);

  const selectedCredentialForValue = value
    ? allCredentials.find((cred) => cred.id === value.credentialId)
    : undefined;

  const sourceNameForValue = useMemo(() => {
    const data = credentialsQuery.data;
    if (!data || !selectedCredentialForValue) return null;
    if (selectedCredentialForValue.isGlobal || selectedCredentialForValue.isSystemFree) {
      return t("chat.modelPickerGlobal");
    }
    if (selectedCredentialForValue.orgId) {
      return (
        data.orgs.find((org) => org.orgId === selectedCredentialForValue.orgId)?.orgName ??
        null
      );
    }
    return t("chat.modelPickerPersonal");
  }, [credentialsQuery.data, selectedCredentialForValue, t]);

  const tiersForValue = useMemo(() => {
    if (!showReasoning || !value) return [];
    const allowed = new Set(
      resolveReasoningTiersForModel(
        value.modelId,
        selectedCredentialForValue,
        catalog,
      ),
    );
    return REASONING_TIERS.filter((item) => allowed.has(item.value));
  }, [showReasoning, value, selectedCredentialForValue, catalog]);

  const currentReasoning: ReasoningTier = value?.reasoning ?? "provider-default";
  const safeReasoning: ReasoningTier = tiersForValue.some(
    (item) => item.value === currentReasoning,
  )
    ? currentReasoning
    : "provider-default";

  const activeReasoningTarget = useMemo(() => {
    if (!showReasoning) return null;
    if (reasoningTarget) return reasoningTarget;
    if (value && selectedCredentialForValue) {
      return { credential: selectedCredentialForValue, modelId: value.modelId };
    }
    return null;
  }, [showReasoning, reasoningTarget, value, selectedCredentialForValue]);

  const activeReasoningTiers = useMemo(() => {
    if (!activeReasoningTarget) return [];
    const allowed = new Set(
      resolveReasoningTiersForModel(
        activeReasoningTarget.modelId,
        activeReasoningTarget.credential,
        catalog,
      ),
    );
    return REASONING_TIERS.filter((item) => allowed.has(item.value));
  }, [activeReasoningTarget, catalog]);

  const showReasoningColumn =
    Boolean(showReasoning && activeReasoningTarget && activeReasoningTiers.length > 1);

  const reasoningChip =
    showReasoning && tiersForValue.length > 1 && safeReasoning !== "provider-default"
      ? t(reasoningTierLabelKey(safeReasoning))
      : null;

  const triggerTooltip = value
    ? [
        sourceNameForValue,
        selectedCredentialForValue?.label,
        value.modelId,
        showReasoning && tiersForValue.length > 1
          ? `${t("chat.reasoningLabel")}: ${t(reasoningTierLabelKey(safeReasoning))}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : t("chat.selectModel");

  const toggleFavorite = (key: string) => {
    const next = new Set(favorites);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    setFavorites(next);
    const list = Array.from(next);
    if (me) setMe({ ...me, favoriteModels: list });
    void api.patchMe({ favoriteModels: list }).catch(() => undefined);
  };

  const handleEnableTelemetry = async () => {
    setTelemetrySaving(true);
    try {
      await api.patchMe({ telemetryOptIn: true });
      if (me) setMe({ ...me, telemetryOptIn: true });
    } catch {
      // Non-blocking optional nudge.
    } finally {
      setTelemetrySaving(false);
    }
  };

  const selectModel = (credential: ProviderCredential, modelId: string) => {
    const trimmed = modelId.trim();
    if (!trimmed) return;
    const allowed = resolveReasoningTiersForModel(trimmed, credential, catalog);
    const nextReasoning: ReasoningTier =
      value?.reasoning && allowed.includes(value.reasoning)
        ? value.reasoning
        : "provider-default";
    onChange({
      credentialId: credential.id,
      modelId: trimmed,
      reasoning: nextReasoning,
    });
    if (showReasoning && allowed.length > 1) {
      setReasoningTarget({ credential, modelId: trimmed });
      requestAnimationFrame(() => {
        reasoningPanelRef.current?.scrollIntoView({
          behavior: "smooth",
          block: "nearest",
        });
      });
      return;
    }
    setOpen(false);
  };

  const selectReasoning = (tier: ReasoningTier) => {
    if (!activeReasoningTarget) return;
    onChange({
      credentialId: activeReasoningTarget.credential.id,
      modelId: activeReasoningTarget.modelId,
      reasoning: tier,
    });
    setOpen(false);
  };

  const filteredFlat = useMemo(() => {
    if (!query.trim() && !favOnly) return [];
    const needle = query.trim().toLowerCase();
    const results: Array<{ source: Source; credential: ProviderCredential; model: ModelOption }> = [];
    for (const source of sources) {
      for (const credential of source.credentials) {
        const models = mergeCatalogModels(credential, catalog);
        for (const model of models) {
          const favKey = `${credential.id}:${model.modelId}`;
          if (favOnly && !favorites.has(favKey)) continue;
          const haystack = `${model.modelId} ${model.name} ${credential.label} ${providerLabel(credential.provider, credential.baseUrl)} ${source.name}`.toLowerCase();
          if (needle && !haystack.includes(needle)) continue;
          results.push({ source, credential, model });
        }
      }
    }
    return results;
  }, [query, favOnly, sources, catalog, favorites]);

  const credentialModels = selectedCredential
    ? mergeCatalogModels(selectedCredential, catalog)
    : [];
  const isSearching = query.trim().length > 0 || favOnly;

  const modelRow = (
    _source: Source,
    credential: ProviderCredential,
    model: ModelOption,
    showContext: boolean,
  ) => {
    const favKey = `${credential.id}:${model.modelId}`;
    const selected =
      value?.credentialId === credential.id && value?.modelId === model.modelId;
    return (
      <div
        key={`${credential.id}:${model.modelId}`}
        className={cn(
          "group flex items-center gap-1 rounded-lg pr-1 transition-colors",
          selected ? "bg-accent/10" : "hover:bg-surface2",
        )}
      >
        <button
          type="button"
          onClick={() => selectModel(credential, model.modelId)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2 py-1.5 text-left"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-xs font-medium text-text">
              {model.name || model.modelId}
            </span>
            <span className="flex items-center gap-1.5 text-[10px] text-faint">
              <span className="truncate font-mono">{model.modelId}</span>
              {isSearching ? <span className="truncate">· {credential.label}</span> : null}
              {showContext && model.contextWindow ? (
                <span className="shrink-0">· {Math.round(model.contextWindow / 1000)}K</span>
              ) : null}
            </span>
          </span>
          {selected ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" /> : null}
        </button>
        <button
          type="button"
          onClick={() => toggleFavorite(favKey)}
          className="flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-faint hover:text-warning"
          title={t("chat.modelPickerFavorites")}
          aria-label={t("chat.modelPickerFavorites")}
        >
          <Star
            className={cn("h-3.5 w-3.5", favorites.has(favKey) && "fill-warning text-warning")}
          />
        </button>
      </div>
    );
  };

  const reasoningColumn =
    showReasoningColumn && activeReasoningTarget ? (
      <div
        ref={reasoningPanelRef}
        className="border-t border-border/70 p-2 sm:overflow-y-auto sm:border-t-0 sm:border-l sm:p-1.5"
      >
        <div className="mb-1.5 flex items-center gap-1 px-1.5 sm:mb-1 sm:py-1">
          <Brain className="h-3 w-3 shrink-0 text-accent" />
          <p className="truncate text-[10px] font-semibold tracking-wider text-faint uppercase">
            {t("chat.reasoningLabel")}
          </p>
        </div>
        <p className="mb-1.5 truncate px-1.5 font-mono text-[10px] text-faint">
          {activeReasoningTarget.modelId}
        </p>
        <div className="flex flex-wrap gap-1 sm:flex-col sm:gap-0.5">
          {activeReasoningTiers.map((item) => {
            const activeTargetMatchesValue =
              value?.credentialId === activeReasoningTarget.credential.id &&
              value?.modelId === activeReasoningTarget.modelId;
            const currentTier: ReasoningTier = activeTargetMatchesValue
              ? activeReasoningTiers.some((tier) => tier.value === (value?.reasoning ?? "provider-default"))
                ? (value?.reasoning ?? "provider-default")
                : "provider-default"
              : "provider-default";
            const active = item.value === currentTier;
            return (
              <button
                key={item.value}
                type="button"
                onClick={() => selectReasoning(item.value)}
                className={cn(
                  "flex cursor-pointer items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors sm:w-full",
                  active
                    ? "bg-accent/10 font-medium text-accent"
                    : "bg-surface2 text-text hover:bg-surface3 sm:bg-transparent sm:hover:bg-surface2",
                )}
              >
                <span className="whitespace-nowrap">{t(item.labelKey)}</span>
                {active ? <Check className="hidden h-3 w-3 shrink-0 text-accent sm:inline" /> : null}
              </button>
            );
          })}
        </div>
      </div>
    ) : null;

  const popoverMaxWidth = showReasoningColumn
    ? isSearching
      ? "min(680px, calc(100vw - 2rem))"
      : "min(760px, calc(100vw - 2rem))"
    : "min(700px, calc(100vw - 2rem))";

  return (
    <div ref={wrapperRef} className={cn("relative inline-flex min-w-0", className)}>
      <div className="inline-flex min-w-0 items-center">
        <button
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          title={triggerTooltip}
          aria-label={triggerTooltip}
          className={cn(
            "inline-flex h-8 max-w-[240px] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2.5 text-xs text-text transition-colors hover:border-border-strong hover:bg-surface3 sm:max-w-[320px]",
            buttonClassName,
          )}
        >
          <SelectTriggerContent
            value={value}
            isOrg={Boolean(selectedCredentialForValue?.orgId)}
            isGlobal={Boolean(selectedCredentialForValue?.isGlobal)}
            isFree={Boolean(selectedCredentialForValue?.isSystemFree)}
            reasoningChip={reasoningChip}
          />
        </button>
        {allowClear && value ? (
          <button
            type="button"
            onClick={() => onChange(null)}
            className="ml-1 flex h-7 w-7 cursor-pointer items-center justify-center rounded-md text-faint hover:bg-surface2 hover:text-text"
            title={t("common.remove")}
          >
            ×
          </button>
        ) : null}
      </div>

      {open ? (
        <div
          className={cn(
            "absolute z-50 overflow-hidden rounded-xl border border-border bg-surface shadow-2xl shadow-black/40",
            placement === "top" ? "bottom-full mb-2" : "top-full mt-2",
            align === "right" ? "right-0" : "left-0",
          )}
          style={{ width: popoverMaxWidth }}
        >
          <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2.5">
            <div className="relative min-w-[160px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("chat.modelPickerSearch")}
                className="h-8 w-full rounded-lg border border-border bg-surface2 pr-2 pl-8 text-xs text-text placeholder:text-faint focus:border-accent/60 focus:outline-none"
                autoFocus
              />
            </div>
            <button
              type="button"
              onClick={() => setFavOnly((prev) => !prev)}
              className={cn(
                "inline-flex h-8 cursor-pointer items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition-colors",
                favOnly
                  ? "border-warning/40 bg-warning/10 text-warning"
                  : "border-border bg-surface2 text-muted hover:text-text",
              )}
              title={t("chat.modelPickerFavFilter")}
            >
              <Star className={cn("h-3.5 w-3.5", favOnly && "fill-warning")} />
              {t("chat.modelPickerFavorites")}
            </button>
          </div>

          {showCapabilityFilter && CAPABILITIES.length > 1 ? (
            <div className="flex flex-wrap items-center gap-1.5 border-b border-border/70 px-3 py-2">
              {CAPABILITIES.map((cap) => (
                <button
                  key={cap}
                  type="button"
                  onClick={() => {
                    setFilterCapability(cap);
                    setSourceId(null);
                    setCredentialId(null);
                    setReasoningTarget(null);
                  }}
                  className={cn(
                    "cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors",
                    filterCapability === cap
                      ? "border-accent/35 bg-accent/12 text-accent"
                      : "border-border bg-surface2 text-muted hover:text-text",
                  )}
                >
                  {cap === "voice_realtime" ? t("settings.voiceModels") : t("chat.capChat")}
                </button>
              ))}
              <span className="ml-auto hidden text-[10px] text-faint sm:inline">
                {t("chat.modelPickerTitle")}
              </span>
            </div>
          ) : null}

          {credentialsQuery.isLoading ? (
            <div className="px-4 py-8 text-center text-xs text-muted">{t("common.loading")}</div>
          ) : sources.length === 0 ? (
            <div className="px-4 py-8 text-center text-xs text-muted">
              {t("chat.modelPickerEmpty")}
            </div>
          ) : isSearching ? (
            <div
              className={cn(
                "max-h-[340px] overflow-y-auto",
                showReasoningColumn && "grid grid-cols-1 sm:grid-cols-[1fr_156px] sm:overflow-hidden",
              )}
            >
              <div className="max-h-[340px] overflow-y-auto p-1.5">
                {filteredFlat.length === 0 ? (
                  <p className="px-3 py-6 text-center text-xs text-muted">
                    {t("chat.modelPickerEmpty")}
                  </p>
                ) : (
                  filteredFlat.map(({ source, credential, model }) =>
                    modelRow(source, credential, model, true),
                  )
                )}
              </div>
              {reasoningColumn}
            </div>
          ) : (
            <div
              className={cn(
                "grid max-h-[360px] grid-cols-1 overflow-y-auto sm:overflow-hidden",
                showReasoningColumn
                  ? "sm:grid-cols-[118px_144px_minmax(0,1fr)_136px]"
                  : "sm:grid-cols-[132px_164px_1fr]",
              )}
            >
              <div className="border-b border-border/70 p-1.5 sm:overflow-y-auto sm:border-r sm:border-b-0">
                <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-faint uppercase">
                  {t("chat.modelPickerSource")}
                </p>
                {sources.map((source) => (
                  <button
                    key={source.id}
                    type="button"
                    onClick={() => {
                      setSourceId(source.id);
                      setCredentialId(source.credentials[0]?.id ?? null);
                    }}
                    className={cn(
                      "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors",
                      selectedSource?.id === source.id
                        ? "bg-accent/10 text-accent"
                        : "text-text hover:bg-surface2",
                    )}
                  >
                    <span className="truncate">{source.name}</span>
                    <span className="text-[10px] text-faint">{source.credentials.length}</span>
                  </button>
                ))}
              </div>

              <div className="border-b border-border/70 p-1.5 sm:overflow-y-auto sm:border-r sm:border-b-0">
                <p className="px-2 py-1 text-[10px] font-semibold tracking-wider text-faint uppercase">
                  {t("settings.provider")}
                </p>
                {(selectedSource?.credentials ?? []).map((credential) => (
                  <button
                    key={credential.id}
                    type="button"
                    onClick={() => setCredentialId(credential.id)}
                    className={cn(
                      "flex w-full cursor-pointer flex-col rounded-lg px-2 py-1.5 text-left transition-colors",
                      selectedCredential?.id === credential.id
                        ? "bg-accent/10"
                        : "hover:bg-surface2",
                    )}
                  >
                    <span
                      className={cn(
                        "truncate text-xs font-medium",
                        selectedCredential?.id === credential.id ? "text-accent" : "text-text",
                      )}
                    >
                      {credential.label}
                    </span>
                    <span className="truncate text-[10px] text-faint">
                      {providerLabel(credential.provider, credential.baseUrl)}
                      {credential.isSystemFree ? ` · ${t("chat.modelPickerFreeTier")}` : ""}
                    </span>
                  </button>
                ))}
              </div>

              <div className="flex min-h-[220px] flex-col sm:max-h-[360px]">
                <div className="flex-1 overflow-y-auto p-1.5">
                  {!selectedCredential ? (
                    <p className="px-3 py-6 text-center text-xs text-muted">
                      {t("chat.modelPickerEmpty")}
                    </p>
                  ) : credentialModels.length === 0 ? (
                    <p className="px-3 py-6 text-center text-xs text-muted">
                      {t("chat.modelPickerEmpty")}
                    </p>
                  ) : (
                    credentialModels.map((model) =>
                      modelRow(selectedSource!, selectedCredential, model, true),
                    )
                  )}
                </div>
                {selectedCredential?.isSystemFree ? (
                  <div className="space-y-2 border-t border-border/70 bg-surface2/40 p-2.5 text-[11px] leading-relaxed text-muted">
                    <p>{t("freeModel.disclaimer")}</p>
                    <p className="font-mono text-[10px] text-faint">
                      {selectedCredential.dailyTokenLimit && selectedCredential.dailyTokenLimit > 0
                        ? t("freeModel.dailyQuota", {
                            used: formatCompactTokens(selectedCredential.dailyTokensUsed ?? 0),
                            limit: formatCompactTokens(selectedCredential.dailyTokenLimit),
                          })
                        : t("freeModel.unlimitedQuota")}
                    </p>
                    {!me?.telemetryOptIn ? (
                      <div className="flex items-center justify-between gap-2 rounded-md border border-border/80 bg-surface/60 px-2 py-1.5">
                        <span className="min-w-0 text-[10px] text-muted">
                          {t("freeModel.telemetryNudge")}
                        </span>
                        <button
                          type="button"
                          disabled={telemetrySaving}
                          onClick={() => void handleEnableTelemetry()}
                          className="shrink-0 cursor-pointer rounded bg-accent/12 px-2 py-0.5 text-[10px] font-medium text-accent transition-colors hover:bg-accent/20 disabled:opacity-50"
                        >
                          {t("freeModel.telemetryTurnOn")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : selectedCredential && !selectedCredential.isGlobal ? (
                  <div className="border-t border-border/70 p-2">
                    <p className="mb-1 px-1 text-[10px] text-faint">
                      {t("chat.modelPickerAddHint")}
                    </p>
                    <div className="flex items-center gap-1.5">
                      <input
                        value={customModel}
                        onChange={(event) => setCustomModel(event.target.value)}
                        placeholder="model-id"
                        className="h-7 min-w-0 flex-1 rounded-md border border-border bg-surface2 px-2 font-mono text-[11px] text-text placeholder:text-faint focus:border-accent/60 focus:outline-none"
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            selectModel(selectedCredential, customModel);
                          }
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => selectModel(selectedCredential, customModel)}
                        disabled={!customModel.trim()}
                        className="h-7 cursor-pointer rounded-md bg-accent/15 px-2 text-[11px] font-medium text-accent hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {t("chat.modelPickerCustomAdd")}
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>

              {reasoningColumn}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}
