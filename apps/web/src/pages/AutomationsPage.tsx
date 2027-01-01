import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router";
import { History, SlidersHorizontal, RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { Button, InlineAlert, PageHeader, Spinner, Tabs } from "../components/ui";
import { HeartbeatCard } from "../components/automations/HeartbeatCard";
import { CronsCard, WebhooksCard } from "../components/automations/CronsWebhooks";
import { RunsList } from "../components/automations/RunsList";

export function AutomationsPage() {
  const { t } = useI18n();
  const [params, setParams] = useSearchParams();
  const history = params.get("tab") === "history";
  const query = useQuery({
    queryKey: ["automations"],
    queryFn: api.getAutomations,
    refetchInterval: q => history && q.state.data?.runs?.some(run => ["queued", "running", "waiting_approval"].includes(run.status)) ? 5_000 : false,
    retry: false,
  });
  const data = query.data;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-4 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-5 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <PageHeader
          className="relative pr-12 [&>div:last-child]:absolute [&>div:last-child]:top-0 [&>div:last-child]:right-0 sm:pr-28"
          title={t("automations.title")}
          subtitle={t("automations.subtitle")}
          actions={
            <Button
              variant="secondary"
              aria-label={t("common.refresh")} title={t("common.refresh")}
              size="sm"
              onClick={() => void query.refetch()}
              disabled={query.isFetching}
            >
              {query.isFetching ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              <span className="hidden sm:inline">{t("common.refresh")}</span>
            </Button>
          }
        />

        <Tabs value={history ? "history" : "manage"} onChange={tab => {
          const next = new URLSearchParams(params);
          if (tab === "history") next.set("tab", tab);
          else next.delete("tab");
          setParams(next, { replace: true });
          if (tab === "history") void query.refetch();
        }} items={[
          { id: "manage", label: t("automations.manage"), icon: <SlidersHorizontal className="size-4" /> },
          { id: "history", label: t("automations.recentRuns"), icon: <History className="size-4" /> },
        ]} />
        {query.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : query.isError && !data ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : (
          <>
            {query.isError && <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>}
            <div hidden={history} className="space-y-4 sm:space-y-5">
              <HeartbeatCard config={data?.heartbeat} />
              <CronsCard crons={data?.crons ?? []} />
              <WebhooksCard webhooks={data?.webhooks ?? []} />
            </div>
            {history && <RunsList runs={data?.runs ?? []} />}
          </>
        )}
      </div>
    </div>
  );
}
