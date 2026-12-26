import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Plug, Plus, Share2, Trash2, X } from "lucide-react";
import { api, errorText } from "../lib/api";
import { useI18n } from "../lib/i18n";
import type { McpServer } from "../lib/types";
import { ResourceShareDialog } from "./ResourceShareDialog";
import {
  Badge,
  Button,
  Field,
  InlineAlert,
  Input,
  Select,
  Spinner,
} from "./ui";

export function McpServerSection({
  scope,
  orgId,
}: {
  scope: string;
  orgId?: string | null;
}) {
  const { t, lang } = useI18n();
  const zh = lang === "zh";
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [transport, setTransport] = useState<"http" | "sse">("http");
  const [authType, setAuthType] = useState<"none" | "bearer" | "oauth">("none");
  const [secret, setSecret] = useState("");
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [saving, setSaving] = useState(false);
  const [connectingId, setConnectingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [shareServer, setShareServer] = useState<McpServer | null>(null);

  const serversQuery = useQuery({
    queryKey: ["mcp", scope],
    queryFn: () => api.getMcpServers(scope),
    retry: false,
  });
  const servers = serversQuery.data ?? [];

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["mcp", scope] });
  };

  const handleAdd = async () => {
    setError(null);
    setNotice(null);
    if (!name.trim() || !url.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setSaving(true);
    try {
      await api.createMcpServer({
        name: name.trim(),
        url: url.trim(),
        transport,
        authType,
        secret: authType === "bearer" && secret.trim() ? secret.trim() : undefined,
        clientId: authType === "oauth" && clientId.trim() ? clientId.trim() : undefined,
        clientSecret: authType === "oauth" && clientSecret.trim() ? clientSecret.trim() : undefined,
        orgId: orgId ?? undefined,
      });
      setName("");
      setUrl("");
      setSecret("");
      setClientId("");
      setClientSecret("");
      setTransport("http");
      setAuthType("none");
      setNotice(t("mcp.serverAdded"));
      refresh();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setSaving(false);
    }
  };

  const handleConnectOAuth = async (server: McpServer) => {
    setConnectingId(server.id);
    setError(null);
    try {
      const { authorizeUrl } = await api.startMcpOAuth(server.id);
      const parsed = new URL(authorizeUrl);
      if (parsed.protocol !== "https:") {
        throw new Error(zh ? "拒绝跳转到非 HTTPS 授权地址" : "Refused non-HTTPS authorization URL");
      }
      window.location.assign(parsed.toString());
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setConnectingId(null);
    }
  };

  const handleDelete = async (id: string) => {
    setBusyId(id);
    setError(null);
    try {
      await api.deleteMcpServer(id);
      setConfirmId(null);
      setNotice(t("mcp.serverDeleted"));
      refresh();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="space-y-4">
      {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

      <div className="rounded-xl border border-border bg-surface2/40 p-3.5">
        <div className="mb-3 flex items-center gap-2">
          <Plus className="h-4 w-4 text-accent" />
          <h3 className="text-xs font-semibold tracking-wide text-text">{t("mcp.addServer")}</h3>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={t("mcp.serverName")}>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t("mcp.serverNamePlaceholder")}
            />
          </Field>
          <Field label={t("mcp.serverUrl")}>
            <Input
              value={url}
              onChange={(event) => setUrl(event.target.value)}
              placeholder={t("mcp.serverUrlPlaceholder")}
              className="font-mono text-xs"
            />
          </Field>
          <Field label={t("mcp.transport")}>
            <Select
              value={transport}
              onChange={(event) => setTransport(event.target.value as "http" | "sse")}
            >
              <option value="http">{t("mcp.transportHttp")}</option>
              <option value="sse">{t("mcp.transportSse")}</option>
            </Select>
          </Field>
          <Field label={t("mcp.authType")}>
            <Select
              value={authType}
              onChange={(event) =>
                setAuthType(event.target.value as "none" | "bearer" | "oauth")
              }
            >
              <option value="none">{t("mcp.authNone")}</option>
              <option value="bearer">{t("mcp.authBearer")}</option>
              <option value="oauth">{t("mcp.authOauth")}</option>
            </Select>
          </Field>
          {authType === "bearer" ? (
            <Field
              label={t("mcp.secret")}
              hint={t("mcp.authBearerHint")}
              className="sm:col-span-2"
            >
              <Input
                type="password"
                autoComplete="off"
                value={secret}
                onChange={(event) => setSecret(event.target.value)}
                placeholder={t("mcp.secretPlaceholder")}
              />
            </Field>
          ) : authType === "oauth" ? (
            <div className="space-y-2 sm:col-span-2">
              <p className="flex items-center gap-2 text-[11px] text-faint">
                <KeyRound className="h-3.5 w-3.5" />
                {t("mcp.oauthHint")}
              </p>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label={zh ? "Client ID（可选）" : "Client ID (optional)"}>
                  <Input
                    value={clientId}
                    onChange={(event) => setClientId(event.target.value)}
                    placeholder={zh ? "支持动态注册可留空" : "Leave blank for dynamic registration"}
                    className="font-mono text-xs"
                  />
                </Field>
                <Field label={zh ? "Client Secret（可选）" : "Client Secret (optional)"}>
                  <Input
                    type="password"
                    autoComplete="off"
                    value={clientSecret}
                    onChange={(event) => setClientSecret(event.target.value)}
                    placeholder="Optional"
                  />
                </Field>
              </div>
            </div>
          ) : null}
        </div>
        <div className="mt-3 flex justify-end">
          <Button variant="primary" size="sm" onClick={() => void handleAdd()} disabled={saving}>
            {saving ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
            {saving ? t("mcp.saving") : t("mcp.saveServer")}
          </Button>
        </div>
      </div>

      {serversQuery.isLoading ? (
        <div className="flex items-center gap-2 py-6 text-xs text-muted">
          <Spinner className="h-3.5 w-3.5" />
          {t("common.loading")}
        </div>
      ) : servers.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border px-4 py-7 text-center">
          <p className="text-sm font-medium text-text">{t("mcp.noServers")}</p>
          <p className="mt-1 text-xs text-muted">{t("mcp.noServersHint")}</p>
        </div>
      ) : (
        <div className="space-y-2">
          {servers.map((server: McpServer) => (
            <div
              key={server.id}
              className="rounded-xl border border-border bg-surface p-3.5 transition-colors hover:border-border-strong"
            >
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 items-start gap-2.5">
                  <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface2 text-accent">
                    <Plug className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-text">
                        {server.name}
                      </span>
                      <Badge tone="default">
                        {server.transport === "sse"
                          ? t("mcp.transportSse")
                          : t("mcp.transportHttp")}
                      </Badge>
                      <Badge tone="default">
                        {server.authType === "bearer"
                          ? t("mcp.authBearer")
                          : server.authType === "oauth"
                            ? t("mcp.authOauth")
                            : t("mcp.authNone")}
                      </Badge>
                      {server.authType === "oauth" ? (
                        <Badge tone={server.oauthConnected ? "success" : "warning"}>
                          {server.oauthConnected
                            ? zh ? "已连接" : "Connected"
                            : zh ? "未授权" : "Not connected"}
                        </Badge>
                      ) : null}
                      {server.isShared ? (
                        <Badge tone="accent">{server.shareRole ?? "shared"}</Badge>
                      ) : null}
                    </div>
                    <p className="mt-1 truncate font-mono text-[11px] text-faint">{server.url}</p>
                  </div>
                </div>
                {confirmId === server.id ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => void handleDelete(server.id)}
                      disabled={busyId === server.id}
                    >
                      {busyId === server.id ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      {t("common.confirm")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : (
                  <div className="flex shrink-0 items-center gap-1">
                    {server.authType === "oauth" ? (
                      <Button
                        size="sm"
                        variant={server.oauthConnected ? "ghost" : "primary"}
                        disabled={connectingId === server.id}
                        onClick={() => void handleConnectOAuth(server)}
                      >
                        {connectingId === server.id ? <Spinner className="h-3 w-3" /> : <KeyRound className="h-3.5 w-3.5" />}
                        {server.oauthConnected
                          ? zh ? "重新授权" : "Reconnect"
                          : zh ? "授权连接" : "Connect"}
                      </Button>
                    ) : null}
                    {!orgId && !server.isShared ? (
                      <Button
                        size="iconSm"
                        variant="ghost"
                        onClick={() => setShareServer(server)}
                        title="Share"
                        aria-label="Share"
                      >
                        <Share2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                    {!server.isShared ? (
                      <Button
                        size="iconSm"
                        variant="ghost"
                        onClick={() => setConfirmId(server.id)}
                        title={t("mcp.deleteServer")}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    ) : null}
                  </div>
                )}
              </div>
              {confirmId === server.id ? (
                <p className="mt-2 text-[11px] text-danger">{t("mcp.deleteConfirm")}</p>
              ) : null}
            </div>
          ))}
        </div>
      )}
      {shareServer ? (
        <ResourceShareDialog
          open={Boolean(shareServer)}
          onClose={() => setShareServer(null)}
          resourceType="mcp_server"
          resourceId={shareServer.id}
          resourceName={shareServer.name}
          onSaved={refresh}
        />
      ) : null}
    </div>
  );
}
