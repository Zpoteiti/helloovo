import { useState } from "react";
import { useNavigate } from "react-router";
import { ChevronDown, Monitor, Wifi, WifiOff } from "lucide-react";
import { useClickOutside } from "../../lib/hooks";
import { useI18n } from "../../lib/i18n";
import type { Device } from "../../lib/types";
import { Badge, Button, Spinner, cn } from "../ui";

export function DevicesPopover({
  devices,
  loading,
}: {
  devices: Device[];
  loading?: boolean;
}) {
  const { t } = useI18n();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const ref = useClickOutside<HTMLDivElement>(() => setOpen(false), open);
  const online = devices.filter((device) => device.online || device.status === "online");
  const hasOnline = online.length > 0;

  return (
    <div ref={ref}>
      <button
        type="button"
        onClick={() => setOpen((prev) => !prev)}
        className={cn(
          "inline-flex h-8 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-xs font-medium transition-colors",
          hasOnline
            ? "border-accent/30 bg-accent/10 text-accent hover:bg-accent/15"
            : "border-border bg-surface2 text-muted hover:text-text",
        )}
        aria-label={t("nav.devices")}
        aria-expanded={open}
      >
        <Monitor className="h-3.5 w-3.5" />
        <span>{t("nav.devices")}</span>
        <span
          className={cn(
            "inline-flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold",
            hasOnline ? "bg-accent/20 text-accent" : "bg-surface3 text-faint",
          )}
        >
          {online.length}
        </span>
        <ChevronDown className={cn("h-3 w-3 transition-transform", open && "rotate-180")} />
      </button>

      {open ? (
        <div role="dialog" aria-label={t("chat.devicesPopoverTitle")} className="animate-fade-up absolute top-full right-2.5 z-50 mt-1 max-h-[calc(100dvh-5rem)] w-[min(20rem,calc(100%-1.25rem))] overflow-auto rounded-xl border border-border bg-surface shadow-2xl shadow-black/40">
          <div className="flex items-center justify-between border-b border-border px-3.5 py-2.5">
            <span className="text-xs font-semibold text-text">{t("chat.devicesPopoverTitle")}</span>
            {loading ? <Spinner className="h-3.5 w-3.5 text-faint" /> : null}
          </div>
          <div className="max-h-72 overflow-y-auto p-1.5">
            {devices.length === 0 ? (
              <div className="px-3 py-6 text-center">
                <p className="text-xs font-medium text-text">{t("chat.noDevices")}</p>
                <p className="mt-1 text-[11px] text-muted">{t("chat.devicePopoverHint")}</p>
              </div>
            ) : (
              <div className="space-y-0.5">
                {devices.map((device) => {
                  const isOnline = Boolean(device.online || device.status === "online");
                  return (
                    <div
                      key={device.id}
                      className="flex items-center gap-2.5 rounded-lg px-2.5 py-2 hover:bg-surface2"
                    >
                      <span
                        className={cn(
                          "flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border",
                          isOnline
                            ? "border-accent/25 bg-accent/10 text-accent"
                            : "border-border bg-surface2 text-faint",
                        )}
                      >
                        {isOnline ? (
                          <Wifi className="h-3.5 w-3.5" />
                        ) : (
                          <WifiOff className="h-3.5 w-3.5" />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1.5">
                          <span className="truncate text-xs font-medium text-text">
                            {device.isShared && device.ownerName
                              ? `${device.ownerName}/${device.name}`
                              : device.name}
                          </span>
                          {isOnline ? (
                            <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
                          ) : null}
                        </div>
                        <div className="truncate text-[11px] text-faint">
                          {device.platform || t("common.unknown")}
                          {device.capabilities?.length
                            ? ` · ${device.capabilities.join(", ")}`
                            : ""}
                        </div>
                      </div>
                      <Badge tone={isOnline ? "success" : "default"}>
                        {isOnline ? t("devices.online") : t("devices.offline")}
                      </Badge>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
          <div className="border-t border-border p-2">
            <Button
              variant="ghost"
              size="sm"
              className="w-full"
              onClick={() => {
                setOpen(false);
                navigate("/devices");
              }}
            >
              {t("chat.viewAllDevices")}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
