import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import {
  ExternalLink,
  Lock,
  MessagesSquare,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type {
  ChannelBindingInfo,
  ChannelConnectionInfo,
  Organization,
} from "../../lib/types";
import {
  Badge,
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  Modal,
  Select,
  Spinner,
} from "../ui";

type OrgChannelType = "discord" | "telegram" | "slack" | "wecom";

const PLATFORMS: OrgChannelType[] = ["discord", "telegram", "slack", "wecom"];

interface BotFormState {
  channelType: OrgChannelType;
  name: string;
  credentials: Record<string, string>;
}

const EMPTY_FORM: BotFormState = {
  channelType: "discord",
  name: "",
  credentials: {},
};

function credentialFieldsFor(kind: OrgChannelType): Array<{
  key: string;
  labelKey:
    | "orgs.botToken"
    | "orgs.appToken"
    | "orgs.botId"
    | "orgs.secret"
    | "orgs.botUserId"
    | "orgs.botUsername";
  required: boolean;
}> {
  switch (kind) {
    case "discord":
      return [
        { key: "bot_token", labelKey: "orgs.botToken", required: true },
        { key: "bot_user_id", labelKey: "orgs.botUserId", required: false },
        { key: "bot_username", labelKey: "orgs.botUsername", required: false },
      ];
    case "telegram":
      return [
        { key: "bot_token", labelKey: "orgs.botToken", required: true },
        { key: "bot_username", labelKey: "orgs.botUsername", required: false },
      ];
    case "slack":
      return [
        { key: "bot_token", labelKey: "orgs.botToken", required: true },
        { key: "app_token", labelKey: "orgs.appToken", required: true },
        { key: "bot_user_id", labelKey: "orgs.botUserId", required: false },
      ];
    case "wecom":
      return [
        { key: "bot_id", labelKey: "orgs.botId", required: true },
        { key: "secret", labelKey: "orgs.secret", required: true },
      ];
  }
}

function BindingRow({
  binding,
}: {
  binding: ChannelBindingInfo;
}) {
  const { t } = useI18n();
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface2/40 px-3.5 py-3">
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2">
          <span className="truncate text-sm font-medium text-text">
            {binding.conversationTitle || binding.platformConversationId}
          </span>
          <Badge tone="accent">{binding.channelType}</Badge>
          <Badge tone="default">
            <Lock className="h-3 w-3" />
            {t("chat.readOnlyBadge")}
          </Badge>
        </div>
        <p className="mt-0.5 text-[11px] text-faint">
          {t("orgs.platformConversation")}: {binding.platformConversationId}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="default">{t("orgs.mentionOnly")}</Badge>
        {binding.conversationId ? (
          <Link
            to={`/c/${binding.conversationId}`}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("orgs.openChannel")}
          </Link>
        ) : null}
      </div>
    </div>
  );
}

export function OrgChannels({ org }: { org: Organization }) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<ChannelConnectionInfo | null>(null);
  const [form, setForm] = useState<BotFormState>(EMPTY_FORM);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const channelsQuery = useQuery({
    queryKey: ["orgChannels", org.id],
    queryFn: () => api.getOrgChannelsDetailed(org.id),
    retry: false,
  });
  const channels = channelsQuery.data?.channels ?? [];
  const bindings = channelsQuery.data?.bindings ?? [];

  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: ["orgChannels", org.id] });

  const openCreate = () => {
    setEditing(null);
    setForm(EMPTY_FORM);
    setError(null);
    setModalOpen(true);
  };

  const openEdit = (channel: ChannelConnectionInfo) => {
    setEditing(channel);
    setForm({
      channelType: channel.channelType as OrgChannelType,
      name: channel.name,
      credentials: {},
    });
    setError(null);
    setModalOpen(true);
  };

  const submit = async () => {
    const name = form.name.trim();
    if (!name) {
      setError(t("auth.fillFields"));
      return;
    }
    const fields = credentialFieldsFor(form.channelType);
    if (!editing) {
      const missing = fields.filter(
        (field) => field.required && !(form.credentials[field.key] ?? "").trim(),
      );
      if (missing.length > 0) {
        setError(t("orgs.botCredentialsRequired"));
        return;
      }
    }
    const credentials: Record<string, unknown> = {};
    for (const field of fields) {
      const value = (form.credentials[field.key] ?? "").trim();
      if (value) credentials[field.key] = value;
    }
    setBusy(true);
    setError(null);
    try {
      const config = {
        groupPolicy: "mention_only" as const,
      };
      if (editing) {
        await api.updateOrgChannel(org.id, editing.id, {
          name,
          config,
          ...(Object.keys(credentials).length > 0 ? { credentials } : {}),
        });
      } else {
        await api.createOrgChannel(org.id, {
          channelType: form.channelType,
          name,
          credentials,
          config,
        });
      }
      await refresh();
      setModalOpen(false);
      setNotice(t("orgs.channelSaved"));
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (channel: ChannelConnectionInfo) => {
    if (!window.confirm(t("orgs.deleteChannelConfirm"))) return;
    setError(null);
    try {
      await api.deleteOrgChannel(org.id, channel.id);
      await refresh();
      setNotice(t("orgs.channelDeleted"));
    } catch (err) {
      setNotice(errorText(err, t("common.error")));
    }
  };

  const fields = credentialFieldsFor(form.channelType);

  return (
    <Card className="p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <MessagesSquare className="h-4 w-4 text-accent" />
            <h3 className="text-sm font-semibold text-text">
              {t("orgs.groupChannels")}
            </h3>
            <Badge tone="default">{channels.length}</Badge>
          </div>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {t("orgs.channelsDesc")}
          </p>
        </div>
        <Button variant="primary" size="sm" onClick={openCreate}>
          <Plus className="h-3.5 w-3.5" />
          {t("orgs.addBot")}
        </Button>
      </div>

      {notice ? (
        <div className="mt-3">
          <InlineAlert tone="info">{notice}</InlineAlert>
        </div>
      ) : null}

      <div className="mt-4 space-y-2">
        {channelsQuery.isLoading ? (
          <div className="flex items-center gap-2 py-6 text-xs text-muted">
            <Spinner className="h-3.5 w-3.5" />
            {t("common.loading")}
          </div>
        ) : channels.length === 0 ? (
          <div className="rounded-xl border border-dashed border-border px-4 py-8 text-center">
            <MessagesSquare className="mx-auto mb-2 h-6 w-6 text-faint" />
            <p className="text-sm font-medium text-text">{t("orgs.noChannels")}</p>
          </div>
        ) : (
          channels.map((channel) => {
            return (
              <div
                key={channel.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface2/40 px-3.5 py-3"
              >
                <div className="flex min-w-0 items-center gap-3">
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface text-accent">
                    <MessagesSquare className="h-4 w-4" />
                  </span>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate text-sm font-medium text-text">
                        {channel.name}
                      </span>
                      <Badge tone="accent">{channel.channelType}</Badge>
                      <Badge tone="default">{channel.status}</Badge>
                      <Badge tone="default">{t("orgs.mentionOnly")}</Badge>
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1">
                  <Button
                    variant="ghost"
                    size="iconSm"
                    onClick={() => openEdit(channel)}
                    aria-label={t("common.edit")}
                  >
                    <Pencil className="h-3.5 w-3.5" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="iconSm"
                    onClick={() => void remove(channel)}
                    aria-label={t("common.delete")}
                  >
                    <Trash2 className="h-3.5 w-3.5 text-danger" />
                  </Button>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="mt-6">
        <div className="flex items-center gap-2">
          <h4 className="text-sm font-semibold text-text">
            {t("orgs.bindingsTitle")}
          </h4>
          <Badge tone="default">{bindings.length}</Badge>
        </div>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {t("orgs.bindingsDesc")}
        </p>
        <div className="mt-3 space-y-2">
          {bindings.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-xs text-muted">
              {t("orgs.noBindings")}
            </p>
          ) : (
            bindings.map((binding) => (
              <BindingRow key={binding.id} binding={binding} />
            ))
          )}
        </div>
      </div>

      <Modal
        open={modalOpen}
        onClose={() => {
          if (!busy) setModalOpen(false);
        }}
        title={editing ? t("orgs.editBot") : t("orgs.addBot")}
        description={t("orgs.botConfigDesc")}
        maxWidth="max-w-lg"
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => setModalOpen(false)}
              disabled={busy}
            >
              {t("common.cancel")}
            </Button>
            <Button variant="primary" onClick={() => void submit()} disabled={busy}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("common.save")}
            </Button>
          </>
        }
      >
        <div className="max-h-[65vh] space-y-3 overflow-y-auto pr-1">
          <Field label={t("orgs.botPlatform")}>
            <Select
              value={form.channelType}
              disabled={Boolean(editing)}
              onChange={(event) =>
                setForm((prev) => ({
                  ...prev,
                  channelType: event.target.value as OrgChannelType,
                  credentials: {},
                }))
              }
            >
              {PLATFORMS.map((platform) => (
                <option key={platform} value={platform}>
                  {platform}
                </option>
              ))}
            </Select>
          </Field>
          <Field label={t("orgs.botName")}>
            <Input
              value={form.name}
              onChange={(event) =>
                setForm((prev) => ({ ...prev, name: event.target.value }))
              }
              placeholder={t("orgs.botNamePlaceholder")}
              autoFocus
            />
          </Field>
          <div className="rounded-xl border border-border bg-surface2/40 p-3">
            <p className="text-xs font-medium text-muted">
              {t("orgs.botCredentials")}
            </p>
            <p className="mt-0.5 text-[11px] leading-relaxed text-faint">
              {editing
                ? t("orgs.leaveBlankKeep")
                : t("orgs.botCredentialHint")}
            </p>
            <div className="mt-3 space-y-2.5">
              {fields.map((field) => (
                <Field key={field.key} label={t(field.labelKey)}>
                  <Input
                    type="password"
                    autoComplete="off"
                    value={form.credentials[field.key] ?? ""}
                    onChange={(event) =>
                      setForm((prev) => ({
                        ...prev,
                        credentials: {
                          ...prev.credentials,
                          [field.key]: event.target.value,
                        },
                      }))
                    }
                    placeholder={
                      field.required
                        ? "••••••••"
                        : t("common.optional")
                    }
                  />
                </Field>
              ))}
            </div>
          </div>
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </div>
      </Modal>
    </Card>
  );
}
