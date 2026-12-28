import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ShieldCheck, Trash2 } from "lucide-react";
import { api } from "../../lib/api";
import { formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import { Button, Card, InlineAlert, Spinner } from "../ui";

export function SavedApprovalsCard() {
  const { t, lang } = useI18n();
  const queryClient = useQueryClient();
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const savedQuery = useQuery({
    queryKey: ["saved-approvals"],
    queryFn: api.getSavedApprovals,
    retry: false,
  });
  const rules = savedQuery.data ?? [];

  const handleRevoke = async (id: string) => {
    setRevokingId(id);
    setError(null);
    try {
      await api.deleteSavedApproval(id);
      await queryClient.invalidateQueries({ queryKey: ["saved-approvals"] });
    } catch (err) {
      setError(err instanceof Error ? err.message : t("common.error"));
    } finally {
      setRevokingId(null);
    }
  };

  return (
    <Card className="overflow-hidden">
      <div className="flex items-start gap-3 border-b border-border px-5 py-4">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
          <ShieldCheck className="h-4 w-4" />
        </span>
        <div>
          <h3 className="text-sm font-semibold text-text">
            {t("settings.savedApprovalsTitle")}
          </h3>
          <p className="mt-0.5 text-xs text-muted">
            {t("settings.savedApprovalsDesc")}
          </p>
        </div>
      </div>
      <div className="p-5">
        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        {savedQuery.isLoading ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted">
            <Spinner className="h-3.5 w-3.5" />
            {t("common.loading")}
          </div>
        ) : savedQuery.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : rules.length === 0 ? (
          <p className="py-3 text-xs text-muted">
            {t("settings.savedApprovalsEmpty")}
          </p>
        ) : (
          <div className="divide-y divide-border/60 rounded-lg border border-border">
            {rules.map((rule) => (
              <div
                key={rule.id}
                className="flex flex-wrap items-center justify-between gap-3 px-3 py-2.5"
              >
                <div className="min-w-0 flex-1 space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <span className="font-mono font-medium text-text">
                      {rule.toolPattern}
                    </span>
                    {rule.commandPattern ? (
                      <span className="truncate rounded bg-surface2 px-1.5 py-0.5 font-mono text-[10px] text-muted">
                        {rule.commandPattern}
                      </span>
                    ) : null}
                    {rule.targetDevice ? (
                      <span className="rounded border border-border px-1.5 py-0.5 text-[10px] text-muted">
                        {rule.targetDevice}
                      </span>
                    ) : null}
                  </div>
                  <div className="text-[10px] text-faint">
                    {rule.createdAt
                      ? formatDateTime(rule.createdAt, null, lang)
                      : ""}
                  </div>
                </div>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void handleRevoke(rule.id)}
                  disabled={revokingId === rule.id}
                >
                  {revokingId === rule.id ? (
                    <Spinner className="h-3 w-3" />
                  ) : (
                    <Trash2 className="h-3 w-3" />
                  )}
                  {t("settings.savedApprovalsRevoke")}
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Card>
  );
}
