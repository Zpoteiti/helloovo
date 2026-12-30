import { isEnter } from "../../lib/keyboard";
import { useI18n } from "../../lib/i18n";
import { Button, Field, Input, Modal, Spinner } from "../ui";

export function WorkspaceNewModal({
  open,
  name,
  onNameChange,
  onClose,
  onCreate,
  creating,
}: {
  open: boolean;
  name: string;
  onNameChange: (value: string) => void;
  onClose: () => void;
  onCreate: () => void;
  creating: boolean;
}) {
  const { t } = useI18n();
  return (
    <Modal
      open={open}
      onClose={() => !creating && onClose()}
      title={t("workspace.newWorkspace")}
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={creating}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            onClick={onCreate}
            disabled={creating || !name.trim()}
          >
            {creating ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("workspace.create")}
          </Button>
        </>
      }
    >
      <Field label={t("workspace.workspaceName")}>
        <Input
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
          placeholder={t("workspace.workspaceName")}
          autoFocus
          onKeyDown={(event) => {
            if (isEnter(event) && !creating && name.trim()) onCreate();
          }}
        />
      </Field>
    </Modal>
  );
}
