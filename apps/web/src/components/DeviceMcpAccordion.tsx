import { useState } from "react";
import { Link } from "react-router";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Laptop, Settings2 } from "lucide-react";
import { DeviceMcpServers, useDeviceMcpFeedback } from "./devices/DeviceMcpServers";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useI18n } from "../lib/i18n";
import { DeviceLocalMcpDialog } from "./devices/DeviceLocalMcpDialog";
import { Badge, Button, Spinner, cn } from "./ui";

export function DeviceMcpAccordion() {
  const { lang } = useI18n();
  const zh = lang === "zh";
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({});
  const [managing, setManaging] = useState<{ id: string; name: string } | null>(null);
  const { begin, alert } = useDeviceMcpFeedback();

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

  return (
    <div className="space-y-3">
      {alert}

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
            {zh ? "前往「设备」页配置" : "Manage on Devices"}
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
                    <DeviceMcpServers deviceId={device.id} servers={servers} begin={begin} />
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
