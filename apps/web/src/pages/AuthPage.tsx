import { useEffect, useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ExternalLink, Eye, EyeOff, KeyRound, Mail, ShieldCheck } from "lucide-react";
import { api, errorText } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useI18n } from "../lib/i18n";
import { OvOLogo } from "../components/Logo";
import { TurnstileWidget } from "../components/TurnstileWidget";
import { OAuthButtons, oauthLabel } from "../components/auth/OAuthButtons";
import { AuthFooter } from "../components/auth/AuthFooter";
import { Button, Field, InlineAlert, Input, Spinner } from "../components/ui";

type AuthTab = "login" | "signup" | "verify" | "forgot";


function getDesktopBridge(): {
  startBrowserSignIn?: () => Promise<{ ok?: boolean; error?: string }>;
  showServerAddressDialog?: () => Promise<unknown>;
} | null {
  if (typeof window === "undefined") return null;
  const bridge = (
    window as unknown as {
      ovoDesktop?: {
        startBrowserSignIn?: () => Promise<{ ok?: boolean; error?: string }>;
        showServerAddressDialog?: () => Promise<unknown>;
      };
    }
  ).ovoDesktop;
  return bridge ?? null;
}

function safeNextPath(raw: string | null): string | null {
  if (!raw) return null;
  if (
    !raw.startsWith("/desktop-auth") &&
    !raw.startsWith("/c/") &&
    !raw.startsWith("/api/mcp/oauth/callback")
  ) {
    return null;
  }
  if (raw.startsWith("//") || raw.includes("\\")) return null;
  return raw;
}

export function AuthPage() {
  const { t, lang } = useI18n();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { me, isLoading } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = searchParams.get("tab");
  const [tab, setTab] = useState<AuthTab>(
    initialTab === "signup" || initialTab === "verify" || initialTab === "forgot"
      ? initialTab
      : "login",
  );
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [inviteCode, setInviteCode] = useState("");
  const [otp, setOtp] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [turnstileToken, setTurnstileToken] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const configQuery = useQuery({
    queryKey: ["authConfig"],
    queryFn: api.getAuthConfig,
    staleTime: 60_000,
    retry: false,
  });
  const config = configQuery.data;
  const inviteRequired = Boolean(config?.inviteRequired);
  const turnstileSiteKey = config?.turnstileSiteKey || null;
  const oauthProviders = config?.oauthProviders ?? [];

  const nextPath = safeNextPath(searchParams.get("next"));
  const oauthError = searchParams.get("error");

  useEffect(() => {
    if (oauthError === "unable_to_create_user" && inviteRequired) {
      setTab("signup");
      setError(t("auth.oauthInviteRequired"));
    } else if (oauthError) {
      setError(oauthError);
    }
  }, [oauthError, inviteRequired, t]);

  useEffect(() => {
    if (!isLoading && me && !oauthError) {
      if (nextPath?.startsWith("/api/")) {
        window.location.assign(nextPath);
        return;
      }
      navigate(nextPath ?? (me.needsSetup ? "/setup" : "/"), { replace: true });
    }
  }, [me, isLoading, navigate, nextPath, oauthError]);

  const switchTab = (next: AuthTab) => {
    setTab(next);
    setError(null);
    setNotice(null);
    const params: Record<string, string> = {};
    if (next !== "login") params.tab = next;
    if (nextPath) params.next = nextPath;
    setSearchParams(params, { replace: true });
  };

  const finishLogin = async () => {
    try {
      const nextMe = await api.getMe();
      queryClient.setQueryData(["me"], nextMe);
      if (nextPath?.startsWith("/api/")) {
        window.location.assign(nextPath);
        return;
      }
      navigate(nextPath ?? (nextMe.needsSetup ? "/setup" : "/"), { replace: true });
    } catch {
      await queryClient.invalidateQueries({ queryKey: ["me"] });
      if (nextPath?.startsWith("/api/")) {
        window.location.assign(nextPath);
        return;
      }
      navigate(nextPath ?? "/", { replace: true });
    }
  };

  const handleLogin = async () => {
    setError(null);
    setNotice(null);
    if (!email.trim() || !password) {
      setError(t("auth.fillFields"));
      return;
    }
    setBusy("login");
    try {
      await api.signInEmail(email.trim(), password);
      await finishLogin();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  };

  const handleSignup = async () => {
    setError(null);
    setNotice(null);
    if (!name.trim() || !email.trim() || !password) {
      setError(t("auth.fillFields"));
      return;
    }
    if (password.length < 8) {
      setError(t("auth.passwordTooShort"));
      return;
    }
    if (inviteRequired && !inviteCode.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setBusy("signup");
    try {
      await api.signUpEmail({
        email: email.trim(),
        password,
        name: name.trim(),
        inviteCode: inviteRequired ? inviteCode.trim() : undefined,
        turnstileToken: turnstileToken ?? undefined,
      });
      setNotice(t("auth.signupSuccess"));
      setTab("verify");
      setSearchParams({ tab: "verify" }, { replace: true });
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  };

  const handleVerify = async () => {
    setError(null);
    setNotice(null);
    if (!email.trim() || !otp.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setBusy("verify");
    try {
      await api.verifyEmailOtp(email.trim(), otp.trim());
      setNotice(t("auth.verifySuccess"));
      await finishLogin();
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  };

  const handleResend = async () => {
    setError(null);
    setNotice(null);
    if (!email.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setBusy("resend");
    try {
      await api.sendVerificationOtp(email.trim(), turnstileToken ?? undefined);
      setNotice(t("auth.verifySendSuccess"));
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  };

  const handleForgot = async () => {
    setError(null);
    setNotice(null);
    if (!email.trim()) {
      setError(t("auth.fillFields"));
      return;
    }
    setBusy("forgot");
    try {
      await api.requestPasswordReset(email.trim(), turnstileToken ?? undefined);
      setNotice(t("auth.resetSent"));
    } catch (err) {
      setError(errorText(err, t("common.error")));
    } finally {
      setBusy(null);
    }
  };

  const startDesktopBrowserSignIn = async () => {
    const startBrowserSignIn = getDesktopBridge()?.startBrowserSignIn;
    if (typeof startBrowserSignIn !== "function") return;
    setError(null);
    setNotice(
      lang === "zh"
        ? "已在默认浏览器中打开授权页面，请完成登录并点击授权后返回桌面端。"
        : "Opened your default browser. Sign in and authorize there to return to helloovo Desktop.",
    );
    try {
      const result = await startBrowserSignIn();
      if (result && result.ok === false) {
        setNotice(null);
        setError(
          result.error ||
            (lang === "zh"
              ? "无法打开浏览器授权页面，请重试。"
              : "Could not open browser sign-in. Please try again."),
        );
      }
    } catch (err) {
      setNotice(null);
      setError(errorText(err, t("common.error")));
    }
  };

  const handleOAuth = async (provider: string) => {
    // Inside Electron, cross-origin OAuth redirects drop cookies across processes
    // and can never return a session cookie to the desktop webview. Route through
    // the PKCE browser sign-in flow (helloovo://auth) instead.
    if (typeof getDesktopBridge()?.startBrowserSignIn === "function") {
      await startDesktopBrowserSignIn();
      return;
    }
    setError(null);
    setBusy(`oauth-${provider}`);
    const callbackURL = nextPath
      ? `/auth?next=${encodeURIComponent(nextPath)}`
      : "/auth";
    const errorCallbackURL = nextPath
      ? `/auth?tab=signup&next=${encodeURIComponent(nextPath)}`
      : "/auth?tab=signup";
    const suppliedInvite = inviteRequired ? inviteCode.trim() || undefined : undefined;
    try {
      const res = await api.oauthSignIn(
        provider,
        callbackURL,
        errorCallbackURL,
        suppliedInvite,
      );
      if (res?.url) {
        const parsed = new URL(res.url, window.location.origin);
        if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
          throw new Error("Unsupported OAuth redirect URL");
        }
        window.location.href = parsed.toString();
        return;
      }
      window.location.href = `/api/auth/sign-in/social?provider=${encodeURIComponent(provider)}&callbackURL=${encodeURIComponent(callbackURL)}`;
    } catch (err) {
      setError(errorText(err, t("auth.oauthError", { provider: oauthLabel(provider) })));
      setBusy(null);
    }
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center overflow-hidden bg-bg px-4 py-10 text-text">
      <div className="pointer-events-none absolute -top-40 left-1/2 h-[420px] w-[680px] -translate-x-1/2 rounded-full bg-accent/10 blur-[110px]" />
      <div className="pointer-events-none absolute -bottom-48 right-[-80px] h-[360px] w-[360px] rounded-full bg-accent-strong/10 blur-[100px]" />

      <div className="relative w-full max-w-md">
        <div className="mb-6 flex flex-col items-center text-center">
          <OvOLogo size={52} />
          <h1 className="mt-3 font-serif text-2xl font-medium tracking-tight text-text">
            {t("auth.title")}
          </h1>
          <p className="mt-1.5 max-w-xs text-balance text-sm leading-relaxed text-muted">
            {t("auth.subtitle")}
          </p>
        </div>

        <div className="overflow-hidden rounded-2xl border border-border bg-surface/90 shadow-2xl shadow-black/30 backdrop-blur">
          <div className="space-y-4 p-5 sm:p-6">
            {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
            {notice ? <InlineAlert tone="success">{notice}</InlineAlert> : null}

            {tab === "login" ? (
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy === null) void handleLogin();
                }}
              >
                <Field label={t("auth.emailLabel")}>
                  <Input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      if (error) setError(null);
                    }}
                    placeholder={t("auth.emailPlaceholder")}
                  />
                </Field>
                <Field label={t("auth.password")}>
                  <div className="relative">
                    <Input
                      type={showPassword ? "text" : "password"}
                      autoComplete="current-password"
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value);
                        if (error) setError(null);
                      }}
                      placeholder={t("auth.passwordPlaceholder")}
                      className="pr-9"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-faint hover:text-text"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </Field>
                <div className="flex justify-end">
                  <button
                    type="button"
                    onClick={() => switchTab("forgot")}
                    className="cursor-pointer text-xs text-accent hover:underline"
                  >
                    {t("auth.forgotPasswordLink")}
                  </button>
                </div>
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  disabled={busy !== null}
                >
                  {busy === "login" ? <Spinner className="h-4 w-4" /> : null}
                  {busy === "login" ? t("auth.signingIn") : t("auth.signIn")}
                </Button>
              </form>
            ) : null}

            {tab === "signup" ? (
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy === null) void handleSignup();
                }}
              >
                <Field label={t("auth.name")}>
                  <Input
                    autoComplete="name"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    placeholder={t("auth.namePlaceholder")}
                  />
                </Field>
                <Field label={t("auth.emailLabel")}>
                  <Input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => {
                      setEmail(event.target.value);
                      if (error) setError(null);
                    }}
                    placeholder={t("auth.emailPlaceholder")}
                  />
                </Field>
                <Field label={t("auth.password")} hint={t("auth.passwordPlaceholder")}>
                  <div className="relative">
                    <Input
                      type={showPassword ? "text" : "password"}
                      autoComplete="new-password"
                      value={password}
                      onChange={(event) => {
                        setPassword(event.target.value);
                        if (error) setError(null);
                      }}
                      placeholder={t("auth.passwordPlaceholder")}
                      className="pr-9"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword((prev) => !prev)}
                      aria-label={showPassword ? "Hide password" : "Show password"}
                      className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-faint hover:text-text"
                    >
                      {showPassword ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </button>
                  </div>
                </Field>
                {inviteRequired ? (
                  <Field label={t("auth.inviteCode")} hint={t("auth.inviteRequiredHint")}>
                    <Input
                      value={inviteCode}
                      onChange={(event) => setInviteCode(event.target.value)}
                      placeholder={t("auth.invitePlaceholder")}
                    />
                  </Field>
                ) : null}
                {turnstileSiteKey ? (
                  <TurnstileWidget siteKey={turnstileSiteKey} onToken={setTurnstileToken} />
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  disabled={busy !== null}
                >
                  {busy === "signup" ? <Spinner className="h-4 w-4" /> : null}
                  {busy === "signup" ? t("auth.creating") : t("auth.createAccount")}
                </Button>
              </form>
            ) : null}

            {tab === "verify" ? (
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy === null) void handleVerify();
                }}
              >
                <div className="flex items-start gap-2.5 rounded-lg border border-border bg-surface2/50 px-3 py-2.5">
                  <Mail className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                  <p className="text-xs leading-relaxed text-muted">{t("auth.verifyDesc")}</p>
                </div>
                <Field label={t("auth.emailLabel")}>
                  <Input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder={t("auth.emailPlaceholder")}
                  />
                </Field>
                <Field label={t("auth.code")}>
                  <Input
                    inputMode="numeric"
                    autoComplete="one-time-code"
                    value={otp}
                    onChange={(event) => setOtp(event.target.value)}
                    placeholder={t("auth.codePlaceholder")}
                    className="tracking-[0.2em]"
                  />
                </Field>
                {turnstileSiteKey ? (
                  <TurnstileWidget siteKey={turnstileSiteKey} onToken={setTurnstileToken} />
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  disabled={busy !== null}
                >
                  {busy === "verify" ? <Spinner className="h-4 w-4" /> : null}
                  {busy === "verify" ? t("auth.verifying") : t("auth.verifyBtn")}
                </Button>
                <div className="flex items-center justify-between text-xs">
                  <button
                    type="button"
                    onClick={() => void handleResend()}
                    disabled={busy !== null}
                    className="cursor-pointer text-accent hover:underline disabled:opacity-50"
                  >
                    {busy === "resend" ? t("common.loading") : t("auth.resendCode")}
                  </button>
                  <button
                    type="button"
                    onClick={() => switchTab("login")}
                    className="inline-flex cursor-pointer items-center gap-1 text-muted hover:text-text"
                  >
                    <ArrowLeft className="h-3.5 w-3.5" />
                    {t("auth.backToLogin")}
                  </button>
                </div>
              </form>
            ) : null}

            {tab === "forgot" ? (
              <form
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (busy === null) void handleForgot();
                }}
              >
                <div className="flex items-start gap-2.5 rounded-lg border border-border bg-surface2/50 px-3 py-2.5">
                  <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-accent" />
                  <p className="text-xs leading-relaxed text-muted">{t("auth.forgotDesc")}</p>
                </div>
                <Field label={t("auth.emailLabel")}>
                  <Input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(event) => setEmail(event.target.value)}
                    placeholder={t("auth.emailPlaceholder")}
                  />
                </Field>
                {turnstileSiteKey ? (
                  <TurnstileWidget siteKey={turnstileSiteKey} onToken={setTurnstileToken} />
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="w-full"
                  disabled={busy !== null}
                >
                  {busy === "forgot" ? <Spinner className="h-4 w-4" /> : null}
                  {t("auth.sendReset")}
                </Button>
                <button
                  type="button"
                  onClick={() => switchTab("login")}
                  className="inline-flex cursor-pointer items-center gap-1 text-xs text-muted hover:text-text"
                >
                  <ArrowLeft className="h-3.5 w-3.5" />
                  {t("auth.backToLogin")}
                </button>
              </form>
            ) : null}

            {oauthProviders.length > 0 && (tab === "login" || tab === "signup") ? (
              <OAuthButtons
                providers={oauthProviders}
                busy={busy}
                onOAuth={(provider) => void handleOAuth(provider)}
              />
            ) : null}

            {tab === "login" &&
            typeof getDesktopBridge()?.startBrowserSignIn === "function" ? (
              <Button
                variant="secondary"
                size="md"
                className="w-full"
                disabled={busy !== null}
                onClick={() => void startDesktopBrowserSignIn()}
              >
                <ExternalLink className="h-4 w-4" />
                {lang === "zh" ? "在浏览器中一键登录" : "Sign in with browser"}
              </Button>
            ) : null}

            {turnstileSiteKey && (tab === "login") ? (
              <p className="flex items-center justify-center gap-1.5 text-[11px] text-faint">
                <ShieldCheck className="h-3.5 w-3.5" />
                {t("auth.turnstileHint")}
              </p>
            ) : null}
          </div>
        </div>

        <AuthFooter tab={tab} onSwitch={(next) => switchTab(next)} />
      </div>
      {typeof getDesktopBridge()?.showServerAddressDialog === "function" ? (
        <button
          type="button"
          onClick={() => {
            void getDesktopBridge()?.showServerAddressDialog?.();
          }}
          className="fixed right-6 bottom-5 cursor-pointer text-sm font-medium text-muted underline decoration-border-strong underline-offset-4 transition-colors hover:text-accent hover:decoration-accent"
        >
          {lang === "zh" ? "切换服务器地址" : "Change server address"}
        </button>
      ) : null}
    </div>
  );
}
