import { useQuery } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import { api } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { Button, InlineAlert, PageHeader, Spinner } from "../components/ui";
import { HeartbeatCard } from "../components/automations/HeartbeatCard";
import { DreamCard } from "../components/automations/DreamCard";
import { CronsCard, WebhooksCard } from "../components/automations/CronsWebhooks";
import { RunsList } from "../components/automations/RunsList";

export function AutomationsPage() {
  const { t } = useI18n();
  const query = useQuery({
    queryKey: ["automations"],
    queryFn: api.getAutomations,
    retry: false,
  });
  const data = query.data;

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-4 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-5 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <PageHeader
          title={t("automations.title")}
          subtitle={t("automations.subtitle")}
          actions={
            <Button
              variant="secondary"
              size="sm"
              onClick={() => void query.refetch()}
              disabled={query.isFetching}
            >
              {query.isFetching ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              {t("common.refresh")}
            </Button>
          }
        />

        {query.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : query.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : (
          <>
            <HeartbeatCard config={data?.heartbeat} />
            <CronsCard crons={data?.crons ?? []} />
            <div className="grid gap-4 lg:grid-cols-2">
              <DreamCard config={data?.dream} />
              <WebhooksCard webhooks={data?.webhooks ?? []} />
            </div>
            <RunsList runs={data?.runs ?? []} />
          </>
        )}
      </div>
    </div>
  );
}
