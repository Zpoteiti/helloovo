import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { QrCode, Smartphone, Unlink } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { ChannelIdentityInfo } from "../../lib/types";
import {
  Badge,
  Button,
  Card,
  InlineAlert,
  Spinner,
} from "../ui";

function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError || error instanceof Error) {
    return error.message || fallback;
  }
  return fallback;
}

export function SettingsChannels() {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [qrDataUri, setQrDataUri] = useState<string | null>(null);
  const [qrStatus, setQrStatus] = useState<string>("wait");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const query = useQuery({
    queryKey: ["personalChannels"],
    queryFn: api.getPersonalChannels,
    retry: false,
  });
  const connections = query.data?.connections ?? [];
  const identities: ChannelIdentityInfo[] = query.data?.identities ?? [];
  const wechatConnection =
    connections.find((connection) => connection.channelType === "wechat_ilink") ??
    null;

  useEffect(() => {
    if (!sessionId) return;
    let cancelled = false;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const result = await api.pollWechatQr(sessionId);
        if (cancelled) return;
        setQrStatus(result.status);
        if (result.status === "confirmed") {
          setSessionId(null);
          setQrDataUri(null);
          setNotice(t("settings.wechatConnected"));
          void queryClient.invalidateQueries({ queryKey: ["personalChannels"] });
          return;
        }
        if (result.status === "expired") {
          setSessionId(null);
          setQrDataUri(null);
          setNotice(t("settings.wechatStatusExpired"));
          return;
        }
        timer = window.setTimeout(poll, 2000);
      } catch (err) {
        if (cancelled) return;
        setError(errorText(err, t("common.error")));
        setSessionId(null);
        setQrDataUri(null);
      }
    };
    timer = window.setTimeout(poll, 1500);
    return () => {
      cancelled = true;
      if (timer != null) window.clearTimeout(timer);
    };
  }, [sessionId, queryClient, t]);

  const startQr = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.startWechatQr();
      setSessionId(result.sessionId);
      setQrDataUri(result.qrcodeDataUri);
      setQrStatus("wait");
    } catch (err) {
      setError(errorText(err, t("settings.wechatStartFailed")));
    } finally {
      setBusy(false);
    }
  };

  const disconnect = async () => {
    if (!wechatConnection) return;
    if (!window.confirm(t("settings.wechatDisconnectConfirm"))) return;
    setBusy(true);
    setError(null);
    try {
      await api.deletePersonalChannel(wechatConnection.id);
      setSessionId(null);
      setQrDataUri(null);
      await queryClient.invalidateQueries({ queryKey: ["personalChannels"] });
      setNotice(t("settings.wechatDisconnected"));
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  };

  const statusLabel = (status: string): string => {
    if (status === "scaned") return t("settings.wechatStatusScaned");
    if (status === "confirmed") return t("settings.wechatStatusConfirmed");
    if (status === "expired") return t("settings.wechatStatusExpired");
    return t("settings.wechatStatusWait");
  };

  return (
    <div className="space-y-4">
      <Card className="p-5">
        <div className="flex items-center gap-2">
          <Smartphone className="h-4 w-4 text-accent" />
          <h3 className="text-sm font-semibold text-text">
            {t("settings.channelsTitle")}
          </h3>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {t("settings.channelsDesc")}
        </p>

        <div className="mt-4 rounded-xl border border-border bg-surface2/40 p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium text-text">
                  {t("settings.wechatTitle")}
                </span>
                <Badge
                  tone={wechatConnection?.status === "connected" ? "success" : "default"}
                >
                  {wechatConnection?.status === "connected"
                    ? t("settings.wechatConnectedShort")
                    : t("settings.wechatNotConnected")}
                </Badge>
              </div>
              <p className="mt-1 max-w-xl text-xs leading-relaxed text-muted">
                {t("settings.wechatDesc")}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {wechatConnection ? (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => void disconnect()}
                  disabled={busy}
                >
                  <Unlink className="h-3.5 w-3.5" />
                  {t("settings.wechatDisconnect")}
                </Button>
              ) : null}
              <Button
                variant="primary"
                size="sm"
                onClick={() => void startQr()}
                disabled={busy || Boolean(sessionId)}
              >
                {busy ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <QrCode className="h-3.5 w-3.5" />
                )}
                {t("settings.wechatConnect")}
              </Button>
            </div>
          </div>

          {qrDataUri && sessionId ? (
            <div className="mt-4 flex flex-col items-center gap-3 rounded-xl border border-border bg-surface p-4 sm:flex-row sm:items-start">
              <img
                src={qrDataUri}
                alt="WeChat QR code"
                className="h-56 w-56 shrink-0 rounded-xl border border-border bg-white p-2"
              />
              <div className="space-y-2 text-center sm:text-left">
                <p className="text-sm font-medium text-text">
                  {t("settings.wechatScanHint")}
                </p>
                <p className="text-xs text-muted">
                  {t("common.status")}: {statusLabel(qrStatus)}
                </p>
                <p className="text-xs text-faint">
                  {t("settings.wechatScanSteps")}
                </p>
              </div>
            </div>
          ) : null}

          {error ? (
            <div className="mt-3">
              <InlineAlert tone="error">{error}</InlineAlert>
            </div>
          ) : null}
          {notice ? (
            <div className="mt-3">
              <InlineAlert tone="info">{notice}</InlineAlert>
            </div>
          ) : null}
        </div>
      </Card>

      <Card className="p-5">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-semibold text-text">
            {t("settings.identitiesTitle")}
          </h3>
          <Badge tone="default">{identities.length}</Badge>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {t("settings.identitiesDesc")}
        </p>
        <div className="mt-3 space-y-2">
          {query.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted">
              <Spinner className="h-3.5 w-3.5" />
              {t("common.loading")}
            </div>
          ) : identities.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted">
              {t("settings.noIdentities")}
            </p>
          ) : (
            identities.map((identity) => (
              <div
                key={identity.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface2/40 px-3.5 py-3"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-sm font-medium text-text">
                      {identity.displayName || identity.platformUserId}
                    </span>
                    {identity.channelType ? (
                      <Badge tone="accent">{identity.channelType}</Badge>
                    ) : null}
                    <Badge tone={identity.linked ? "success" : "warning"}>
                      {identity.linked
                        ? t("settings.identityLinked")
                        : t("settings.identityUnlinked")}
                    </Badge>
                  </div>
                  <p className="mt-0.5 text-[11px] text-faint">
                    {identity.connectionName ? `${identity.connectionName} · ` : ""}
                    {identity.platformUserId}
                  </p>
                </div>
              </div>
            ))
          )}
        </div>
      </Card>
    </div>
  );
}
