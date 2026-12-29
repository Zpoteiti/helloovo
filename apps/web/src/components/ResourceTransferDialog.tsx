import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRightLeft } from "lucide-react";
import { api, errorText } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { Button, Field, InlineAlert, Input, Modal, Select, Spinner } from "./ui";

export type TransferableResourceType = "workspace" | "device";

const RESERVED_DEVICE_NAMES = new Set(["server", "cloud", "sandbox"]);

export function ResourceTransferDialog({
  open,
  onClose,
  resourceType,
  resourceId,
  resourceName,
  onTransferred,
}: {
  open: boolean;
  onClose: () => void;
  resourceType: TransferableResourceType;
  resourceId: string;
  resourceName: string;
  onTransferred?: () => void;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [targetUserId, setTargetUserId] = useState("");
  const [deviceName, setDeviceName] = useState(resourceName);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const targetsQuery = useQuery({
    queryKey: ["shareTargets"],
    queryFn: api.getShareTargets,
    enabled: open,
    retry: false,
  });

  const users = targetsQuery.data?.users ?? [];

  useEffect(() => {
    if (!open) {
      setTargetUserId("");
      setError(null);
      return;
    }
    setDeviceName(resourceName);
    setError(null);
  }, [open, resourceName, resourceType]);

  useEffect(() => {
    if (!open) return;
    if (!targetUserId && users.length > 0) {
      setTargetUserId(users[0]!.id);
    } else if (targetUserId && !users.some((user) => user.id === targetUserId)) {
      setTargetUserId(users[0]?.id ?? "");
    }
  }, [open, users, targetUserId]);

  const handleTransfer = async () => {
    if (!targetUserId || submitting) return;
    if (resourceType === "device") {
      const trimmed = deviceName.trim();
      if (trimmed && RESERVED_DEVICE_NAMES.has(trimmed.toLowerCase())) {
        setError(t("devices.reservedHint"));
        return;
      }
    }
    setSubmitting(true);
    setError(null);
    try {
      if (resourceType === "workspace") {
        await api.transferWorkspace(resourceId, targetUserId);
      } else {
        await api.transferDevice(resourceId, targetUserId, deviceName.trim() || undefined);
      }
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["workspaces"] }),
        queryClient.invalidateQueries({ queryKey: ["devices"] }),
        queryClient.invalidateQueries({ queryKey: ["shares", resourceType, resourceId] }),
        queryClient.invalidateQueries({ queryKey: ["conversations"] }),
      ]);
      onTransferred?.();
      onClose();
    } catch (err) {
      setError(errorText(err, t("transfer.failed")));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !submitting && onClose()}
      title={t("transfer.title", { name: resourceName })}
      description={
        resourceType === "workspace"
          ? t("transfer.workspaceDesc")
          : t("transfer.deviceDesc")
      }
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="danger"
            onClick={() => void handleTransfer()}
            disabled={submitting || !targetUserId || users.length === 0}
          >
            {submitting ? (
              <Spinner className="h-3.5 w-3.5" />
            ) : (
              <ArrowRightLeft className="h-3.5 w-3.5" />
            )}
            {submitting ? t("transfer.transferring") : t("transfer.confirm")}
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <InlineAlert tone="warning">{t("transfer.warning")}</InlineAlert>

        {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}

        {targetsQuery.isLoading ? (
          <div className="flex items-center gap-2 py-4 text-xs text-muted">
            <Spinner className="h-3.5 w-3.5" />
            {t("common.loading")}
          </div>
        ) : targetsQuery.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : users.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs leading-relaxed text-muted">
            {t("transfer.noTargets")}
          </p>
        ) : (
          <>
            <Field label={t("transfer.recipient")}>
              <Select
                value={targetUserId}
                onChange={(event) => {
                  setTargetUserId(event.target.value);
                  if (error) setError(null);
                }}
                disabled={submitting}
              >
                {users.map((user) => (
                  <option key={user.id} value={user.id}>
                    {user.label ? `${user.label} (${user.email})` : user.email}
                  </option>
                ))}
              </Select>
            </Field>

            {resourceType === "device" ? (
              <Field
                label={t("transfer.deviceNameLabel")}
                hint={t("transfer.deviceNameHint")}
              >
                <Input
                  value={deviceName}
                  onChange={(event) => {
                    setDeviceName(event.target.value);
                    if (error) setError(null);
                  }}
                  placeholder={resourceName}
                  disabled={submitting}
                  autoComplete="off"
                />
              </Field>
            ) : null}
          </>
        )}
      </div>
    </Modal>
  );
}
