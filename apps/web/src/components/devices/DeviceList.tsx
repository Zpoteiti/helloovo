import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  ArrowRightLeft,
  Laptop,
  Monitor,
  Pencil,
  Plug,
  Server,
  Share2,
  Trash2,
  Wifi,
  WifiOff,
  X,
} from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { Device } from "../../lib/types";
import { ResourceShareDialog } from "../ResourceShareDialog";
import { ResourceTransferDialog } from "../ResourceTransferDialog";
import { DeviceLocalMcpDialog } from "./DeviceLocalMcpDialog";
import { Badge, Button, EmptyState, InlineAlert, Input, Spinner, cn } from "../ui";

const RESERVED_NAMES = new Set(["server", "cloud", "sandbox"]);

function platformIcon(platform: string | null | undefined) {
  const value = (platform || "").toLowerCase();
  if (value.includes("win")) return <Monitor className="h-4 w-4" />;
  if (value.includes("darwin") || value.includes("mac")) return <Laptop className="h-4 w-4" />;
  return <Server className="h-4 w-4" />;
}

function shareModeOf(device: Device): "personal" | "orgs" {
  const shares = device.sharedShares;
  if (Array.isArray(shares)) return shares.length > 0 ? "orgs" : "personal";
  if (shares && typeof shares === "object") {
    const mode = (shares as { mode?: string }).mode;
    if (mode === "orgs" || mode === "shared") return "orgs";
    const keys = Object.keys(shares as Record<string, unknown>);
    return keys.length > 0 ? "orgs" : "personal";
  }
  if (typeof shares === "string") return shares === "orgs" || shares === "shared" ? "orgs" : "personal";
  return "personal";
}

export function DeviceList({
  devices,
}: {
  devices: Device[];
}) {
  const { t, lang } = useI18n();
  const { me } = useAuth();
  const currentUserId = me?.user?.id ?? null;
  const queryClient = useQueryClient();
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [shareDevice, setShareDevice] = useState<Device | null>(null);
  const [transferDevice, setTransferDevice] = useState<Device | null>(null);
  const [localMcpDevice, setLocalMcpDevice] = useState<Device | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ["devices"] });
    void queryClient.invalidateQueries({ queryKey: ["conversations"] });
  };

  const startRename = (device: Device) => {
    setEditingId(device.id);
    setDraftName(device.name);
    setError(null);
    setNotice(null);
  };

  const saveRename = async (device: Device) => {
    const name = draftName.trim();
    setError(null);
    setNotice(null);
    if (!name) return;
    if (RESERVED_NAMES.has(name.toLowerCase())) {
      setError(t("devices.reservedHint"));
      return;
    }
    setBusyId(device.id);
    try {
      await api.updateDevice(device.id, { name });
      setEditingId(null);
      setNotice(t("devices.deviceUpdated"));
      refresh();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusyId(null);
    }
  };

  const removeDevice = async (device: Device) => {
    setError(null);
    setBusyId(device.id);
    try {
      await api.deleteDevice(device.id);
      setConfirmId(null);
      setNotice(t("devices.deviceRemoved"));
      refresh();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusyId(null);
    }
  };

  if (devices.length === 0) {
    return (
      <EmptyState
        icon={<Monitor className="h-8 w-8" />}
        title={t("devices.noDevices")}
        description={t("devices.pairingHint")}
      />
    );
  }

  return (
    <div className="space-y-3">
      {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
      {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}
      {devices.map((device) => {
        const isOnline = Boolean(device.online || device.status === "online");
        const isEditing = editingId === device.id;
        const mode = shareModeOf(device);
        const isBusy = busyId === device.id;
        const canTransfer =
          !device.isShared &&
          !device.revokedAt &&
          (!device.ownerUserId || device.ownerUserId === currentUserId);
        return (
          <div
            key={device.id}
            className="rounded-xl border border-border bg-surface p-4 transition-colors hover:border-border-strong"
          >
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-3">
                <span
                  className={cn(
                    "flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border",
                    isOnline
                      ? "border-accent/25 bg-accent/10 text-accent"
                      : "border-border bg-surface2 text-muted",
                  )}
                >
                  {platformIcon(device.platform)}
                </span>
                <div className="min-w-0">
                  {isEditing ? (
                    <div className="space-y-1.5">
                      <div className="flex items-center gap-1.5">
                        <Input
                          value={draftName}
                          onChange={(event) => setDraftName(event.target.value)}
                          placeholder={t("devices.deviceNamePlaceholder")}
                          className="h-8 w-52 text-xs"
                          autoFocus
                          onKeyDown={(event) => {
                            if (event.key === "Enter") void saveRename(device);
                            if (event.key === "Escape") setEditingId(null);
                          }}
                        />
                        <Button
                          size="iconSm"
                          variant="primary"
                          onClick={() => void saveRename(device)}
                          disabled={isBusy}
                          title={t("devices.saveName")}
                        >
                          {isBusy ? <Spinner className="h-3.5 w-3.5" /> : "✓"}
                        </Button>
                        <Button
                          size="iconSm"
                          variant="ghost"
                          onClick={() => setEditingId(null)}
                          title={t("common.cancel")}
                        >
                          <X className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                      <p className="text-[11px] text-faint">{t("devices.reservedHint")}</p>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      <h3 className="truncate text-sm font-semibold text-text">
                        {device.isShared && device.ownerName
                          ? `${device.ownerName}/${device.name}`
                          : device.name}
                      </h3>
                      {device.isShared ? (
                        <Badge tone="info">{device.ownerName ?? "Shared"}</Badge>
                      ) : null}
                      <Badge tone={isOnline ? "success" : "default"}>
                        {isOnline ? (
                          <Wifi className="h-3 w-3" />
                        ) : (
                          <WifiOff className="h-3 w-3" />
                        )}
                        {isOnline ? t("devices.online") : t("devices.offline")}
                      </Badge>
                      {device.appVersion ? (
                        <span className="font-mono text-[10px] text-faint">{device.appVersion}</span>
                      ) : null}
                    </div>
                  )}
                  <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-faint">
                    <span>{device.platform || t("common.unknown")}</span>
                    <span>
                      {device.lastSeenAt
                        ? t("devices.lastSeen", {
                            time: formatDateTime(device.lastSeenAt, null, lang),
                          })
                        : t("devices.neverConnected")}
                    </span>
                  </div>
                  {!isEditing && (device.capabilities?.length ?? 0) > 0 ? (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {(device.capabilities ?? []).map((cap) => (
                        <span
                          key={cap}
                          className="rounded-md border border-border bg-surface2 px-1.5 py-0.5 font-mono text-[10px] text-muted"
                        >
                          {cap}
                        </span>
                      ))}
                    </div>
                  ) : null}
                </div>
              </div>

              {!device.isShared ? (
                <div className="flex shrink-0 items-center gap-1.5">
                  {!isEditing ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => startRename(device)}
                      title={t("devices.rename")}
                    >
                      <Pencil className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">{t("devices.rename")}</span>
                    </Button>
                  ) : null}
                  {confirmId === device.id ? (
                    <>
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={() => void removeDevice(device)}
                        disabled={isBusy}
                      >
                        {isBusy ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
                        {t("common.confirm")}
                      </Button>
                      <Button size="sm" variant="ghost" onClick={() => setConfirmId(null)}>
                        {t("common.cancel")}
                      </Button>
                    </>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setConfirmId(device.id)}
                      title={t("devices.removeDevice")}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              ) : null}
            </div>

            {!device.isShared && confirmId === device.id ? (
              <p className="mt-2 text-xs text-danger">{t("devices.removeConfirm")}</p>
            ) : null}

            {!device.isShared ? (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border/70 pt-3">
                <span className="text-[11px] font-medium text-muted">{t("devices.shareTitle")}</span>
                <Badge tone={mode === "orgs" ? "accent" : "default"}>
                  {mode === "orgs" ? t("devices.shareOrgs") : t("devices.sharePersonal")}
                </Badge>
                <Button size="sm" variant="secondary" onClick={() => setShareDevice(device)}>
                  <Share2 className="h-3.5 w-3.5" />
                  {lang === "zh" ? "管理共享" : "Manage sharing"}
                </Button>
                {canTransfer ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => setTransferDevice(device)}
                  >
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                    {t("transfer.action")}
                  </Button>
                ) : null}
                {isOnline ? (
                  <Button size="sm" variant="secondary" onClick={() => setLocalMcpDevice(device)}>
                    <Plug className="h-3.5 w-3.5" />
                    {lang === "zh" ? "本地 MCP" : "Local MCP"}
                  </Button>
                ) : null}
                <span className="text-[11px] text-faint">{t("devices.shareHint")}</span>
              </div>
            ) : null}
          </div>
        );
      })}
      {shareDevice ? (
        <ResourceShareDialog
          open={Boolean(shareDevice)}
          onClose={() => setShareDevice(null)}
          resourceType="device"
          resourceId={shareDevice.id}
          resourceName={shareDevice.name}
          onSaved={refresh}
        />
      ) : null}
      {transferDevice ? (
        <ResourceTransferDialog
          open={Boolean(transferDevice)}
          onClose={() => setTransferDevice(null)}
          resourceType="device"
          resourceId={transferDevice.id}
          resourceName={transferDevice.name}
          onTransferred={() => {
            setNotice(t("transfer.deviceSuccess"));
            refresh();
          }}
        />
      ) : null}
      {localMcpDevice ? (
        <DeviceLocalMcpDialog
          open={Boolean(localMcpDevice)}
          onClose={() => setLocalMcpDevice(null)}
          deviceId={localMcpDevice.id}
          deviceName={localMcpDevice.name}
        />
      ) : null}
    </div>
  );
}
