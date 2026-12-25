import { Trash2 } from "lucide-react";
import { useI18n } from "../../lib/i18n";
import type { Organization } from "../../lib/types";
import { Button, Field, InlineAlert, Input, Modal, Spinner } from "../ui";

export function OrgModals({
  createOpen,
  joinOpen,
  renameOpen,
  deleteOpen,
  busy,
  error,
  onClose,
  createName,
  setCreateName,
  onCreate,
  joinCode,
  setJoinCode,
  onJoin,
  renameName,
  setRenameName,
  onRename,
  selectedOrg,
  onDelete,
}: {
  createOpen: boolean;
  joinOpen: boolean;
  renameOpen: boolean;
  deleteOpen: boolean;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  createName: string;
  setCreateName: (value: string) => void;
  onCreate: () => void;
  joinCode: string;
  setJoinCode: (value: string) => void;
  onJoin: () => void;
  renameName: string;
  setRenameName: (value: string) => void;
  onRename: () => void;
  selectedOrg: Organization | null;
  onDelete: () => void;
}) {
  const { t } = useI18n();

  const cancel = (
    <Button variant="ghost" onClick={onClose} disabled={busy}>
      {t("common.cancel")}
    </Button>
  );

  return (
    <>
      <Modal
        open={createOpen}
        onClose={onClose}
        title={t("orgs.createOrgTitle")}
        footer={
          <>
            {cancel}
            <Button variant="primary" onClick={onCreate} disabled={busy}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("orgs.create")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={t("orgs.orgName")}>
            <Input
              value={createName}
              onChange={(event) => setCreateName(event.target.value)}
              placeholder={t("orgs.orgNamePlaceholder")}
              autoFocus
            />
          </Field>
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </div>
      </Modal>

      <Modal
        open={joinOpen}
        onClose={onClose}
        title={t("orgs.joinOrgTitle")}
        description={t("orgs.joinDesc")}
        footer={
          <>
            {cancel}
            <Button variant="primary" onClick={onJoin} disabled={busy}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("orgs.join")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={t("orgs.inviteCode")}>
            <Input
              value={joinCode}
              onChange={(event) => setJoinCode(event.target.value)}
              placeholder={t("orgs.invitePlaceholder")}
              autoFocus
            />
          </Field>
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </div>
      </Modal>

      <Modal
        open={renameOpen}
        onClose={onClose}
        title={t("orgs.renameOrg")}
        footer={
          <>
            {cancel}
            <Button variant="primary" onClick={onRename} disabled={busy}>
              {busy ? <Spinner className="h-3.5 w-3.5" /> : null}
              {t("common.save")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <Field label={t("orgs.orgName")}>
            <Input
              value={renameName}
              onChange={(event) => setRenameName(event.target.value)}
              autoFocus
            />
          </Field>
          {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
        </div>
      </Modal>

      <Modal
        open={deleteOpen}
        onClose={onClose}
        title={t("orgs.deleteOrg")}
        description={t("orgs.deleteOrgDesc")}
        footer={
          <>
            {cancel}
            <Button variant="danger" onClick={onDelete} disabled={busy}>
              {busy ? (
                <Spinner className="h-3.5 w-3.5" />
              ) : (
                <Trash2 className="h-3.5 w-3.5" />
              )}
              {t("orgs.deleteOrg")}
            </Button>
          </>
        }
      >
        {selectedOrg ? (
          <p className="text-sm text-muted">
            {t("orgs.deleteOrgConfirm")}{" "}
            <span className="font-medium text-text">{selectedOrg.name}</span>
          </p>
        ) : null}
        {error ? (
          <div className="mt-3">
            <InlineAlert tone="error">{error}</InlineAlert>
          </div>
        ) : null}
      </Modal>
    </>
  );
}
