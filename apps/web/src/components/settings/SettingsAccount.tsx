import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import {
  LogOut,
  ShieldCheck,
  Trash2,
  UserRound,
} from "lucide-react";
import { api, errorText } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useI18n } from "../../lib/i18n";
import {
  Avatar,
  Button,
  Card,
  CopyButton,
  Field,
  InlineAlert,
  Input,
  Modal,
  Spinner,
} from "../ui";
import { PushNotificationsCard } from "./PushNotificationsCard";


export function SettingsAccount() {
  const { t } = useI18n();
  const { me, setMe, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [name, setName] = useState(me?.user?.name ?? "");
  const [savingName, setSavingName] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  useEffect(() => {
    setName(me?.user?.name ?? "");
  }, [me?.user?.name]);

  const saveName = async () => {
    setSavingName(true);
    setProfileError(null);
    setProfileNotice(null);
    try {
      const updated = await api.patchMe({ name: name.trim() });
      if (me) {
        setMe({
          ...me,
          ...updated,
          user: updated?.user ?? { ...me.user, name: name.trim() },
        });
      }
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      setProfileNotice(t("settings.nameSaved"));
      window.setTimeout(() => setProfileNotice(null), 2500);
    } catch (err) {
      setProfileError(errorText(err, t("common.error")));
    } finally {
      setSavingName(false);
    }
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await logout();
    } finally {
      setSigningOut(false);
      setSignOutOpen(false);
      navigate("/auth", { replace: true });
    }
  };

  const userEmail = me?.user?.email ?? "";
  const emailMatches =
    Boolean(userEmail) &&
    confirmEmail.trim().toLowerCase() === userEmail.trim().toLowerCase();

  const handleDeleteAccount = async () => {
    if (!emailMatches) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await api.deleteMe(confirmEmail.trim());
      setDeleteOpen(false);
      queryClient.clear();
      setMe(undefined);
      navigate("/auth", { replace: true });
    } catch (err) {
      setDeleteError(errorText(err, t("common.error")));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-xs leading-relaxed text-muted">{t("settings.accountDesc")}</p>

      <Card className="p-5">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
            <UserRound className="h-4 w-4" />
          </span>
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold text-text">{t("settings.profile")}</h3>
            <div className="mt-3 flex items-center gap-3">
              <Avatar name={me?.user?.name} email={me?.user?.email} size="lg" />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-text">
                  {me?.user?.name || me?.user?.email || "—"}
                </p>
                <p className="truncate text-xs text-muted">{me?.user?.email || "—"}</p>
              </div>
            </div>
          </div>
        </div>

        {profileNotice ? (
          <div className="mt-3">
            <InlineAlert tone="success">{profileNotice}</InlineAlert>
          </div>
        ) : null}
        {profileError ? (
          <div className="mt-3">
            <InlineAlert tone="error">{profileError}</InlineAlert>
          </div>
        ) : null}

        <div className="mt-4 grid gap-3 sm:grid-cols-2">
          <Field label={t("settings.displayName")}>
            <div className="flex items-center gap-2">
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t("auth.namePlaceholder")}
              />
              <Button
                variant="primary"
                size="md"
                onClick={() => void saveName()}
                disabled={savingName}
              >
                {savingName ? <Spinner className="h-3.5 w-3.5" /> : null}
                {t("settings.saveName")}
              </Button>
            </div>
          </Field>
          <Field label={t("settings.emailReadonly")}>
            <Input value={me?.user?.email ?? ""} readOnly disabled />
          </Field>
        </div>

        {me?.serverFingerprint ? (
          <div className="mt-4 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-surface2/40 px-3 py-2">
            <ShieldCheck className="h-4 w-4 shrink-0 text-accent" />
            <span className="text-[11px] font-medium text-muted">{t("settings.fingerprint")}</span>
            <code className="min-w-0 flex-1 truncate font-mono text-[11px] text-faint">
              {me.serverFingerprint}
            </code>
            <CopyButton text={me.serverFingerprint} />
          </div>
        ) : null}

        <div className="mt-5 flex flex-wrap items-center gap-2 border-t border-border pt-4">
          <Button variant="danger" size="sm" onClick={() => setSignOutOpen(true)}>
            <LogOut className="h-3.5 w-3.5" />
            {t("settings.signOut")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-danger hover:bg-danger/10 hover:text-danger"
            onClick={() => {
              setConfirmEmail("");
              setDeleteError(null);
              setDeleteOpen(true);
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            {t("settings.deleteAccount")}
          </Button>
        </div>
      </Card>

      <PushNotificationsCard />

      <Modal
        open={signOutOpen}
        onClose={() => !signingOut && setSignOutOpen(false)}
        title={t("settings.signOut")}
        description={t("settings.signOutConfirm")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setSignOutOpen(false)} disabled={signingOut}>
              {t("common.cancel")}
            </Button>
            <Button variant="danger" onClick={() => void handleSignOut()} disabled={signingOut}>
              {signingOut ? <Spinner className="h-3.5 w-3.5" /> : <LogOut className="h-3.5 w-3.5" />}
              {t("settings.signOut")}
            </Button>
          </>
        }
      />

      <Modal
        open={deleteOpen}
        onClose={() => !deleting && setDeleteOpen(false)}
        title={t("settings.deleteAccount")}
        description={t("settings.deleteAccountDesc")}
        footer={
          <>
            <Button variant="ghost" onClick={() => setDeleteOpen(false)} disabled={deleting}>
              {t("common.cancel")}
            </Button>
            <Button
              variant="danger"
              onClick={() => void handleDeleteAccount()}
              disabled={deleting || !emailMatches}
            >
              {deleting ? <Spinner className="h-3.5 w-3.5" /> : <Trash2 className="h-3.5 w-3.5" />}
              {t("settings.deleteAccountAction")}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          {deleteError ? <InlineAlert tone="error">{deleteError}</InlineAlert> : null}
          <Field
            label={t("settings.deleteAccountConfirm", { email: userEmail })}
          >
            <Input
              type="email"
              value={confirmEmail}
              onChange={(event) => setConfirmEmail(event.target.value)}
              placeholder={t("settings.deleteAccountPlaceholder")}
              autoComplete="off"
              onKeyDown={(event) => {
                if (event.key === "Enter" && emailMatches && !deleting) {
                  void handleDeleteAccount();
                }
              }}
            />
          </Field>
        </div>
      </Modal>
    </div>
  );
}
