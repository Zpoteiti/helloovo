import { useEffect, useState } from "react";
import { useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  KeyRound,
  LogOut,
  ShieldCheck,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import { api, ApiError } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { formatDate, formatDateTime } from "../../lib/format";
import { useI18n } from "../../lib/i18n";
import type { PersonalAccessToken } from "../../lib/types";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CopyButton,
  Field,
  InlineAlert,
  Input,
  Modal,
  Select,
  Spinner,
} from "../ui";

function errorText(error: unknown, fallback: string): string {
  return error instanceof ApiError || error instanceof Error ? error.message : fallback;
}

export function SettingsAccount() {
  const { t, lang } = useI18n();
  const { me, setMe, logout } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [name, setName] = useState(me?.user?.name ?? "");
  const [savingName, setSavingName] = useState(false);
  const [profileNotice, setProfileNotice] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [signOutOpen, setSignOutOpen] = useState(false);
  const [signingOut, setSigningOut] = useState(false);

  const [patName, setPatName] = useState("");
  const [patExpiry, setPatExpiry] = useState("never");
  const [creatingPat, setCreatingPat] = useState(false);
  const [patError, setPatError] = useState<string | null>(null);
  const [createdKey, setCreatedKey] = useState<string | null>(null);
  const [confirmRevoke, setConfirmRevoke] = useState<string | null>(null);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  useEffect(() => {
    setName(me?.user?.name ?? "");
  }, [me?.user?.name]);

  const tokensQuery = useQuery({
    queryKey: ["tokens"],
    queryFn: api.getTokens,
    retry: false,
  });
  const tokens: PersonalAccessToken[] = tokensQuery.data ?? [];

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

  const createPat = async () => {
    const trimmed = patName.trim();
    if (!trimmed) {
      setPatError(t("auth.fillFields"));
      return;
    }
    setCreatingPat(true);
    setPatError(null);
    setCreatedKey(null);
    try {
      const expiresIn =
        patExpiry === "30"
          ? 30 * 24 * 60 * 60
          : patExpiry === "90"
            ? 90 * 24 * 60 * 60
            : patExpiry === "365"
              ? 365 * 24 * 60 * 60
              : undefined;
      const res = await api.createToken(trimmed, expiresIn);
      if (res?.key) setCreatedKey(res.key);
      setPatName("");
      await queryClient.invalidateQueries({ queryKey: ["tokens"] });
    } catch (err) {
      setPatError(errorText(err, t("common.error")));
    } finally {
      setCreatingPat(false);
    }
  };

  const revokeToken = async (id: string) => {
    setRevokingId(id);
    setPatError(null);
    try {
      await api.deleteToken(id);
      setConfirmRevoke(null);
      await queryClient.invalidateQueries({ queryKey: ["tokens"] });
    } catch (err) {
      setPatError(errorText(err, t("common.error")));
    } finally {
      setRevokingId(null);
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

        <div className="mt-5 border-t border-border pt-4">
          <Button variant="danger" size="sm" onClick={() => setSignOutOpen(true)}>
            <LogOut className="h-3.5 w-3.5" />
            {t("settings.signOut")}
          </Button>
        </div>
      </Card>

      <Card className="p-5">
        <div className="flex items-start gap-3">
          <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-accent/25 bg-accent/10 text-accent">
            <KeyRound className="h-4 w-4" />
          </span>
          <div>
            <h3 className="text-sm font-semibold text-text">{t("settings.patsTitle")}</h3>
            <p className="mt-0.5 text-xs leading-relaxed text-muted">{t("settings.patsDesc")}</p>
          </div>
        </div>

        {patError ? (
          <div className="mt-3">
            <InlineAlert tone="error">{patError}</InlineAlert>
          </div>
        ) : null}

        {createdKey ? (
          <div className="mt-4 rounded-xl border border-accent/30 bg-accent/5 p-3.5">
            <div className="flex items-start gap-2">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
              <div className="min-w-0 flex-1">
                <p className="text-xs font-semibold text-text">{t("settings.patCreated")}</p>
                <p className="mt-0.5 text-[11px] text-muted">{t("settings.patWarning")}</p>
                <div className="mt-2 flex items-center gap-2 rounded-lg border border-border bg-bg/70 px-2.5 py-2">
                  <span className="text-[10px] text-faint">{t("settings.tokenSecretLabel")}</span>
                  <code className="min-w-0 flex-1 overflow-x-auto font-mono text-[11px] whitespace-nowrap text-accent">
                    {createdKey}
                  </code>
                  <CopyButton text={createdKey} />
                  <button
                    type="button"
                    onClick={() => setCreatedKey(null)}
                    className="cursor-pointer rounded p-1 text-faint hover:text-text"
                    title={t("common.close")}
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            </div>
          </div>
        ) : null}

        <div className="mt-4 grid gap-3 rounded-xl border border-border bg-surface2/40 p-3.5 sm:grid-cols-[1fr_150px_auto] sm:items-end">
          <Field label={t("settings.patName")}>
            <Input
              value={patName}
              onChange={(event) => setPatName(event.target.value)}
              placeholder={t("settings.patNamePlaceholder")}
              onKeyDown={(event) => {
                if (event.key === "Enter") void createPat();
              }}
            />
          </Field>
          <Field label={t("settings.tokenExpiry")}>
            <Select value={patExpiry} onChange={(event) => setPatExpiry(event.target.value)}>
              <option value="never">{t("settings.tokenNever")}</option>
              <option value="30">{t("settings.token30d")}</option>
              <option value="90">{t("settings.token90d")}</option>
              <option value="365">{t("settings.token1y")}</option>
            </Select>
          </Field>
          <Button
            variant="primary"
            onClick={() => void createPat()}
            disabled={creatingPat || !patName.trim()}
          >
            {creatingPat ? <Spinner className="h-3.5 w-3.5" /> : null}
            {t("settings.createPat")}
          </Button>
        </div>

        <div className="mt-4 space-y-2">
          {tokensQuery.isLoading ? (
            <div className="flex items-center gap-2 py-4 text-xs text-muted">
              <Spinner className="h-3.5 w-3.5" />
              {t("common.loading")}
            </div>
          ) : tokens.length === 0 ? (
            <p className="rounded-lg border border-dashed border-border px-3 py-5 text-center text-xs text-muted">
              {t("settings.patsEmpty")}
            </p>
          ) : (
            tokens.map((token) => (
              <div
                key={token.id}
                className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-surface2/40 px-3 py-2.5"
              >
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="truncate text-xs font-medium text-text">
                      {token.name || t("settings.patsTitle")}
                    </span>
                    {token.prefix || token.start ? (
                      <Badge tone="default">
                        <span className="font-mono">{token.prefix || token.start}…</span>
                      </Badge>
                    ) : null}
                  </div>
                  <div className="mt-1 flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-faint">
                    {token.createdAt ? (
                      <span>
                        {t("settings.tokenCreated")}: {formatDate(token.createdAt, null, lang)}
                      </span>
                    ) : null}
                    <span>
                      {t("settings.expires")}:{" "}
                      {token.expiresAt
                        ? formatDate(token.expiresAt, null, lang)
                        : t("settings.tokenNever")}
                    </span>
                    <span>
                      {t("settings.lastUsed")}:{" "}
                      {token.lastUsedAt
                        ? formatDateTime(token.lastUsedAt, null, lang)
                        : t("common.never")}
                    </span>
                  </div>
                </div>
                {confirmRevoke === token.id ? (
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="danger"
                      onClick={() => void revokeToken(token.id)}
                      disabled={revokingId === token.id}
                    >
                      {revokingId === token.id ? (
                        <Spinner className="h-3.5 w-3.5" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      {t("common.confirm")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmRevoke(null)}>
                      {t("common.cancel")}
                    </Button>
                  </div>
                ) : (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => setConfirmRevoke(token.id)}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    {t("settings.revoke")}
                  </Button>
                )}
              </div>
            ))
          )}
          {confirmRevoke ? (
            <p className="text-[11px] text-danger">{t("settings.revokeConfirm")}</p>
          ) : null}
        </div>
      </Card>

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
    </div>
  );
}
