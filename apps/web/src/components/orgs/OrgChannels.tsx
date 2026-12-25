import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { ExternalLink, Lock, MessagesSquare } from "lucide-react";
import { api } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import type { OrgChannel, Organization } from "../../lib/types";
import { Badge, Card, Spinner } from "../ui";

export function OrgChannels({ org }: { org: Organization }) {
  const { t } = useI18n();
  const channelsQuery = useQuery({
    queryKey: ["orgChannels", org.id],
    queryFn: async () => {
      try {
        return await api.getOrgChannels(org.id);
      } catch {
        return org.channels ?? [];
      }
    },
    retry: false,
  });
  const channels: OrgChannel[] = channelsQuery.data ?? [];

  return (
    <Card className="p-5">
      <div className="flex items-center gap-2">
        <MessagesSquare className="h-4 w-4 text-accent" />
        <h3 className="text-sm font-semibold text-text">{t("orgs.groupChannels")}</h3>
        <Badge tone="default">{channels.length}</Badge>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-muted">{t("orgs.channelsDesc")}</p>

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
          channels.map((channel) => (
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
                      {channel.groupName || channel.name || t("orgs.groupChannels")}
                    </span>
                    {channel.platform ? (
                      <Badge tone="accent">{channel.platform}</Badge>
                    ) : null}
                    {channel.groupPolicy ? (
                      <Badge tone="default">
                        {channel.groupPolicy === "smart_auto"
                          ? t("orgs.smartAuto")
                          : t("orgs.mentionOnly")}
                      </Badge>
                    ) : null}
                    <Badge tone="default">
                      <Lock className="h-3 w-3" />
                      {t("chat.readOnlyBadge")}
                    </Badge>
                  </div>
                  {channel.groupPolicy ? (
                    <p className="mt-0.5 text-[11px] text-faint">
                      {t("orgs.groupPolicy")}:{" "}
                      {channel.groupPolicy === "smart_auto"
                        ? t("orgs.smartAuto")
                        : t("orgs.mentionOnly")}
                    </p>
                  ) : null}
                </div>
              </div>
              {channel.conversationId ? (
                <Link
                  to={`/c/${channel.conversationId}`}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-accent hover:underline"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  {t("orgs.openChannel")}
                </Link>
              ) : null}
            </div>
          ))
        )}
      </div>
    </Card>
  );
}
