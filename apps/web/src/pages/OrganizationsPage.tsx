import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Building2,
  Cpu,
  MessagesSquare,
  Pencil,
  Plug,
  Plus,
  Trash2,
  UserPlus,
  Users,
} from "lucide-react";
import { api, errorText } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useI18n } from "../lib/i18n";
import { CAPABILITIES } from "../lib/models";
import type { Organization } from "../lib/types";
import {
  Badge,
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  PageHeader,
  Select,
  Spinner,
  Tabs,
} from "../components/ui";
import { ModelProviderPanel } from "../components/ModelProviderPanel";
import { McpServerSection } from "../components/McpServerSection";
import { OrgMembersGroups } from "../components/orgs/OrgMembersGroups";
import { OrgChannels } from "../components/orgs/OrgChannels";
import { OrgModals } from "../components/orgs/OrgModals";

type OrgTab = "members" | "models" | "mcp" | "channels";


export function OrganizationsPage() {
  const { t } = useI18n();
  const { me } = useAuth();
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<OrgTab>("members");
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [createName, setCreateName] = useState("");
  const [joinOpen, setJoinOpen] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameName, setRenameName] = useState("");
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [modalBusy, setModalBusy] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);

  const orgsQuery = useQuery({
    queryKey: ["organizations"],
    queryFn: api.getOrganizations,
    retry: false,
  });
  const credentialsQuery = useQuery({
    queryKey: ["credentials"],
    queryFn: api.getCredentials,
    retry: false,
  });
  const organizations = orgsQuery.data ?? [];
  const selectedOrg =
    organizations.find((org) => org.id === selectedOrgId) ?? organizations[0] ?? null;

  useEffect(() => {
    if (organizations.length === 0) {
      setSelectedOrgId(null);
      return;
    }
    if (!selectedOrgId || !organizations.some((org) => org.id === selectedOrgId)) {
      setSelectedOrgId(organizations[0]?.id ?? null);
    }
  }, [organizations, selectedOrgId]);

  const closeModals = () => {
    if (modalBusy) return;
    setCreateOpen(false);
    setJoinOpen(false);
    setRenameOpen(false);
    setDeleteOpen(false);
    setModalError(null);
  };

  const refreshOrgList = async (preferredId?: string) => {
    const fresh = await api.getOrganizations();
    queryClient.setQueryData(["organizations"], fresh);
    if (preferredId) setSelectedOrgId(preferredId);
    else if (fresh[0]) setSelectedOrgId((prev) => (prev && fresh.some((o) => o.id === prev) ? prev : fresh[0]!.id));
    void queryClient.invalidateQueries({ queryKey: ["me"] });
    void queryClient.invalidateQueries({ queryKey: ["credentials"] });
    void queryClient.invalidateQueries({ queryKey: ["voice-models"] });
  };

  const handleCreate = async () => {
    const name = createName.trim();
    if (!name) {
      setModalError(t("auth.fillFields"));
      return;
    }
    setModalBusy(true);
    setModalError(null);
    try {
      const created = await api.createOrganization(name);
      await refreshOrgList(created?.id);
      setCreateName("");
      setCreateOpen(false);
      setNotice(t("orgs.orgSaved"));
    } catch (err) {
      setModalError(errorText(err, t("common.error")));
    } finally {
      setModalBusy(false);
    }
  };

  const handleJoin = async () => {
    const code = joinCode.trim();
    if (!code) {
      setModalError(t("auth.fillFields"));
      return;
    }
    setModalBusy(true);
    setModalError(null);
    try {
      const previousIds = new Set(organizations.map((org) => org.id));
      const joined = await api.joinOrganization(code);
      const fresh = await api.getOrganizations();
      queryClient.setQueryData(["organizations"], fresh);
      const target =
        (joined?.id ? fresh.find((org) => org.id === joined.id) : undefined) ??
        fresh.find((org) => !previousIds.has(org.id)) ??
        fresh[0];
      if (target) setSelectedOrgId(target.id);
      setJoinCode("");
      setJoinOpen(false);
      setNotice(t("orgs.joinSuccess"));
      void queryClient.invalidateQueries({ queryKey: ["me"] });
      void queryClient.invalidateQueries({ queryKey: ["credentials"] });
      void queryClient.invalidateQueries({ queryKey: ["voice-models"] });
    } catch (err) {
      setModalError(errorText(err, t("common.error")));
    } finally {
      setModalBusy(false);
    }
  };

  const handleRename = async () => {
    if (!selectedOrg) return;
    const name = renameName.trim();
    if (!name) {
      setModalError(t("auth.fillFields"));
      return;
    }
    setModalBusy(true);
    setModalError(null);
    try {
      await api.updateOrganization(selectedOrg.id, { name });
      await refreshOrgList(selectedOrg.id);
      setRenameOpen(false);
      setNotice(t("orgs.orgSaved"));
    } catch (err) {
      setModalError(errorText(err, t("common.error")));
    } finally {
      setModalBusy(false);
    }
  };

  const handleDelete = async () => {
    if (!selectedOrg) return;
    setModalBusy(true);
    setModalError(null);
    try {
      await api.deleteOrganization(selectedOrg.id);
      const fresh = await api.getOrganizations();
      queryClient.setQueryData(["organizations"], fresh);
      setSelectedOrgId(fresh[0]?.id ?? null);
      setDeleteOpen(false);
      setNotice(t("common.success"));
      void queryClient.invalidateQueries({ queryKey: ["me"] });
      void queryClient.invalidateQueries({ queryKey: ["credentials"] });
      void queryClient.invalidateQueries({ queryKey: ["voice-models"] });
    } catch (err) {
      setModalError(errorText(err, t("common.error")));
    } finally {
      setModalBusy(false);
    }
  };

  const orgCredentials = (orgId: string) =>
    credentialsQuery.data?.orgs.find((org) => org.orgId === orgId)?.credentials ?? [];

  const tabs = [
    {
      id: "members",
      label: t("orgs.membersGroups"),
      icon: <Users className="h-3.5 w-3.5" />,
    },
    { id: "models", label: t("orgs.orgModels"), icon: <Cpu className="h-3.5 w-3.5" /> },
    { id: "mcp", label: t("orgs.sharedMcp"), icon: <Plug className="h-3.5 w-3.5" /> },
    {
      id: "channels",
      label: t("orgs.groupChannels"),
      icon: <MessagesSquare className="h-3.5 w-3.5" />,
    },
  ];

  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto w-full max-w-5xl space-y-4 px-3 py-4 pb-[calc(4.5rem+env(safe-area-inset-bottom))] sm:space-y-5 sm:px-6 sm:py-6 sm:pb-6 [@media(max-height:500px)]:pb-4">
        <PageHeader
          title={t("orgs.title")}
          subtitle={t("orgs.subtitle")}
          actions={
            organizations.length > 0 ? (
              <>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setModalError(null);
                    setJoinOpen(true);
                  }}
                >
                  <UserPlus className="h-3.5 w-3.5" />
                  {t("orgs.joinOrg")}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  onClick={() => {
                    setModalError(null);
                    setCreateOpen(true);
                  }}
                >
                  <Plus className="h-3.5 w-3.5" />
                  {t("orgs.createOrg")}
                </Button>
              </>
            ) : undefined
          }
        />

        {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

        {orgsQuery.isLoading ? (
          <div className="flex items-center justify-center gap-2 py-16 text-sm text-muted">
            <Spinner className="h-4 w-4" />
            {t("common.loading")}
          </div>
        ) : orgsQuery.isError ? (
          <InlineAlert tone="error">{t("common.networkError")}</InlineAlert>
        ) : !selectedOrg ? (
          <div className="space-y-4">
            <div className="rounded-xl border border-dashed border-border bg-surface/40 px-5 py-8 text-center">
              <Building2 className="mx-auto mb-2 h-8 w-8 text-faint" />
              <p className="text-sm font-semibold text-text">{t("orgs.noOrgs")}</p>
              <p className="mt-1 text-xs text-muted">{t("orgs.noOrgsHint")}</p>
            </div>
            <div className="grid gap-4 lg:grid-cols-2">
              <Card className="p-5">
                <h3 className="text-sm font-semibold text-text">{t("orgs.createOrgTitle")}</h3>
                <div className="mt-3 space-y-3">
                  <Field label={t("orgs.orgName")}>
                    <Input
                      value={createName}
                      onChange={(event) => setCreateName(event.target.value)}
                      placeholder={t("orgs.orgNamePlaceholder")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleCreate();
                      }}
                    />
                  </Field>
                  {modalError ? <InlineAlert tone="error">{modalError}</InlineAlert> : null}
                  <Button
                    variant="primary"
                    size="sm"
                    onClick={() => void handleCreate()}
                    disabled={modalBusy || !createName.trim()}
                  >
                    {modalBusy ? <Spinner className="h-3.5 w-3.5" /> : <Plus className="h-3.5 w-3.5" />}
                    {t("orgs.create")}
                  </Button>
                </div>
              </Card>
              <Card className="p-5">
                <h3 className="text-sm font-semibold text-text">{t("orgs.joinOrgTitle")}</h3>
                <p className="mt-1 text-xs text-muted">{t("orgs.joinDesc")}</p>
                <div className="mt-3 space-y-3">
                  <Field label={t("orgs.inviteCode")}>
                    <Input
                      value={joinCode}
                      onChange={(event) => setJoinCode(event.target.value)}
                      placeholder={t("orgs.invitePlaceholder")}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") void handleJoin();
                      }}
                    />
                  </Field>
                  {modalError ? <InlineAlert tone="error">{modalError}</InlineAlert> : null}
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => void handleJoin()}
                    disabled={modalBusy || !joinCode.trim()}
                  >
                    {modalBusy ? <Spinner className="h-3.5 w-3.5" /> : <UserPlus className="h-3.5 w-3.5" />}
                    {t("orgs.join")}
                  </Button>
                </div>
              </Card>
            </div>
          </div>
        ) : (
          <>
            <Card className="flex min-w-0 flex-wrap items-center justify-between gap-2.5 p-3 sm:gap-3 sm:p-3.5">
              <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 sm:gap-2.5">
                <Select
                  value={selectedOrg.id}
                  onChange={(event) => setSelectedOrgId(event.target.value)}
                  className="h-9 min-w-0 flex-1 text-sm font-medium sm:w-auto sm:min-w-[190px] sm:max-w-[280px] sm:flex-none"
                  aria-label={t("orgs.selectOrg")}
                >
                  {organizations.map((org) => (
                    <option key={org.id} value={org.id}>
                      {org.name}
                    </option>
                  ))}
                </Select>
                <Badge tone={selectedOrg.role === "owner" ? "accent" : "default"}>
                  {selectedOrg.role === "owner"
                    ? t("orgs.owner")
                    : selectedOrg.role === "admin"
                      ? t("orgs.admin")
                      : t("orgs.member")}
                </Badge>
                {selectedOrg.memberCount != null ? (
                  <span className="text-[11px] text-faint">
                    {t("orgs.membersCount", { count: selectedOrg.memberCount })}
                  </span>
                ) : null}
                {me?.user?.email ? (
                  <span className="hidden truncate text-[11px] text-faint sm:inline">
                    {selectedOrg.slug || selectedOrg.id}
                  </span>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setRenameName(selectedOrg.name);
                    setModalError(null);
                    setRenameOpen(true);
                  }}
                >
                  <Pencil className="h-3.5 w-3.5" />
                  {t("orgs.rename")}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-danger hover:bg-danger/10 hover:text-danger"
                  onClick={() => {
                    setModalError(null);
                    setDeleteOpen(true);
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  {t("orgs.deleteOrg")}
                </Button>
              </div>
            </Card>

            <Tabs
              items={tabs}
              value={tab}
              onChange={(id) => setTab(id as OrgTab)}
            />

            {tab === "members" ? <OrgMembersGroups org={selectedOrg} /> : null}

            {tab === "models" ? (
              <div className="space-y-3">
                <p className="text-xs leading-relaxed text-muted">{t("orgs.orgModelsDesc")}</p>
                {CAPABILITIES.map((capability) => (
                  <ModelProviderPanel
                    key={capability}
                    capability={capability}
                    orgId={selectedOrg.id}
                    credentials={orgCredentials(selectedOrg.id).filter(
                      (cred) => (cred.capability ?? "chat") === capability,
                    )}
                    defaultOpen={false}
                  />
                ))}
              </div>
            ) : null}

            {tab === "mcp" ? (
              <Card className="min-w-0 p-3.5 sm:p-5">
                <h3 className="text-base font-semibold text-text">{t("orgs.sharedMcp")}</h3>
                <p className="mt-1 mb-4 text-xs leading-relaxed text-muted">
                  {t("orgs.sharedMcpDesc")}
                </p>
                <McpServerSection scope={selectedOrg.id} orgId={selectedOrg.id} />
              </Card>
            ) : null}

            {tab === "channels" ? <OrgChannels org={selectedOrg} /> : null}
          </>
        )}
      </div>

      <OrgModals
        createOpen={createOpen}
        joinOpen={joinOpen}
        renameOpen={renameOpen}
        deleteOpen={deleteOpen}
        busy={modalBusy}
        error={modalError}
        onClose={closeModals}
        createName={createName}
        setCreateName={setCreateName}
        onCreate={() => void handleCreate()}
        joinCode={joinCode}
        setJoinCode={setJoinCode}
        onJoin={() => void handleJoin()}
        renameName={renameName}
        setRenameName={setRenameName}
        onRename={() => void handleRename()}
        selectedOrg={selectedOrg}
        onDelete={() => void handleDelete()}
      />
    </div>
  );
}
