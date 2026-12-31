import { isEnter } from "../lib/keyboard";
import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ArrowLeft,
  ArrowRight,
  Building2,
  Check,
  Cpu,
  Search,
  Sparkles,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import { useAuth } from "../lib/auth";
import { getBrowserTimezone } from "../lib/format";
import { useI18n } from "../lib/i18n";
import { mergeCatalogModels } from "../lib/modelPicker";
import { useOpenRouterOAuthStatus } from "../lib/openRouterOAuth";
import type { ProviderCredential } from "../lib/types";
import { OvOLogo } from "../components/Logo";
import { ModelProviderPanel } from "../components/ModelProviderPanel";
import { Button, Card, Field, InlineAlert, Input, Spinner, cn } from "../components/ui";

export function SetupPage() {
  const { t } = useI18n();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { me, refetch, updateMe } = useAuth();

  const {
    status: oauthStatus,
    credentialId: oauthCredentialId,
    isConnected: oauthConnected,
    isError: oauthError,
  } = useOpenRouterOAuthStatus();

  const [step, setStep] = useState<1 | 2>(() => (oauthStatus ? 2 : 1));
  const [inviteCode, setInviteCode] = useState("");
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<string | null>(() =>
    oauthError ? t("settings.openrouterFailed") : null,
  );
  const [joinedName, setJoinedName] = useState<string | null>(null);
  const [selectedCredentialId, setSelectedCredentialId] = useState<string | null>(() =>
    oauthConnected && oauthCredentialId ? oauthCredentialId : null,
  );
  const [modelQuery, setModelQuery] = useState("");
  const [savingModel, setSavingModel] = useState<string | null>(null);
  const [telemetrySaving, setTelemetrySaving] = useState(false);

  const handleToggleTelemetry = async (next: boolean) => {
    setTelemetrySaving(true);
    try {
      const { telemetryOptIn } = await api.patchMe({ telemetryOptIn: next });
      updateMe((current) => ({ ...current, telemetryOptIn }));
    } catch {
      // Non-blocking during onboarding; user can toggle later in Settings.
    } finally {
      setTelemetrySaving(false);
    }
  };

  // Auto-sync the browser's IANA timezone once during onboarding (covers both
  // email signup and Google OAuth without adding a DB migration).
  useEffect(() => {
    const userId = me?.user?.id;
    if (!userId) return;
    if (me?.timezone && me.timezone !== "UTC") return;
    const detected = getBrowserTimezone();
    if (!detected || detected === "UTC") return;
    const key = `ovo:tz-autosynced:${userId}`;
    try {
      if (localStorage.getItem(key) === "1") return;
      localStorage.setItem(key, "1");
    } catch {
      // Ignore storage errors and still try once.
    }
    void api
      .patchMe({ timezone: detected })
      .then(({ timezone }) => updateMe((current) => ({ ...current, timezone })))
      .catch(() => {
        try {
          localStorage.removeItem(key);
        } catch {
          // ignore
        }
      });
  }, [me?.user?.id, me?.timezone, updateMe]);

  const credentialsQuery = useQuery({
    queryKey: ["credentials"],
    queryFn: api.getCredentials,
    enabled: step === 2,
    staleTime: 15_000,
    retry: false,
  });
  const catalogQuery = useQuery({
    queryKey: ["catalog", "chat"],
    queryFn: () => api.getCatalog("chat"),
    enabled: step === 2 && Boolean(selectedCredentialId),
    staleTime: 10 * 60_000,
    retry: false,
  });

  const chatCredentials = useMemo(
    () =>
      [
        ...(credentialsQuery.data?.personal ?? []),
        ...(credentialsQuery.data?.orgs ?? []).flatMap((org) => org.credentials),
      ].filter((cred) => cred.capability === "chat"),
    [credentialsQuery.data],
  );

  const freeCredential = useMemo(() => {
    const globalCreds = credentialsQuery.data?.global ?? [];
    return (
      globalCreds.find((cred) => cred.isSystemFree && Boolean(cred.modelIds?.[0])) ??
      globalCreds.find((cred) => Boolean(cred.modelIds?.[0])) ??
      null
    );
  }, [credentialsQuery.data]);

  const formatTokenLimit = (value: number) =>
    value >= 1_000_000
      ? `${(value / 1_000_000) % 1 === 0 ? (value / 1_000_000).toFixed(0) : (value / 1_000_000).toFixed(1)}M`
      : value.toLocaleString("en-US");

  const handleStartFreeModel = async () => {
    const modelId = freeCredential?.modelIds?.[0];
    if (!freeCredential || !modelId) return;
    setError(null);
    setSavingModel(freeCredential.id);
    try {
      await api.patchMe({
        lastUsedModel: {
          credentialId: freeCredential.id,
          modelId,
          reasoning: "provider-default",
        },
      });
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      navigate("/", { replace: true });
    } catch (err) {
      setError(errorText(err, t("common.error")));
      setSavingModel(null);
    }
  };

  const activeCredential = useMemo(
    () =>
      selectedCredentialId
        ? chatCredentials.find((cred) => cred.id === selectedCredentialId) ?? null
        : null,
    [chatCredentials, selectedCredentialId],
  );

  const scopedModels = useMemo(() => {
    if (!activeCredential) return [];
    return mergeCatalogModels(activeCredential, catalogQuery.data ?? []);
  }, [activeCredential, catalogQuery.data]);

  const filteredModels = useMemo(() => {
    const tokens = modelQuery.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return scopedModels;
    return scopedModels.filter((item) => {
      const hay = `${item.modelId} ${item.name}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }, [scopedModels, modelQuery]);

  const handleJoin = async () => {
    setError(null);
    if (!inviteCode.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setJoining(true);
    try {
      const org = await api.joinOrganization(inviteCode.trim());
      setJoinedName(org?.name || inviteCode.trim());
      void refetch();
      setStep(2);
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setJoining(false);
    }
  };

  const handleProviderSaved = (created?: ProviderCredential) => {
    setError(null);
    void refetch();
    if (created?.id) {
      setSelectedCredentialId(created.id);
      setModelQuery("");
    }
  };

  const handlePickModel = async (modelId: string) => {
    if (!activeCredential || !modelId.trim()) return;
    setError(null);
    setSavingModel(modelId);
    try {
      await api.patchMe({
        lastUsedModel: {
          credentialId: activeCredential.id,
          modelId: modelId.trim(),
          reasoning: "provider-default",
        },
      });
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      navigate("/", { replace: true });
    } catch (err) {
      setError(errorText(err, t("common.error")));
      setSavingModel(null);
    }
  };

  const handleSkipToChat = async () => {
    await queryClient.invalidateQueries({ queryKey: ["me"] });
    navigate("/", { replace: true });
  };

  const trimmedQuery = modelQuery.trim();
  const hasExactMatch = filteredModels.some(
    (item) => item.modelId.toLowerCase() === trimmedQuery.toLowerCase(),
  );

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-bg px-4 py-10 text-text">
      <div className="pointer-events-none absolute -top-40 left-1/2 h-[400px] w-[640px] -translate-x-1/2 rounded-full bg-accent/10 blur-[110px]" />
      <div className="relative w-full max-w-2xl">
        <div className="mb-6 flex flex-col items-center text-center">
          <OvOLogo size={48} />
          <h1 className="mt-3 font-serif text-2xl font-medium tracking-tight text-text">
            {t("setup.title")}
          </h1>
          <p className="mt-1.5 text-sm text-muted">{t("setup.subtitle")}</p>
        </div>

        <Card className="shadow-2xl shadow-black/30">
          <div className="flex items-center justify-between gap-4 border-b border-border px-5 py-4">
            <div className="flex items-center gap-3">
              {[1, 2].map((number, index) => (
                <div key={number} className="flex items-center gap-3">
                  <span
                    className={cn(
                      "flex h-7 w-7 items-center justify-center rounded-full border text-xs font-semibold transition-colors",
                      step > number
                        ? "border-accent/40 bg-accent/15 text-accent"
                        : step === number
                          ? "border-accent bg-accent text-bg"
                          : "border-border bg-surface2 text-faint",
                    )}
                  >
                    {step > number ? <Check className="h-3.5 w-3.5" /> : number}
                  </span>
                  {index === 0 ? (
                    <span
                      className={cn(
                        "h-px w-10 sm:w-16",
                        step > 1 ? "bg-accent/50" : "bg-border",
                      )}
                    />
                  ) : null}
                </div>
              ))}
            </div>
            <span className="text-xs text-muted">
              {t("setup.stepOf", { step, total: 2 })}
            </span>
          </div>

          <div className="p-5 sm:p-6">
            {step === 1 ? (
              <div className="space-y-5">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
                    <Building2 className="h-4 w-4" />
                  </span>
                  <div>
                    <h2 className="text-base font-semibold text-text">{t("setup.step1Title")}</h2>
                    <p className="mt-1 text-sm leading-relaxed text-muted">
                      {t("setup.step1Desc")}
                    </p>
                  </div>
                </div>

                {joinedName ? (
                  <InlineAlert tone="success">
                    {t("setup.joinedOrg", { name: joinedName })}
                  </InlineAlert>
                ) : null}
                {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

                <Field label={t("setup.inviteCode")}>
                  <Input
                    value={inviteCode}
                    onChange={(event) => setInviteCode(event.target.value)}
                    placeholder={t("setup.invitePlaceholder")}
                    onKeyDown={(event) => {
                      if (isEnter(event)) void handleJoin();
                    }}
                  />
                </Field>

                <div className="space-y-2.5 border-t border-border pt-4">
                  <div className="space-y-1">
                    <h3 className="text-sm font-semibold text-text">
                      {t("setup.telemetrySectionTitle")}
                    </h3>
                    <p className="text-xs leading-relaxed text-muted">
                      {t("settings.telemetryDesc")}
                    </p>
                  </div>
                  <div className="grid gap-2 sm:grid-cols-2">
                    <button
                      type="button"
                      disabled={telemetrySaving}
                      onClick={() => void handleToggleTelemetry(false)}
                      className={cn(
                        "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-60",
                        !me?.telemetryOptIn
                          ? "border-accent/50 bg-accent/10"
                          : "border-border bg-surface2/30 hover:bg-surface2/60",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                          !me?.telemetryOptIn
                            ? "border-accent bg-accent text-bg"
                            : "border-border-strong",
                        )}
                      >
                        {!me?.telemetryOptIn ? <Check className="h-2.5 w-2.5" /> : null}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-text">
                          {t("setup.telemetryKeepOff")}
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-muted">
                          {t("setup.telemetryKeepOffDesc")}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={telemetrySaving}
                      onClick={() => void handleToggleTelemetry(true)}
                      className={cn(
                        "flex cursor-pointer items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors disabled:opacity-60",
                        me?.telemetryOptIn
                          ? "border-accent/50 bg-accent/10"
                          : "border-border bg-surface2/30 hover:bg-surface2/60",
                      )}
                    >
                      <span
                        className={cn(
                          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border",
                          me?.telemetryOptIn
                            ? "border-accent bg-accent text-bg"
                            : "border-border-strong",
                        )}
                      >
                        {me?.telemetryOptIn ? <Check className="h-2.5 w-2.5" /> : null}
                      </span>
                      <span className="min-w-0">
                        <span className="block text-xs font-medium text-text">
                          {t("setup.telemetryOptIn")}
                        </span>
                        <span className="mt-0.5 block text-[11px] leading-snug text-muted">
                          {t("setup.telemetryOptInDesc")}
                        </span>
                      </span>
                    </button>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 pt-1">
                  <Button
                    variant="primary"
                    onClick={() => void handleJoin()}
                    disabled={joining || !inviteCode.trim()}
                  >
                    {joining ? <Spinner className="h-3.5 w-3.5" /> : null}
                    {joining ? t("setup.joining") : t("setup.joinBtn")}
                  </Button>
                  <Button variant="ghost" onClick={() => setStep(2)} disabled={joining}>
                    {t("setup.skipStep")}
                    <ArrowRight className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
            ) : selectedCredentialId && activeCredential ? (
              <div className="space-y-4">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
                    <Cpu className="h-4 w-4" />
                  </span>
                  <div>
                    <h2 className="text-base font-semibold text-text">
                      {t("setup.pickModelTitle")}
                    </h2>
                    <p className="mt-1 text-sm leading-relaxed text-muted">
                      {t("setup.pickModelHint")} ({activeCredential.label})
                    </p>
                  </div>
                </div>

                {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

                <div className="relative">
                  <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-faint" />
                  <Input
                    autoFocus
                    value={modelQuery}
                    onChange={(event) => setModelQuery(event.target.value)}
                    placeholder={t("setup.searchModelsPlaceholder")}
                    className="pl-9"
                    onKeyDown={(event) => {
                      if (isEnter(event)) {
                        const target = filteredModels[0]?.modelId ?? trimmedQuery;
                        if (target) void handlePickModel(target);
                      }
                    }}
                  />
                </div>

                <div className="max-h-72 overflow-y-auto rounded-xl border border-border bg-surface2/30 p-1.5">
                  {catalogQuery.isLoading && scopedModels.length === 0 ? (
                    <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted">
                      <Spinner className="h-3.5 w-3.5" />
                      {t("common.loading")}
                    </div>
                  ) : filteredModels.length === 0 && !trimmedQuery ? (
                    <p className="px-3 py-6 text-center text-xs text-muted">
                      {t("setup.noMatchingModels")}
                    </p>
                  ) : (
                    <div className="space-y-0.5">
                      {filteredModels.map((item) => {
                        const busy = savingModel === item.modelId;
                        return (
                          <button
                            key={item.modelId}
                            type="button"
                            disabled={Boolean(savingModel)}
                            onClick={() => void handlePickModel(item.modelId)}
                            className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg px-3 py-2 text-left transition-colors hover:bg-accent/10 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <div className="min-w-0">
                              <p className="truncate font-mono text-xs font-medium text-text">
                                {item.modelId}
                              </p>
                              {item.name && item.name !== item.modelId ? (
                                <p className="truncate text-[11px] text-faint">{item.name}</p>
                              ) : null}
                            </div>
                            {busy ? (
                              <Spinner className="h-3.5 w-3.5 shrink-0 text-accent" />
                            ) : (
                              <ArrowRight className="h-3.5 w-3.5 shrink-0 text-faint" />
                            )}
                          </button>
                        );
                      })}
                      {trimmedQuery && !hasExactMatch ? (
                        <button
                          type="button"
                          disabled={Boolean(savingModel)}
                          onClick={() => void handlePickModel(trimmedQuery)}
                          className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border border-dashed border-accent/30 px-3 py-2 text-left text-xs text-accent transition-colors hover:bg-accent/10 disabled:opacity-50"
                        >
                          <span className="truncate">
                            {t("setup.customModelPrompt")}:{" "}
                            <span className="font-mono font-medium">{trimmedQuery}</span>
                          </span>
                          <ArrowRight className="h-3.5 w-3.5 shrink-0" />
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => setSelectedCredentialId(null)}
                    disabled={Boolean(savingModel)}
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    {t("setup.back")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleSkipToChat()}
                    disabled={Boolean(savingModel)}
                  >
                    {t("setup.skipToChat")}
                  </Button>
                </div>
              </div>
            ) : (
              <div className="space-y-5">
                <div className="flex items-start gap-3">
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
                    <Cpu className="h-4 w-4" />
                  </span>
                  <div>
                    <h2 className="text-base font-semibold text-text">{t("setup.step2Title")}</h2>
                    <p className="mt-1 text-sm leading-relaxed text-muted">
                      {t("setup.step2Desc")}
                    </p>
                  </div>
                </div>

                {joinedName ? (
                  <InlineAlert tone="success">
                    {t("setup.joinedOrg", { name: joinedName })}
                  </InlineAlert>
                ) : null}
                {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

                {freeCredential ? (
                  <div className="space-y-3 rounded-xl border border-accent/30 bg-accent/5 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Sparkles className="h-4 w-4 shrink-0 text-accent" />
                          <h3 className="text-sm font-semibold text-text">
                            {t("setup.freeTrialTitle")}
                          </h3>
                        </div>
                        <p className="font-mono text-xs text-muted">
                          {freeCredential.label} · {freeCredential.modelIds?.[0]}
                          {(() => {
                            const firstEp = freeCredential.endpoints?.find(
                              (ep) => ep.modelId === freeCredential.modelIds?.[0],
                            ) ?? freeCredential.endpoints?.[0];
                            return firstEp?.dailyTokenLimit && firstEp.dailyTokenLimit > 0
                              ? ` · ${t("freeModel.dailyQuotaShort", {
                                  limit: formatTokenLimit(firstEp.dailyTokenLimit),
                                })}`
                              : ` · ${t("freeModel.unlimitedQuota")}`;
                          })()}
                        </p>
                      </div>
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={Boolean(savingModel)}
                        onClick={() => void handleStartFreeModel()}
                      >
                        {savingModel === freeCredential.id ? (
                          <Spinner className="h-3.5 w-3.5" />
                        ) : null}
                        {t("setup.freeTrialStartBtn")}
                      </Button>
                    </div>
                    <p className="text-xs leading-relaxed text-muted">
                      {t("freeModel.disclaimer")}
                    </p>
                    {!me?.telemetryOptIn ? (
                      <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border/70 bg-surface/60 px-3 py-2 text-[11px] text-muted">
                        <span>{t("freeModel.telemetryNudge")}</span>
                        <button
                          type="button"
                          disabled={telemetrySaving}
                          onClick={() => void handleToggleTelemetry(true)}
                          className="cursor-pointer font-medium text-accent hover:underline disabled:opacity-50"
                        >
                          {t("freeModel.telemetryTurnOn")}
                        </button>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {freeCredential ? (
                  <div className="flex items-center gap-3 text-[11px] font-medium text-faint">
                    <span className="h-px flex-1 bg-border" />
                    <span>{t("setup.orByok")}</span>
                    <span className="h-px flex-1 bg-border" />
                  </div>
                ) : null}

                <ModelProviderPanel
                  capability="chat"
                  orgId={null}
                  credentials={chatCredentials}
                  defaultOpen
                  startWithFormOpen={chatCredentials.length === 0 && !freeCredential}
                  oauthReturnTo="/setup"
                  onSaved={handleProviderSaved}
                />

                <p className="flex items-start gap-2 rounded-lg border border-border bg-surface2/40 px-3 py-2 text-xs leading-relaxed text-muted">
                  <Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                  {t("setup.addModelDesc")}
                </p>

                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-4">
                  <Button variant="ghost" size="sm" onClick={() => setStep(1)}>
                    <ArrowLeft className="h-3.5 w-3.5" />
                    {t("setup.back")}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleSkipToChat()}
                  >
                    {t("setup.skipToChat")}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </Card>

        {me?.user?.email ? (
          <p className="mt-4 text-center text-xs text-faint">{me.user.email}</p>
        ) : null}
      </div>
    </div>
  );
}
