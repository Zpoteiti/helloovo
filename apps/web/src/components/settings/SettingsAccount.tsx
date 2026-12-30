import { isEnter } from "../../lib/keyboard";
import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  Camera,
  LogOut,
  ShieldAlert,
  Trash2,
} from "lucide-react";
import { api, errorText } from "../../lib/api";
import { clearClientSession, useAuth } from "../../lib/auth";
import { useI18n } from "../../lib/i18n";
import {
  Avatar,
  Button,
  Card,
  Field,
  InlineAlert,
  Input,
  Modal,
  Spinner,
  Switch,
} from "../ui";
import { AccountPasswordCard } from "./AccountPasswordCard";
import { PushNotificationsCard } from "./PushNotificationsCard";


export function SettingsAccount() {
  const { t } = useI18n();
  const { me, setMe, logout } = useAuth();
  const queryClient = useQueryClient();

  const [name, setName] = useState(me?.user?.name ?? "");
  const [savingName, setSavingName] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [confirmEmail, setConfirmEmail] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [telemetrySaving, setTelemetrySaving] = useState(false);
  const [telemetryNotice, setTelemetryNotice] = useState<string | null>(null);
  const [telemetryError, setTelemetryError] = useState<string | null>(null);

  const toggleTelemetry = async (next: boolean) => {
    setTelemetrySaving(true);
    setTelemetryError(null);
    setTelemetryNotice(null);
    try {
      const updated = await api.patchMe({ telemetryOptIn: next });
      if (me) {
        setMe({
          ...me,
          ...updated,
          telemetryOptIn: next,
        });
      }
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      setTelemetryNotice(t("settings.telemetrySaved"));
      window.setTimeout(() => setTelemetryNotice(null), 2500);
    } catch (err) {
      setTelemetryError(errorText(err, t("common.error")));
    } finally {
      setTelemetrySaving(false);
    }
  };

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

  const mutateAvatar = async (
    action: () => Promise<string | null>,
    resetInput = false,
  ) => {
    setUploadingAvatar(true);
    setProfileError(null);
    setProfileNotice(null);
    try {
      const nextImage = await action();
      if (me) {
        setMe({ ...me, user: { ...me.user, image: nextImage } });
      }
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      setProfileNotice(t("settings.avatarUpdated"));
      window.setTimeout(() => setProfileNotice(null), 2500);
    } catch (err) {
      setProfileError(errorText(err, t("common.error")));
    } finally {
      setUploadingAvatar(false);
      if (resetInput && avatarInputRef.current) avatarInputRef.current.value = "";
    }
  };

  const handleAvatarSelected = async (file: File | undefined) => {
    if (!file) return;
    await mutateAvatar(async () => (await api.uploadAvatar(file)).image, true);
  };

  const handleRemoveAvatar = async () => {
    await mutateAvatar(async () => {
      await api.deleteAvatar();
      return null;
    });
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    try {
      await logout();
    } finally {
      setSigningOut(false);
      setSignOutOpen(false);
      window.location.replace("/auth");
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
      await clearClientSession(queryClient);
      window.location.replace("/auth");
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
        <h3 className="text-sm font-semibold text-text">{t("settings.profile")}</h3>
        <div className="mt-3 flex flex-wrap items-center gap-4">
          <button
            type="button"
            onClick={() => avatarInputRef.current?.click()}
            disabled={uploadingAvatar}
            title={t("settings.changeAvatar")}
            className="group relative shrink-0 cursor-pointer rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
          >
            <Avatar
              src={me?.user?.image}
              name={me?.user?.name}
              email={me?.user?.email}
              size="lg"
            />
            <span className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 text-white opacity-0 transition-opacity group-hover:opacity-100">
              {uploadingAvatar ? (
                <Spinner className="h-4 w-4" />
              ) : (
                <Camera className="h-4 w-4" />
              )}
            </span>
          </button>
          <input
            ref={avatarInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            onChange={(event) => void handleAvatarSelected(event.target.files?.[0])}
          />
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium text-text">
              {me?.user?.name || me?.user?.email || "—"}
            </p>
            <p className="truncate text-xs text-muted">{me?.user?.email || "—"}</p>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => avatarInputRef.current?.click()}
                disabled={uploadingAvatar}
              >
                {uploadingAvatar ? (
                  <Spinner className="h-3.5 w-3.5" />
                ) : (
                  <Camera className="h-3.5 w-3.5" />
                )}
                {t("settings.changeAvatar")}
              </Button>
              {me?.user?.image ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => void handleRemoveAvatar()}
                  disabled={uploadingAvatar}
                >
                  {t("settings.removeAvatar")}
                </Button>
              ) : null}
              <span className="text-[11px] text-faint">{t("settings.avatarHint")}</span>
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
                className="shrink-0 whitespace-nowrap"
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

      <AccountPasswordCard />

      <Card className="p-5">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0 space-y-1">
            <div className="flex items-center gap-2">
              <ShieldAlert className="h-4 w-4 shrink-0 text-warning" />
              <h3 className="text-sm font-semibold text-text">
                {t("settings.telemetryTitle")}
              </h3>
            </div>
            <p className="text-xs leading-relaxed text-muted">
              {t("settings.telemetryDesc")}
            </p>
          </div>
          <Switch
            checked={Boolean(me?.telemetryOptIn)}
            onChange={(next) => void toggleTelemetry(next)}
            disabled={telemetrySaving}
            label={t("settings.telemetryToggleLabel")}
          />
        </div>
        {telemetryNotice ? (
          <div className="mt-3">
            <InlineAlert tone="success">{telemetryNotice}</InlineAlert>
          </div>
        ) : null}
        {telemetryError ? (
          <div className="mt-3">
            <InlineAlert tone="error">{telemetryError}</InlineAlert>
          </div>
        ) : null}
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
                if (isEnter(event) && emailMatches && !deleting) {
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
