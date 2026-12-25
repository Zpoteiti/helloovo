import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useSearchParams } from "react-router";
import { CheckCircle2, Link2, ShieldCheck } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useI18n } from "../lib/i18n";
import {
  Badge,
  Button,
  Card,
  InlineAlert,
  PageHeader,
  Spinner,
} from "../components/ui";

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) {
    return error.message || fallback;
  }
  return fallback;
}

export function BindChannelPage() {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const token = searchParams.get("token") ?? "";
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const infoQuery = useQuery({
    queryKey: ["channelBindInfo", token],
    queryFn: () => api.getBindInfo(token),
    enabled: Boolean(token) && !done,
    retry: false,
  });

  const confirm = async () => {
    if (!token) return;
    setBusy(true);
    setError(null);
    try {
      await api.confirmBind(token);
      setDone(true);
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  };

  const info = infoQuery.data;

  return (
    <div className="mx-auto w-full max-w-lg space-y-4 px-4 py-8 sm:px-6">
      <PageHeader title={t("bind.title")} subtitle={t("bind.desc")} />
      <Card className="p-5">
        {!token ? (
          <InlineAlert tone="error">{t("bind.missingToken")}</InlineAlert>
        ) : done ? (
          <div className="space-y-3 text-center">
            <CheckCircle2 className="mx-auto h-9 w-9 text-success" />
            <p className="text-sm font-semibold text-text">{t("bind.success")}</p>
            <p className="text-xs leading-relaxed text-muted">
              {t("bind.successDesc")}
            </p>
            <div className="flex items-center justify-center gap-2">
              <Link to="/settings?tab=channels">
                <Button variant="primary" size="sm">
                  {t("bind.openSettings")}
                </Button>
              </Link>
              <Link to="/">
                <Button variant="ghost" size="sm">
                  {t("legal.backHome")}
                </Button>
              </Link>
            </div>
          </div>
        ) : infoQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-8 text-xs text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : infoQuery.isError ? (
          <InlineAlert tone="error">
            {errorText(infoQuery.error, t("bind.invalid"))}
          </InlineAlert>
        ) : info ? (
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <Link2 className="h-4 w-4 text-accent" />
              <span className="text-sm font-semibold text-text">
                {t("bind.connection")}
              </span>
              <Badge tone="accent">{info.channelType}</Badge>
            </div>
            <dl className="space-y-2 rounded-xl border border-border bg-surface2/40 p-3 text-xs">
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted">{t("bind.connection")}</dt>
                <dd className="font-medium text-text">{info.connectionName}</dd>
              </div>
              {info.orgName ? (
                <div className="flex items-center justify-between gap-3">
                  <dt className="text-muted">{t("bind.org")}</dt>
                  <dd className="font-medium text-text">{info.orgName}</dd>
                </div>
              ) : null}
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted">{t("bind.platformUser")}</dt>
                <dd className="font-medium text-text">
                  {info.displayName || info.platformUserId}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-3">
                <dt className="text-muted">{t("bind.expires")}</dt>
                <dd className="font-medium text-text">
                  {new Date(info.expiresAt).toLocaleString()}
                </dd>
              </div>
            </dl>
            <p className="flex items-start gap-2 text-xs leading-relaxed text-muted">
              <ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
              {t("bind.confirmHint")}
            </p>
            {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
            <div className="flex items-center justify-end gap-2">
              <Link to="/">
                <Button variant="ghost" size="sm">
                  {t("common.cancel")}
                </Button>
              </Link>
              <Button
                variant="primary"
                size="sm"
                onClick={() => void confirm()}
                disabled={busy}
              >
                {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
                {busy ? t("bind.confirming") : t("bind.confirm")}
              </Button>
            </div>
          </div>
        ) : null}
      </Card>
    </div>
  );
}
