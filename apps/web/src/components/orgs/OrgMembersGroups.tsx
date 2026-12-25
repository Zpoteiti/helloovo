import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2, UserPlus, Users, X } from "lucide-react";
import { api, ApiError } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useI18n } from "../../lib/i18n";
import type { Organization, OrgGroup, OrgMember } from "../../lib/types";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CopyButton,
  Field,
  InlineAlert,
  Input,
  Select,
  Spinner,
} from "../ui";

function roleLabel(role: string | null | undefined, t: ReturnType<typeof useI18n>["t"]): string {
  if (role === "owner") return t("orgs.owner");
  if (role === "admin") return t("orgs.admin");
  return t("orgs.member");
}

export function OrgMembersGroups({ org }: { org: Organization }) {
  const { t } = useI18n();
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const [inviteRole, setInviteRole] = useState("member");
  const [invite, setInvite] = useState<{ code?: string; url?: string } | null>(null);
  const [generating, setGenerating] = useState(false);
  const [newGroup, setNewGroup] = useState("");
  const [creatingGroup, setCreatingGroup] = useState(false);
  const [confirmGroupId, setConfirmGroupId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setInvite(null);
    setNewGroup("");
    setConfirmGroupId(null);
    setError(null);
  }, [org.id]);

  const membersQuery = useQuery({
    queryKey: ["orgMembers", org.id],
    queryFn: async () => {
      try {
        return await api.getOrgMembers(org.id);
      } catch {
        return org.members ?? [];
      }
    },
    retry: false,
  });
  const groupsQuery = useQuery({
    queryKey: ["orgGroups", org.id],
    queryFn: async () => {
      try {
        return await api.getOrgGroups(org.id);
      } catch {
        return org.groups ?? [];
      }
    },
    retry: false,
  });

  const members: OrgMember[] = membersQuery.data ?? [];
  const groups: OrgGroup[] = groupsQuery.data ?? [];

  const generateInvite = async () => {
    setGenerating(true);
    setError(null);
    try {
      const res = await api.createOrgInvite(org.id, inviteRole);
      setInvite({ code: res.code ?? res.inviteCode, url: res.url });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("common.error"));
    } finally {
      setGenerating(false);
    }
  };

  const addGroup = async () => {
    const name = newGroup.trim();
    if (!name) return;
    setCreatingGroup(true);
    setError(null);
    try {
      await api.createOrgGroup(org.id, name);
      setNewGroup("");
      await queryClient.invalidateQueries({ queryKey: ["orgGroups", org.id] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("common.error"));
    } finally {
      setCreatingGroup(false);
    }
  };

  const removeGroup = async (groupId: string) => {
    setError(null);
    try {
      await api.deleteOrgGroup(org.id, groupId);
      setConfirmGroupId(null);
      await queryClient.invalidateQueries({ queryKey: ["orgGroups", org.id] });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : t("common.error"));
    }
  };

  return (
    <div className="grid gap-4 lg:grid-cols-2">
      <Card className="p-5">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-accent" />
          <h3 className="text-sm font-semibold text-text">{t("orgs.membersTitle")}</h3>
          <Badge tone="default">{members.length}</Badge>
        </div>
        {error ? (
          <div className="mt-3">
            <InlineAlert tone="error">{error}</InlineAlert>
          </div>
        ) : null}
        <div className="mt-4 space-y-2">
          {membersQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted">
              <Spinner className="h-3.5 w-3.5" />
              {t("common.loading")}
            </div>
          ) : members.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
              {t("orgs.noMembers")}
            </p>
          ) : (
            members.map((member, index) => {
              const isYou =
                member.userId === me?.user?.id ||
                (member.email && member.email === me?.user?.email);
              return (
                <div
                  key={member.userId ?? member.id ?? index}
                  className="flex items-center gap-2.5 rounded-lg border border-border bg-surface2/40 px-3 py-2"
                >
                  <Avatar name={member.name} email={member.email} size="sm" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate text-xs font-medium text-text">
                        {member.name || member.email || t("common.unknown")}
                      </span>
                      {isYou ? <Badge tone="accent">{t("orgs.you")}</Badge> : null}
                    </div>
                    {member.email ? (
                      <span className="block truncate text-[11px] text-faint">{member.email}</span>
                    ) : null}
                  </div>
                  <Badge tone={member.role === "owner" ? "accent" : "default"}>
                    {roleLabel(member.role, t)}
                  </Badge>
                </div>
              );
            })
          )}
        </div>

        <div className="mt-5 rounded-xl border border-border bg-surface2/30 p-3.5">
          <div className="flex items-start gap-2.5">
            <UserPlus className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-text">{t("orgs.inviteTitle")}</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
                {t("orgs.inviteDesc")}
              </p>
              <div className="mt-2.5 flex flex-wrap items-end gap-2">
                <Field label={t("orgs.inviteRole")} className="min-w-[120px]">
                  <Select
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value)}
                    className="h-8 text-xs"
                  >
                    <option value="member">{t("orgs.member")}</option>
                    <option value="admin">{t("orgs.admin")}</option>
                  </Select>
                </Field>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => void generateInvite()}
                  disabled={generating}
                >
                  {generating ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                  {t("orgs.generateInvite")}
                </Button>
              </div>
              {invite ? (
                <div className="mt-3 space-y-2">
                  {invite.code ? (
                    <div className="flex items-center gap-2 rounded-lg border border-accent/25 bg-accent/5 px-2.5 py-1.5">
                      <span className="text-[10px] text-faint">{t("orgs.inviteCodeLabel")}</span>
                      <code className="min-w-0 flex-1 truncate font-mono text-xs font-semibold text-accent">
                        {invite.code}
                      </code>
                      <CopyButton text={invite.code} />
                    </div>
                  ) : null}
                  {invite.url ? (
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-bg/40 px-2.5 py-1.5">
                      <span className="text-[10px] text-faint">{t("orgs.inviteLinkLabel")}</span>
                      <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted">
                        {invite.url}
                      </code>
                      <CopyButton text={invite.url} />
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      </Card>

      <Card className="p-5">
        <div className="flex items-center gap-2">
          <Users className="h-4 w-4 text-accent" />
          <h3 className="text-sm font-semibold text-text">{t("orgs.groupsTitle")}</h3>
          <Badge tone="default">{groups.length}</Badge>
        </div>
        <p className="mt-1 text-[11px] text-muted">{t("orgs.groupsHint")}</p>

        <div className="mt-3 flex items-center gap-2">
          <Input
            value={newGroup}
            onChange={(event) => setNewGroup(event.target.value)}
            placeholder={t("orgs.groupName")}
            className="h-8 text-xs"
            onKeyDown={(event) => {
              if (event.key === "Enter") void addGroup();
            }}
          />
          <Button
            variant="primary"
            size="sm"
            onClick={() => void addGroup()}
            disabled={creatingGroup || !newGroup.trim()}
          >
            {creatingGroup ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
            {t("orgs.addGroup")}
          </Button>
        </div>

        <div className="mt-3 space-y-2">
          {groupsQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted">
              <Spinner className="h-3.5 w-3.5" />
              {t("common.loading")}
            </div>
          ) : groups.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
              {t("orgs.noGroups")}
            </p>
          ) : (
            groups.map((group) => (
              <div
                key={group.id}
                className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface2/40 px-3 py-2"
              >
                <div className="min-w-0">
                  <span className="truncate text-xs font-medium text-text">{group.name}</span>
                  {group.memberCount != null ? (
                    <span className="ml-2 text-[11px] text-faint">
                      {t("orgs.membersCount", { count: group.memberCount })}
                    </span>
                  ) : null}
                </div>
                {confirmGroupId === group.id ? (
                  <div className="flex items-center gap-1">
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => void removeGroup(group.id)}
                    >
                      {t("common.confirm")}
                    </Button>
                    <Button size="iconSm" variant="ghost" onClick={() => setConfirmGroupId(null)}>
                      <X className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="iconSm"
                    variant="ghost"
                    onClick={() => setConfirmGroupId(group.id)}
                    title={t("orgs.removeGroup")}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </Button>
                )}
              </div>
            ))
          )}
        </div>
      </Card>
    </div>
  );
}
