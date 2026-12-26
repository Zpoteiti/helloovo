import { useState } from "react";
import { Link } from "react-router";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  ChevronDown,
  ExternalLink,
  Laptop,
  Plug,
  Settings2,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useI18n } from "../lib/i18n";
import { DeviceLocalMcpDialog } from "./devices/DeviceLocalMcpDialog";
import { Badge, Button, InlineAlert, Spinner, cn } from "./ui";

export function DeviceMcpAccordion() {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [managing, setManaging] = useState<{ id: string; name: string } | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [authUrlByKey, setAuthUrlByKey] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const devicesQuery = useQuery({
    queryKey: ["devices"],
    queryFn: api.getDevices,
    staleTime: 30_000,
    retry: false,
  });

  const ownedOnlineDevices = (devicesQuery.data?.devices ?? []).filter((device) => {
    const isOnline = Boolean(device.online || device.status === "online");
    const isOwned =
      !device.isShared &&
      (!me?.user?.id || !device.ownerUserId || device.ownerUserId === me.user.id);
    return isOnline && isOwned;
  });

  const localMcpQueries = useQueries({
    queries: ownedOnlineDevices.map((device) => ({
      queryKey: ["deviceLocalMcp", device.id],
      queryFn: () => api.getDeviceLocalMcp(device.id),
      staleTime: 15_000,
      retry: false,
    })),
  });

  const loading =
    devicesQuery.isLoading || localMcpQueries.some((query) => query.isLoading);

  const devicesWithMcp = ownedOnlineDevices
    .map((device, index) => ({
      device,
      servers: localMcpQueries[index]?.data?.servers ?? [],
    }))
    .filter((entry) => entry.servers.length > 0);

  const toggleDevice = (deviceId: string) => {
    setExpandedIds((prev) => ({ ...prev, [deviceId]: !prev[deviceId] }));
  };

  const handleAuthorize = async (deviceId: string, serverName: string) => {
    const key = `${deviceId}:${serverName}`;
    setError(null);
    setNotice(null);
    setBusyKey(key);
    try {
      const res = await api.startDeviceLocalMcpOAuth(deviceId, serverName);
      if (res.status === "connected") {
        setNotice(zh ? `${serverName} 已连接` : `${serverName} connected`);
        void queryClient.invalidateQueries({ queryKey: ["deviceLocalMcp", deviceId] });
        return;
      }
      if (res.authUrl) {
        setAuthUrlByKey((prev) => ({ ...prev, [key]: res.authUrl! }));
        window.open(res.authUrl, "_blank", "noopener,noreferrer");
        setNotice(
          zh
            ? `请在打开的浏览器完成 ${serverName} 授权（10 分钟内有效，通过服务器中继回调）。`
            : `Finish authorizing ${serverName} in your browser (10 min TTL, relayed over WSS).`,
        );
      } else if (res.error) {
        setError(res.error);
      }
    } catch (err) {
      setError(errorText(err, zh ? "发起授权失败" : "Failed to start OAuth"));
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-3">
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

      {loading ? (
        <div className="flex items-center gap-2 py-3 text-xs text-muted">
          <Spinner className="h-3.5 w-3.5" />
          {zh ? "正在读取已配对设备的本地 MCP…" : "Checking local MCP on paired devices…"}
        </div>
      ) : devicesWithMcp.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-dashed border-border px-3 py-3 text-xs text-faint">
          <span>
            {zh
              ? "当前在线的已配对设备中暂无配置本地 MCP。"
              : "No online paired devices have local MCP servers configured yet."}
          </span>
          <Link to="/devices" className="font-medium text-accent hover:underline">
            {zh ? "前往 Devices 配置" : "Manage on Devices"}
          </Link>
        </div>
      ) : (
        <div className="space-y-2">
          {devicesWithMcp.map(({ device, servers }) => {
            const expanded = Boolean(expandedIds[device.id]);
            return (
              <div
                key={device.id}
                className="overflow-hidden rounded-xl border border-border bg-surface2/40"
              >
                <div className="flex items-center gap-2 px-3.5 py-2.5">
                  <button
                    type="button"
                    onClick={() => toggleDevice(device.id)}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 text-left"
                    aria-expanded={expanded}
                  >
                    <Laptop className="h-4 w-4 shrink-0 text-accent" />
                    <span className="truncate text-sm font-medium text-text">
                      {device.name}
                    </span>
                    <Badge tone="success">{zh ? "在线" : "Online"}</Badge>
                    <Badge tone="default">
                      {servers.length} MCP
                    </Badge>
                    <ChevronDown
                      className={cn(
                        "ml-auto h-4 w-4 shrink-0 text-faint transition-transform",
                        expanded && "rotate-180",
                      )}
                    />
                  </button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setManaging({ id: device.id, name: device.name })}
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    {zh ? "管理" : "Manage"}
                  </Button>
                </div>

                {expanded ? (
                  <div className="space-y-2 border-t border-border/70 bg-surface/60 p-3">
                    {servers.map((srv) => {
                      const authKey = `${device.id}:${srv.name}`;
                      const authUrl = authUrlByKey[authKey];
                      return (
                        <div
                          key={srv.name}
                          className="flex flex-wrap items-start justify-between gap-2 rounded-lg border border-border/80 bg-surface2/40 p-3"
                        >
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <Plug className="h-3.5 w-3.5 text-muted" />
                              <span className="font-mono text-xs font-medium text-text">
                                {srv.name}
                              </span>
                              <Badge tone="default">{srv.transport}</Badge>
                              {srv.oauth ? <Badge tone="info">OAuth</Badge> : null}
                              <Badge
                                tone={
                                  srv.status === "connected"
                                    ? "success"
                                    : srv.status === "error"
                                      ? "danger"
                                      : "warning"
                                }
                              >
                                {srv.status}
                              </Badge>
                            </div>
                            {srv.tools.length > 0 ? (
                              <p className="text-[11px] text-faint">
                                {srv.tools.length} {zh ? "个工具：" : "tools: "}
                                {srv.tools
                                  .slice(0, 6)
                                  .map((t) => t.name)
                                  .join(", ")}
                                {srv.tools.length > 6 ? "…" : ""}
                              </p>
                            ) : null}
                            {srv.error ? (
                              <p className="text-[11px] text-danger">{srv.error}</p>
                            ) : null}
                            {authUrl ? (
                              <a
                                href={authUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-1 text-[11px] font-medium text-accent underline underline-offset-2"
                              >
                                <ExternalLink className="h-3 w-3" />
                                {zh ? "打开授权页面" : "Open authorization page"}
                              </a>
                            ) : null}
                          </div>
                          {srv.oauth && srv.status !== "connected" ? (
                            <Button
                              size="sm"
                              variant="secondary"
                              disabled={busyKey === authKey}
                              onClick={() => void handleAuthorize(device.id, srv.name)}
                            >
                              {busyKey === authKey ? (
                                <Spinner className="h-3.5 w-3.5" />
                              ) : zh ? (
                                "授权"
                              ) : (
                                "Authorize"
                              )}
                            </Button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}

      {managing ? (
        <DeviceLocalMcpDialog
          open
          onClose={() => {
            setManaging(null);
            void queryClient.invalidateQueries({ queryKey: ["deviceLocalMcp", managing.id] });
          }}
          deviceId={managing.id}
          deviceName={managing.name}
        />
      ) : null}
    </div>
  );
}
