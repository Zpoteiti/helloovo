import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, Globe, Sparkles } from "lucide-react";
import { api } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useI18n } from "../../lib/i18n";
import { CAPABILITIES, providerLabel } from "../../lib/models";
import type { ModelRef } from "../../lib/types";
import { ModelPicker } from "../ModelPicker";
import { ModelProviderPanel } from "../ModelProviderPanel";
import { InlineAlert, Spinner } from "../ui";

export function SettingsModels() {
  const { t } = useI18n();
  const { me, setMe } = useAuth();
  const [searchParams] = useSearchParams();
  const openrouterStatus = searchParams.get("openrouter");
  const queryClient = useQueryClient();
  const credentialsQuery = useQuery({
    queryKey: ["credentials"],
    queryFn: api.getCredentials,
    retry: false,
  });
  useEffect(() => {
    if (openrouterStatus === "connected") {
      void queryClient.invalidateQueries({ queryKey: ["credentials"] });
      void queryClient.invalidateQueries({ queryKey: ["catalog", "chat"] });
    }
  }, [openrouterStatus, queryClient]);
  const personal = credentialsQuery.data?.personal ?? [];
  const globalCreds = credentialsQuery.data?.global ?? [];

  const handleDefaultModel = (next: ModelRef | null) => {
    if (me) setMe({ ...me, lastUsedModel: next });
    void api
      .patchMe({ lastUsedModel: next })
      .then(() => queryClient.invalidateQueries({ queryKey: ["me"] }))
      .catch(() => undefined);
  };

  const handleSubagentModel = (next: ModelRef | null) => {
    if (me) setMe({ ...me, subagentModel: next });
    void api
      .patchMe({ subagentModel: next })
      .then(() => queryClient.invalidateQueries({ queryKey: ["me"] }))
      .catch(() => undefined);
  };

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-muted">{t("settings.modelsDesc")}</p>

      {openrouterStatus === "connected" ? (
        <InlineAlert tone="success">{t("settings.openrouterConnected")}</InlineAlert>
      ) : openrouterStatus === "error" ? (
        <InlineAlert tone="error">{t("settings.openrouterFailed")}</InlineAlert>
      ) : null}

      {credentialsQuery.isError ? (
        <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
      ) : null}

      {credentialsQuery.isLoading ? (
        <div className="flex items-center gap-2 py-8 text-sm text-muted">
          <Spinner className="h-4 w-4" />
          {t("common.loading")}
        </div>
      ) : (
        <div className="space-y-3">
          {CAPABILITIES.map((capability) => (
            <ModelProviderPanel
              key={capability}
              capability={capability}
              orgId={null}
              credentials={personal.filter(
                (cred) => (cred.capability ?? "chat") === capability,
              )}
              defaultOpen={false}
              oauthReturnTo={capability === "chat" ? "/settings?tab=models" : undefined}
              topContent={
                capability === "chat" ? (
                  <div className="space-y-2.5">
                    <div className="rounded-xl border border-border bg-surface2/40 p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
                            <Cpu className="h-3.5 w-3.5" />
                          </span>
                          <div>
                            <p className="text-xs font-semibold text-text">
                              {t("settings.defaultChatModel")}
                            </p>
                            <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
                              {t("settings.defaultChatModelDesc")}
                            </p>
                          </div>
                        </div>
                        <ModelPicker
                          capability="chat"
                          value={me?.lastUsedModel ?? null}
                          onChange={handleDefaultModel}
                          placement="bottom"
                          align="right"
                          showCapabilityFilter={false}
                        />
                      </div>
                    </div>

                    <div className="rounded-xl border border-border bg-surface2/40 p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-3">
                        <div className="flex min-w-0 items-start gap-2.5">
                          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
                            <Cpu className="h-3.5 w-3.5" />
                          </span>
                          <div>
                            <p className="text-xs font-semibold text-text">
                              {t("settings.defaultSubagentModel")}
                            </p>
                            <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
                              {t("settings.defaultSubagentModelDesc")}
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-2">
                          <ModelPicker
                            capability="chat"
                            value={me?.subagentModel ?? null}
                            onChange={handleSubagentModel}
                            allowClear
                            placement="bottom"
                            align="right"
                            showCapabilityFilter={false}
                          />
                          {me?.subagentModel ? (
                            <button
                              type="button"
                              onClick={() => handleSubagentModel(null)}
                              className="cursor-pointer rounded-md border border-border px-2 py-1 text-[11px] text-muted transition-colors hover:border-border-strong hover:text-text"
                            >
                              {t("settings.inheritMainModel")}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    </div>
                  </div>
                ) : undefined
              }
            />
          ))}

          {globalCreds.length > 0 ? (
            <div className="space-y-2.5 rounded-xl border border-border bg-surface p-4">
              <div className="flex items-center gap-2">
                <Globe className="h-4 w-4 shrink-0 text-accent" />
                <h3 className="text-xs font-semibold text-text">
                  {t("chat.modelPickerGlobal")}
                </h3>
                <span className="rounded-full border border-border bg-surface2 px-2 py-0.5 text-[10px] font-medium text-muted">
                  {t("chat.readOnlyBadge")}
                </span>
              </div>
              <div className="space-y-2">
                {globalCreds.map((cred) => (
                  <div
                    key={cred.id}
                    className="space-y-1.5 rounded-lg border border-border bg-surface2/40 p-3"
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      {cred.isSystemFree ? (
                        <Sparkles className="h-3.5 w-3.5 shrink-0 text-accent" />
                      ) : (
                        <Globe className="h-3.5 w-3.5 shrink-0 text-accent" />
                      )}
                      <span className="text-xs font-semibold text-text">{cred.label}</span>
                      <span className="text-[11px] text-faint">
                        {providerLabel(cred.provider, cred.baseUrl)}
                      </span>
                      {cred.isSystemFree ? (
                        <span className="rounded-full border border-accent/30 bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
                          {t("chat.modelPickerFreeTier")}
                        </span>
                      ) : null}
                    </div>
                    {cred.modelIds && cred.modelIds.length > 0 ? (
                      <p className="font-mono text-[11px] text-muted">
                        {cred.modelIds.join(", ")}
                      </p>
                    ) : null}
                    {cred.isSystemFree ? (
                      <>
                        <p className="text-[11px] leading-relaxed text-muted">
                          {t("freeModel.disclaimer")}
                        </p>
                        <p className="font-mono text-[10px] text-faint">
                          {cred.dailyTokenLimit && cred.dailyTokenLimit > 0
                            ? t("freeModel.dailyQuota", {
                                used: (cred.dailyTokensUsed ?? 0).toLocaleString("en-US"),
                                limit: cred.dailyTokenLimit.toLocaleString("en-US"),
                              })
                            : t("freeModel.unlimitedQuota")}
                        </p>
                      </>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
