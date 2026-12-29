import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import {
  Brain,
  Building2,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Cpu,
  Globe,
  Search,
  Sparkles,
  Star,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useIsMobile } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import {
  CAPABILITIES,
  REASONING_TIERS,
  providerLabel,
  reasoningTierLabelKey,
  resolveReasoningTiersForModel,
} from "../lib/models";
import {
  computeDesktopPopoverStyle,
  mergeCatalogModels,
  readFavorites,
  writeFavorites,
} from "../lib/modelPicker";
import type { ModelOption, Source } from "../lib/modelPicker";
import type {
  ModelCapability,
  ModelRef,
  ProviderCredential,
  ReasoningTier,
} from "../lib/types";
import { cn } from "./ui";

type MobileStep = "sources" | "providers" | "models" | "reasoning";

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
        <span className="shrink-0 rounded bg-accent/12 px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent">
          {reasoningChip}
        </span>
      ) : null}
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-faint" />
    </>
  );
}

export function ModelPicker({
  capability = "chat",
  sourcesOverride,
  allowCustomModel = true,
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
  sourcesOverride?: Source[];
  allowCustomModel?: boolean;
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
  const isMobile = useIsMobile(640);
  const [open, setOpen] = useState(false);
  const [filterCapability, setFilterCapability] = useState<ModelCapability>(capability);
  const [sourceId, setSourceId] = useState<string | null>(null);
  const [credentialId, setCredentialId] = useState<string | null>(null);
  const [mobileStep, setMobileStep] = useState<MobileStep>("sources");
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
  const [desktopStyle, setDesktopStyle] = useState<CSSProperties | null>(null);

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const reasoningPanelRef = useRef<HTMLDivElement | null>(null);

  const usingOverride = sourcesOverride !== undefined;

  useEffect(() => {
    if (!open) return;
    const handlePointer = (event: MouseEvent | TouchEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        setOpen(false);
      }
    };
    document.addEventListener("mousedown", handlePointer);
    document.addEventListener("touchstart", handlePointer);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handlePointer);
      document.removeEventListener("touchstart", handlePointer);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      setReasoningTarget(null);
      setDesktopStyle(null);
      return;
    }
    setFilterCapability(capability);
    setQuery("");
    setFavOnly(false);
    setCustomModel("");
    setMobileStep("sources");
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
    enabled: !usingOverride && (open || Boolean(value)),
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
    if (usingOverride) return sourcesOverride;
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
  }, [usingOverride, sourcesOverride, credentialsQuery.data, filterCapability, t]);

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
    if (usingOverride) {
      return sourcesOverride.flatMap((source) => source.credentials);
    }
    const data = credentialsQuery.data;
    if (!data) return [];
    return [
      ...data.personal,
      ...data.orgs.flatMap((org) => org.credentials),
      ...(data.global ?? []),
    ];
  }, [usingOverride, sourcesOverride, credentialsQuery.data]);

  const selectedCredentialForValue = value
    ? allCredentials.find((cred) => cred.id === value.credentialId)
    : undefined;

  const sourceNameForValue = useMemo(() => {
    if (!selectedCredentialForValue) return null;
    if (usingOverride) {
      return (
        sourcesOverride.find((src) =>
          src.credentials.some((cred) => cred.id === selectedCredentialForValue.id),
        )?.name ?? null
      );
    }
    const data = credentialsQuery.data;
    if (!data) return null;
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
  }, [usingOverride, sourcesOverride, credentialsQuery.data, selectedCredentialForValue, t]);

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

  const showReasoningColumn = Boolean(
    showReasoning && activeReasoningTarget && activeReasoningTiers.length > 1,
  );

  const isSearching = query.trim().length > 0 || favOnly;
  const desiredDesktopWidth = showReasoningColumn
    ? isSearching
      ? 680
      : 780
    : 700;

  const updateDesktopPosition = useCallback(() => {
    if (isMobile || !triggerRef.current || typeof window === "undefined") return;
    const rect = triggerRef.current.getBoundingClientRect();
    const pos = computeDesktopPopoverStyle({
      trigger: {
        top: rect.top,
        bottom: rect.bottom,
        left: rect.left,
        right: rect.right,
      },
      desiredWidth: desiredDesktopWidth,
      placement,
      align,
      viewportWidth: window.innerWidth,
      viewportHeight: window.innerHeight,
    });
    setDesktopStyle({
      position: "fixed",
      width: pos.width,
      left: pos.left,
      ...(pos.top !== undefined ? { top: pos.top } : {}),
      ...(pos.bottom !== undefined ? { bottom: pos.bottom } : {}),
      maxHeight: pos.maxHeight,
    });
  }, [isMobile, desiredDesktopWidth, placement, align]);

  useLayoutEffect(() => {
    if (!open || isMobile) return;
    updateDesktopPosition();
    window.addEventListener("resize", updateDesktopPosition);
    window.addEventListener("scroll", updateDesktopPosition, true);
    return () => {
      window.removeEventListener("resize", updateDesktopPosition);
      window.removeEventListener("scroll", updateDesktopPosition, true);
    };
  }, [open, isMobile, updateDesktopPosition]);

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
      if (isMobile) {
        setMobileStep("reasoning");
      } else {
        requestAnimationFrame(() => {
          reasoningPanelRef.current?.scrollIntoView({
            behavior: "smooth",
            block: "nearest",
          });
        });
      }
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
          className={cn(
            "flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 text-left",
            isMobile ? "min-h-11 py-2" : "py-1.5",
          )}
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
          className={cn(
            "flex shrink-0 cursor-pointer items-center justify-center rounded-md text-faint hover:text-warning",
            isMobile ? "h-9 w-9" : "h-6 w-6",
          )}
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

  const renderReasoningList = (compactMobile = false) =>
    activeReasoningTarget
      ? activeReasoningTiers.map((item) => {
          const activeTargetMatchesValue =
            value?.credentialId === activeReasoningTarget.credential.id &&
            value?.modelId === activeReasoningTarget.modelId;
          const currentTier: ReasoningTier = activeTargetMatchesValue
            ? activeReasoningTiers.some(
                (tier) => tier.value === (value?.reasoning ?? "provider-default"),
              )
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
                "flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 text-left text-xs transition-colors",
                compactMobile ? "min-h-11 py-2" : "py-1.5",
                active
                  ? "bg-accent/10 font-medium text-accent"
                  : "text-text hover:bg-surface2",
              )}
            >
              <span className="truncate">{t(item.labelKey)}</span>
              {active ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" /> : null}
            </button>
          );
        })
      : null;

  const reasoningColumn =
    showReasoningColumn && activeReasoningTarget ? (
      <div
        ref={reasoningPanelRef}
        className="min-h-0 overflow-y-auto border-l border-border/70 p-1.5"
      >
        <div className="mb-1 flex items-center gap-1 px-1.5 py-1">
          <Brain className="h-3 w-3 shrink-0 text-accent" />
          <p className="truncate text-[10px] font-semibold tracking-wider text-faint uppercase">
            {t("chat.reasoningLabel")}
          </p>
        </div>
        <p className="mb-1.5 truncate px-1.5 font-mono text-[10px] text-faint">
          {activeReasoningTarget.modelId}
        </p>
        <div className="flex flex-col gap-0.5">{renderReasoningList(false)}</div>
      </div>
    ) : null;

  const credentialFooter = selectedCredential?.isSystemFree ? (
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
  ) : allowCustomModel && selectedCredential && !selectedCredential.isGlobal ? (
    <div className="border-t border-border/70 p-2">
      <p className="mb-1 px-1 text-[10px] text-faint">{t("chat.modelPickerAddHint")}</p>
      <div className="flex items-center gap-1.5">
        <input
          value={customModel}
          onChange={(event) => setCustomModel(event.target.value)}
          placeholder="model-id"
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-surface2 px-2 font-mono text-base text-text placeholder:text-faint focus:border-accent/60 focus:outline-none sm:h-7 sm:text-[11px]"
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
          className="h-8 shrink-0 cursor-pointer rounded-md bg-accent/15 px-2.5 text-[11px] font-medium text-accent hover:bg-accent/25 disabled:cursor-not-allowed disabled:opacity-40 sm:h-7 sm:px-2"
        >
          {t("chat.modelPickerCustomAdd")}
        </button>
      </div>
    </div>
  ) : null;

  const capFilterBar =
    showCapabilityFilter && !usingOverride && CAPABILITIES.length > 1 ? (
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-border/70 px-3 py-2">
        {CAPABILITIES.map((cap) => (
          <button
            key={cap}
            type="button"
            onClick={() => {
              setFilterCapability(cap);
              setSourceId(null);
              setCredentialId(null);
              setReasoningTarget(null);
              setMobileStep("sources");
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
    ) : null;

  const searchBar = (
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-2.5">
      <div className="relative min-w-0 flex-1">
        <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t("chat.modelPickerSearch")}
          className="h-9 w-full rounded-lg border border-border bg-surface2 pr-2 pl-8 text-base text-text placeholder:text-faint focus:border-accent/60 focus:outline-none sm:h-8 sm:text-xs"
          autoFocus={!isMobile}
        />
      </div>
      <button
        type="button"
        onClick={() => setFavOnly((prev) => !prev)}
        className={cn(
          "inline-flex h-9 shrink-0 cursor-pointer items-center gap-1 rounded-lg border px-2.5 text-[11px] font-medium transition-colors sm:h-8",
          favOnly
            ? "border-warning/40 bg-warning/10 text-warning"
            : "border-border bg-surface2 text-muted hover:text-text",
        )}
        title={t("chat.modelPickerFavFilter")}
      >
        <Star className={cn("h-3.5 w-3.5", favOnly && "fill-warning")} />
        <span className="hidden sm:inline">{t("chat.modelPickerFavorites")}</span>
      </button>
    </div>
  );

  const mobileBackTarget: MobileStep | null =
    mobileStep === "providers"
      ? "sources"
      : mobileStep === "models"
        ? "providers"
        : mobileStep === "reasoning"
          ? "models"
          : null;

  const mobileHeading =
    mobileStep === "sources"
      ? t("chat.modelPickerSource")
      : mobileStep === "providers"
        ? selectedSource?.name || t("settings.provider")
        : mobileStep === "models"
          ? selectedCredential?.label || t("chat.modelPickerTitle")
          : t("chat.reasoningLabel");

  const mobileContent = !usingOverride && credentialsQuery.isLoading ? (
    <div className="px-4 py-8 text-center text-xs text-muted">{t("common.loading")}</div>
  ) : sources.length === 0 ? (
    <div className="px-4 py-8 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</div>
  ) : isSearching ? (
    <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
      {filteredFlat.length === 0 ? (
        <p className="px-3 py-6 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</p>
      ) : (
        filteredFlat.map(({ source, credential, model }) =>
          modelRow(source, credential, model, true),
        )
      )}
    </div>
  ) : mobileStep === "sources" ? (
    <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
      {sources.map((source) => (
        <button
          key={source.id}
          type="button"
          onClick={() => {
            setSourceId(source.id);
            setCredentialId(source.credentials[0]?.id ?? null);
            setMobileStep("providers");
          }}
          className={cn(
            "flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left text-sm transition-colors",
            selectedSource?.id === source.id
              ? "bg-accent/10 font-medium text-accent"
              : "text-text hover:bg-surface2",
          )}
        >
          <span className="truncate">{source.name}</span>
          <span className="flex shrink-0 items-center gap-1.5 text-xs text-faint">
            <span>{source.credentials.length}</span>
            <ChevronRight className="h-4 w-4" />
          </span>
        </button>
      ))}
    </div>
  ) : mobileStep === "providers" ? (
    <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
      {(selectedSource?.credentials ?? []).map((credential) => (
        <button
          key={credential.id}
          type="button"
          onClick={() => {
            setCredentialId(credential.id);
            setMobileStep("models");
          }}
          className={cn(
            "flex min-h-12 w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors",
            selectedCredential?.id === credential.id
              ? "bg-accent/10"
              : "hover:bg-surface2",
          )}
        >
          <span className="min-w-0 flex-1">
            <span
              className={cn(
                "block truncate text-sm font-medium",
                selectedCredential?.id === credential.id ? "text-accent" : "text-text",
              )}
            >
              {credential.label}
            </span>
            <span className="block truncate text-[11px] text-faint">
              {providerLabel(credential.provider, credential.baseUrl)}
              {credential.isSystemFree ? ` · ${t("chat.modelPickerFreeTier")}` : ""}
            </span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-faint" />
        </button>
      ))}
    </div>
  ) : mobileStep === "models" ? (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {!selectedCredential || credentialModels.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</p>
        ) : (
          credentialModels.map((model) =>
            modelRow(selectedSource!, selectedCredential, model, true),
          )
        )}
      </div>
      {credentialFooter}
    </div>
  ) : (
    <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
      {activeReasoningTarget ? (
        <p className="truncate px-2 pb-1 font-mono text-[11px] text-faint">
          {activeReasoningTarget.modelId}
        </p>
      ) : null}
      {renderReasoningList(true)}
    </div>
  );

  const desktopContent = !usingOverride && credentialsQuery.isLoading ? (
    <div className="px-4 py-8 text-center text-xs text-muted">{t("common.loading")}</div>
  ) : sources.length === 0 ? (
    <div className="px-4 py-8 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</div>
  ) : isSearching ? (
    <div
      className={cn(
        "min-h-0 flex-1 overflow-hidden",
        showReasoningColumn && "grid grid-cols-[1fr_156px]",
      )}
    >
      <div className="h-full max-h-[340px] overflow-y-auto p-1.5">
        {filteredFlat.length === 0 ? (
          <p className="px-3 py-6 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</p>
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
        "grid min-h-0 flex-1 overflow-hidden",
        showReasoningColumn
          ? "grid-cols-[118px_144px_minmax(0,1fr)_156px]"
          : "grid-cols-[132px_164px_minmax(0,1fr)]",
      )}
    >
      <div className="min-h-0 overflow-y-auto border-r border-border/70 p-1.5">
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

      <div className="min-h-0 overflow-y-auto border-r border-border/70 p-1.5">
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
              selectedCredential?.id === credential.id ? "bg-accent/10" : "hover:bg-surface2",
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

      <div className="flex min-h-0 min-w-0 flex-col">
        <div className="min-h-[180px] flex-1 overflow-y-auto p-1.5">
          {!selectedCredential || credentialModels.length === 0 ? (
            <p className="px-3 py-6 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</p>
          ) : (
            credentialModels.map((model) =>
              modelRow(selectedSource!, selectedCredential, model, true),
            )
          )}
        </div>
        {credentialFooter}
      </div>

      {reasoningColumn}
    </div>
  );

  const portal =
    open && typeof document !== "undefined"
      ? createPortal(
          isMobile ? (
            <>
              <div
                className="fixed inset-0 z-[89] bg-black/50 backdrop-blur-[1px]"
                aria-hidden="true"
                onClick={() => setOpen(false)}
              />
              <div
                ref={panelRef}
                role="dialog"
                aria-modal="true"
                aria-label={t("chat.modelPickerTitle")}
                className="fixed inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-[90] flex max-h-[75dvh] flex-col overflow-hidden rounded-2xl border border-border bg-surface shadow-2xl shadow-black/45"
              >
                <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-2">
                  {mobileBackTarget && !isSearching ? (
                    <button
                      type="button"
                      onClick={() => setMobileStep(mobileBackTarget)}
                      aria-label={t("setup.back")}
                      className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface2 hover:text-text"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                  ) : null}
                  <span className="min-w-0 flex-1 truncate px-1 text-sm font-semibold text-text">
                    {isSearching ? t("chat.modelPickerTitle") : mobileHeading}
                  </span>
                  <button
                    type="button"
                    onClick={() => setOpen(false)}
                    aria-label={t("common.close")}
                    className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface2 hover:text-text"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
                {searchBar}
                {capFilterBar}
                {mobileContent}
              </div>
            </>
          ) : (
            <div
              ref={panelRef}
              style={
                desktopStyle ?? {
                  position: "fixed",
                  width: Math.min(desiredDesktopWidth, window.innerWidth - 24),
                  left: 12,
                  top: 12,
                  maxHeight: 420,
                  visibility: "hidden",
                }
              }
              className="z-[90] flex flex-col overflow-hidden rounded-xl border border-border bg-surface shadow-2xl shadow-black/40"
            >
              {searchBar}
              {capFilterBar}
              {desktopContent}
            </div>
          ),
          document.body,
        )
      : null;

  return (
    <div ref={wrapperRef} className={cn("relative inline-flex min-w-0", className)}>
      <div className="inline-flex w-full min-w-0 items-center">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen((prev) => !prev)}
          title={triggerTooltip}
          aria-label={triggerTooltip}
          aria-expanded={open}
          className={cn(
            "inline-flex h-8 max-w-[240px] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2.5 text-xs text-text transition-colors hover:border-border-strong hover:bg-surface3 sm:max-w-[320px]",
            buttonClassName,
          )}
        >
          <SelectTriggerContent
            value={value}
            isOrg={Boolean(
              selectedCredentialForValue?.orgId || selectedCredentialForValue?.isShared,
            )}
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
      {portal}
    </div>
  );
}
