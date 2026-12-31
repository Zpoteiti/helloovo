import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import { isEnter } from "../lib/keyboard";
import { useModelPreferences } from "../lib/useModelPreferences";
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
  buildModelOptions,
  findPickerCredential,
  readFavorites,
  writeFavorites,
} from "../lib/modelPicker";
import type { Source } from "../lib/modelPicker";
import type {
  CatalogEntry,
  MeResponse,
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

const emptyCatalog: CatalogEntry[] = [];
const backSteps: Record<MobileStep, MobileStep | null> = {
  sources: null,
  providers: "sources",
  models: "providers",
  reasoning: "models",
};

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
  const { me } = useAuth();
  const savePreferences = useModelPreferences();
  const client = useQueryClient();
  const [hostWidth, setHostWidth] = useState(() => typeof window === "undefined" ? 0 : window.innerWidth);
  const isMobile = hostWidth > 0 && hostWidth < 640;
  const [open, setOpen] = useState(false);
  const [filterCapability, setFilterCapability] = useState<ModelCapability>(capability);
  const [credentialId, setCredentialId] = useState<string>();
  const [mobileStep, setMobileStep] = useState<MobileStep>("sources");
  const [query, setQuery] = useState("");
  const [favOnly, setFavOnly] = useState(false);
  const favorites = useMemo(
    () => me?.favoriteModels ? new Set(me.favoriteModels) : readFavorites(),
    [me?.favoriteModels],
  );
  const [customModel, setCustomModel] = useState("");
  const telemetry = useMutation({
    mutationFn: () => api.patchMe({ telemetryOptIn: true }),
    onSuccess: ({ user }) => {
      client.setQueryData<MeResponse>(["me"], (current) =>
        current?.user.id === user.id ? { ...current, telemetryOptIn: true } : current,
      );
    },
  });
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
    const handlePointer = ({ target }: PointerEvent) => {
      if (!(target instanceof Node)) return;
      if (wrapperRef.current?.contains(target) || panelRef.current?.contains(target)) return;
      setOpen(false);
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.stopPropagation();
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", handlePointer);
    document.addEventListener("keydown", handleKey, true);
    return () => {
      document.removeEventListener("pointerdown", handlePointer);
      document.removeEventListener("keydown", handleKey, true);
    };
  }, [open]);

  const openPicker = () => {
    setFilterCapability(capability);
    setQuery("");
    setFavOnly(false);
    setCustomModel("");
    setReasoningTarget(null);
    setMobileStep("sources");
    setOpen(true);
  };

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

  const allSources = useMemo<Source[]>(() => {
    if (sourcesOverride) return sourcesOverride;
    const data = credentialsQuery.data;
    if (!data) return [];
    return [
      { id: "personal", name: t("chat.modelPickerPersonal"), credentials: data.personal },
      ...data.orgs.map(({ orgId, orgName, credentials }) => ({
        id: orgId, name: orgName, credentials,
      })),
      { id: "global", name: t("chat.modelPickerGlobal"), credentials: data.global ?? [] },
    ];
  }, [sourcesOverride, credentialsQuery.data, t]);
  const sources = useMemo(() => {
    if (sourcesOverride) return sourcesOverride;
    return allSources
      .map((source) => ({
        ...source,
        credentials: source.credentials.filter((item) => (item.capability ?? "chat") === filterCapability),
      }))
      .filter((source) => source.credentials.length > 0);
  }, [sourcesOverride, allSources, filterCapability]);

  const current = findPickerCredential(allSources, value?.credentialId);
  const currentCredential = current?.credential;
  const browsing = findPickerCredential(sources, credentialId)
    ?? findPickerCredential(sources, value?.credentialId);
  const selectedSource = browsing?.source ?? sources[0];
  const selectedCredential = browsing?.credential ?? selectedSource?.credentials[0];
  const catalog = catalogQuery.data ?? emptyCatalog;
  const needle = query.trim().toLowerCase();
  const isSearching = Boolean(needle || favOnly);
  const only = isSearching ? undefined : selectedCredential;
  const options = useMemo(
    () => open ? buildModelOptions(sources, catalog, only) : [],
    [open, sources, catalog, only],
  );

  const tiersForValue = useMemo(
    () => showReasoning && value
      ? resolveReasoningTiersForModel(value.modelId, currentCredential, catalog)
      : [],
    [showReasoning, value?.modelId, currentCredential, catalog],
  );
  const safeReasoning = value?.reasoning && tiersForValue.includes(value.reasoning)
    ? value.reasoning
    : "provider-default";
  const reasoningChip = tiersForValue.length > 1 && safeReasoning !== "provider-default"
    ? t(reasoningTierLabelKey(safeReasoning))
    : null;
  const currentTarget = currentCredential && value
    ? { credential: currentCredential, modelId: value.modelId }
    : null;
  const target = showReasoning && open ? reasoningTarget ?? currentTarget : null;
  const targetIsCurrent = target && target.credential.id === value?.credentialId
    && target.modelId === value.modelId;
  const tiers = target && !targetIsCurrent
    ? resolveReasoningTiersForModel(target.modelId, target.credential, catalog)
    : tiersForValue;
  const showReasoningColumn = Boolean(target && tiers.length > 1);
  const desiredWidth = showReasoningColumn ? (isSearching ? 680 : 780) : 700;

  // A native Co-Browser resize changes #root's content box without a window resize.
  useLayoutEffect(() => {
    if (!open) return;
    const root = document.getElementById("root");
    const measure = () => {
      const reserved = parseFloat(document.documentElement.style.getPropertyValue("--ovo-browser-width")) || 0;
      setHostWidth(Math.max(1, window.innerWidth - reserved));
    };
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    if (root) observer?.observe(root);
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [open]);

  useLayoutEffect(() => {
    if (!open || isMobile) return;
    function position(event?: Event) {
      if (!triggerRef.current || (event?.target instanceof Node && panelRef.current?.contains(event.target))) {
        return;
      }
      const bounds = computeDesktopPopoverStyle({
        trigger: triggerRef.current.getBoundingClientRect(),
        desiredWidth,
        placement,
        align,
        viewportWidth: hostWidth || window.innerWidth,
        viewportHeight: window.innerHeight,
      });
      setDesktopStyle({ position: "fixed", ...bounds });
    }
    position();
    window.addEventListener("resize", position);
    window.addEventListener("scroll", position, true);
    return () => {
      window.removeEventListener("resize", position);
      window.removeEventListener("scroll", position, true);
    };
  }, [open, isMobile, hostWidth, desiredWidth, placement, align]);

  const triggerTooltip = value
    ? [
        current?.source.name,
        currentCredential?.label,
        value.modelId,
        tiersForValue.length > 1
          ? `${t("chat.reasoningLabel")}: ${t(reasoningTierLabelKey(safeReasoning))}`
          : null,
      ]
        .filter(Boolean)
        .join(" · ")
    : t("chat.selectModel");

  const Icon = currentCredential?.isSystemFree ? Sparkles
    : currentCredential?.isGlobal ? Globe
    : currentCredential?.orgId || currentCredential?.isShared ? Building2 : Cpu;
  const trigger = (
    <div ref={wrapperRef} className={cn("relative inline-flex min-w-0", className)}>
      <div className="inline-flex w-full min-w-0 items-center">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => open ? setOpen(false) : openPicker()}
          title={triggerTooltip}
          aria-label={triggerTooltip}
          aria-expanded={open}
          className={cn(
            "inline-flex h-8 max-w-[240px] min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-surface2 px-2.5 text-xs text-text transition-colors hover:border-border-strong hover:bg-surface3 sm:max-w-[320px]",
            buttonClassName,
          )}
        >
          <Icon className="h-3.5 w-3.5 shrink-0 text-accent" />
          <span className="min-w-0 flex-1 truncate text-left text-xs font-medium">
            {value?.modelId || t("chat.selectModel")}
          </span>
          {reasoningChip && (
            <span className="shrink-0 rounded bg-accent/12 px-1.5 py-0.5 text-[10px] leading-none font-medium text-accent">
              {reasoningChip}
            </span>
          )}
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-faint" />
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
    </div>
  );
  if (!open || typeof document === "undefined") return trigger;

  const toggleFavorite = (key: string) => {
    const next = new Set(favorites);
    if (next.has(key)) next.delete(key);
    else next.add(key);
    writeFavorites(next);
    savePreferences({ favoriteModels: Array.from(next) });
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
      setCredentialId(credential.id);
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
    if (!target) return;
    onChange({
      credentialId: target.credential.id,
      modelId: target.modelId,
      reasoning: tier,
    });
    setOpen(false);
  };

  const visibleOptions = isSearching
    ? options.filter(({ key, search }) => (!favOnly || favorites.has(key)) && search.includes(needle))
    : options;

  const modelRow = ({ credential, model, key }: (typeof options)[number]) => {
    const selected =
      value?.credentialId === credential.id && value?.modelId === model.modelId;
    return (
      <div
        key={key}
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
              {model.contextWindow ? (
                <span className="shrink-0">· {Math.round(model.contextWindow / 1000)}K</span>
              ) : null}
            </span>
          </span>
          {selected ? <Check className="h-3.5 w-3.5 shrink-0 text-accent" /> : null}
        </button>
        <button
          type="button"
          onClick={() => toggleFavorite(key)}
          className={cn(
            "flex shrink-0 cursor-pointer items-center justify-center rounded-md text-faint hover:text-warning",
            isMobile ? "h-9 w-9" : "h-6 w-6",
          )}
          title={t("chat.modelPickerFavorites")}
          aria-pressed={favorites.has(key)}
          aria-label={t("chat.modelPickerFavorites")}
        >
          <Star
            className={cn("h-3.5 w-3.5", favorites.has(key) && "fill-warning text-warning")}
          />
        </button>
      </div>
    );
  };

  const reasoningColumn = target && showReasoningColumn && (!isMobile || mobileStep === "reasoning") && (
    <div
      ref={reasoningPanelRef}
      className="min-h-0 flex-1 overflow-y-auto p-2 sm:border-l sm:border-border/70 sm:p-1.5"
    >
      {!isMobile && (
        <div className="mb-1 flex items-center gap-1 px-1.5 py-1">
          <Brain className="h-3 w-3 shrink-0 text-accent" />
          <p className="truncate text-[10px] font-semibold tracking-wider text-faint uppercase">
            {t("chat.reasoningLabel")}
          </p>
        </div>
      )}
      <p className="truncate px-2 pb-1 font-mono text-[11px] text-faint sm:mb-1.5 sm:px-1.5 sm:pb-0 sm:text-[10px]">
        {target.modelId}
      </p>
      <div className="flex flex-col gap-1 sm:gap-0.5">
        {REASONING_TIERS.filter((item) => tiers.includes(item.value)).map((item) => {
          const active = item.value === (targetIsCurrent ? safeReasoning : "provider-default");
          return (
            <button
              key={item.value}
              type="button"
              aria-pressed={active}
              onClick={() => selectReasoning(item.value)}
              className={cn(
                "flex min-h-11 w-full cursor-pointer items-center justify-between gap-2 rounded-lg px-3 py-2 text-left text-xs transition-colors sm:min-h-0 sm:py-1.5",
                active ? "bg-accent/10 font-medium text-accent" : "text-text hover:bg-surface2",
              )}
            >
              <span className="truncate">{t(item.labelKey)}</span>
              {active && <Check className="h-3.5 w-3.5 shrink-0 text-accent" />}
            </button>
          );
        })}
      </div>
    </div>
  );

  const footerModelId =
    (target && target.credential.id === selectedCredential?.id ? target.modelId : undefined) ??
    (value?.credentialId === selectedCredential?.id ? value?.modelId : undefined) ??
    selectedCredential?.endpoints?.[0]?.modelId;
  const footerEndpoint = selectedCredential?.isSystemFree
    ? selectedCredential.endpoints?.find((ep) => ep.modelId === footerModelId) ??
      selectedCredential.endpoints?.[0]
    : undefined;
  const credentialFooter = selectedCredential?.isSystemFree ? (
    <div className="space-y-2 border-t border-border/70 bg-surface2/40 p-2.5 text-[11px] leading-relaxed text-muted">
      <p>{t("freeModel.disclaimer")}</p>
      <p className="font-mono text-[10px] text-faint">
        {footerEndpoint?.modelId ? `${footerEndpoint.modelId} · ` : ""}
        {footerEndpoint?.dailyTokenLimit && footerEndpoint.dailyTokenLimit > 0
          ? t("freeModel.dailyQuota", {
              used: formatCompactTokens(footerEndpoint.dailyTokensUsed ?? 0),
              limit: formatCompactTokens(footerEndpoint.dailyTokenLimit),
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
            disabled={telemetry.isPending}
            onClick={() => telemetry.mutate()}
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
          aria-label={t("chat.modelPickerAddHint")}
          placeholder="model-id"
          className="h-8 min-w-0 flex-1 rounded-md border border-border bg-surface2 px-2 font-mono text-base text-text placeholder:text-faint focus:border-accent/60 focus:outline-none sm:h-7 sm:text-[11px]"
          onKeyDown={(event) => {
            if (isEnter(event)) {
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
              setCredentialId(undefined);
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
          onChange={(event) => {
            setQuery(event.target.value);
            if (mobileStep === "reasoning") setMobileStep("models");
          }}
          aria-label={t("chat.modelPickerSearch")}
          placeholder={t("chat.modelPickerSearch")}
          className="h-9 w-full rounded-lg border border-border bg-surface2 pr-2 pl-8 text-base text-text placeholder:text-faint focus:border-accent/60 focus:outline-none sm:h-8 sm:text-xs"
          autoFocus={!isMobile}
        />
      </div>
      <button
        type="button"
        aria-pressed={favOnly}
        onClick={() => {
          setFavOnly((prev) => !prev);
          if (mobileStep === "reasoning") setMobileStep("models");
        }}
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

  // A search hit opens the same reasoning step as a browsed model. Back restores the query.
  const step = mobileStep === "reasoning" && !showReasoningColumn ? "models" : mobileStep;
  const searching = isSearching && !(isMobile && step === "reasoning");
  const back = searching ? null : backSteps[step];
  const headings = {
    sources: t("chat.modelPickerSource"),
    providers: selectedSource?.name || t("settings.provider"),
    models: selectedCredential?.label || t("chat.modelPickerTitle"),
    reasoning: t("chat.reasoningLabel"),
  };
  const show = (panel: MobileStep) => !searching && (!isMobile || step === panel);
  const loading = !usingOverride && credentialsQuery.isLoading;
  const columnStyle = "min-h-0 flex-1 space-y-1 overflow-y-auto p-2 sm:space-y-0 sm:border-r sm:border-border/70 sm:p-1.5";
  const headingStyle = "hidden px-2 py-1 text-[10px] font-semibold tracking-wider text-faint uppercase sm:block";
  const rowStyle = "flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl px-3 py-2 text-left transition-colors sm:rounded-lg sm:px-2 sm:py-1.5";
  const desktopLayout = searching
    ? showReasoningColumn && "grid grid-cols-[1fr_156px]"
    : showReasoningColumn
      ? "grid grid-cols-[118px_144px_minmax(0,1fr)_156px]"
      : "grid grid-cols-[132px_164px_minmax(0,1fr)]";
  const content = loading || !sources.length ? (
    <div className="px-4 py-8 text-center text-xs text-muted">
      {t(loading ? "common.loading" : "chat.modelPickerEmpty")}
    </div>
  ) : (
    <div className={cn("min-h-0 flex-1 overflow-hidden", isMobile ? "flex flex-col" : desktopLayout)}>
      {show("sources") && (
        <div className={columnStyle}>
          <p className={headingStyle}>{headings.sources}</p>
          {sources.map((source) => (
            <button
              key={source.id}
              type="button"
              onClick={() => {
                setCredentialId(source.credentials[0]?.id);
                if (isMobile) setMobileStep("providers");
              }}
              className={cn(
                rowStyle, "min-h-11 text-sm sm:min-h-0 sm:text-xs",
                selectedSource?.id === source.id
                  ? "bg-accent/10 font-medium text-accent sm:font-normal"
                  : "text-text hover:bg-surface2",
              )}
            >
              <span className="truncate">{source.name}</span>
              <span className="flex shrink-0 items-center gap-1.5 text-xs text-faint sm:text-[10px]">
                {source.credentials.length}
                {isMobile && <ChevronRight className="h-4 w-4" />}
              </span>
            </button>
          ))}
        </div>
      )}
      {show("providers") && (
        <div className={columnStyle}>
          <p className={headingStyle}>{t("settings.provider")}</p>
          {selectedSource?.credentials.map((credential) => (
            <button
              key={credential.id}
              type="button"
              onClick={() => {
                setCredentialId(credential.id);
                if (isMobile) setMobileStep("models");
              }}
              className={cn(
                rowStyle, "min-h-12 sm:min-h-0",
                selectedCredential?.id === credential.id ? "bg-accent/10" : "hover:bg-surface2",
              )}
            >
              <span className="min-w-0 flex-1">
                <span className={cn(
                  "block truncate text-sm font-medium sm:text-xs",
                  selectedCredential?.id === credential.id ? "text-accent" : "text-text",
                )}>
                  {credential.label}
                </span>
                <span className="block truncate text-[11px] text-faint sm:text-[10px]">
                  {providerLabel(credential.provider, credential.baseUrl)}
                  {credential.isSystemFree ? ` · ${t("chat.modelPickerFreeTier")}` : ""}
                </span>
              </span>
              {isMobile && <ChevronRight className="h-4 w-4 shrink-0 text-faint" />}
            </button>
          ))}
        </div>
      )}
      {(searching || show("models")) && (
        <div className={cn(
          "flex min-h-0 min-w-0 flex-1 flex-col",
          searching && "sm:h-full sm:max-h-[340px]",
        )}>
          <div className={cn("min-h-0 flex-1 overflow-y-auto p-1.5", !searching && "sm:min-h-[180px]")}>
            {visibleOptions.length ? visibleOptions.map(modelRow) : (
              <p className="px-3 py-6 text-center text-xs text-muted">{t("chat.modelPickerEmpty")}</p>
            )}
          </div>
          {!searching && credentialFooter}
        </div>
      )}
      {reasoningColumn}
    </div>
  );

  const panel = (
    <>
      {isMobile && (
        <div className="fixed inset-0 z-[89] bg-black/50 backdrop-blur-[1px]" aria-hidden="true" />
      )}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal={isMobile}
        aria-label={t("chat.modelPickerTitle")}
        style={isMobile ? { right: "calc(var(--ovo-browser-width, 0px) + 0.5rem)" } : desktopStyle ?? { position: "fixed", visibility: "hidden" }}
        className={cn(
          "z-[90] flex flex-col overflow-hidden border border-border bg-surface shadow-2xl",
          isMobile
            ? "fixed inset-x-2 bottom-[max(0.5rem,env(safe-area-inset-bottom))] max-h-[75dvh] rounded-2xl shadow-black/45"
            : "rounded-xl shadow-black/40",
        )}
      >
        {isMobile && (
          <div className="flex shrink-0 items-center gap-2 border-b border-border px-2 py-2">
            {back && (
              <button
                type="button"
                onClick={() => setMobileStep(back)}
                aria-label={t("setup.back")}
                className="flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface2 hover:text-text"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
            )}
            <span className="min-w-0 flex-1 truncate px-1 text-sm font-semibold text-text">
              {searching ? t("chat.modelPickerTitle") : headings[step]}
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
        )}
        {searchBar}
        {capFilterBar}
        {content}
      </div>
    </>
  );
  return <>{trigger}{createPortal(panel, document.body)}</>;
}
