import { useState } from "react";
import { Link, Navigate, useLocation } from "react-router";
import { ExternalLink, ShieldCheck } from "lucide-react";
import { api, ApiError } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useI18n } from "../lib/i18n";
import { OvOLogo } from "../components/Logo";
import { Button, InlineAlert, Spinner } from "../components/ui";

const CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const STATE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export function DesktopAuthorizePage() {
  const { lang } = useI18n();
  const { me, isLoading, isUnauthorized } = useAuth();
  const location = useLocation();
  const params = new URLSearchParams(location.search);
  const challenge = params.get("challenge") ?? "";
  const state = params.get("state") ?? "";
  const validParams = CHALLENGE_RE.test(challenge) && STATE_RE.test(state);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [redirectUrl, setRedirectUrl] = useState<string | null>(null);

  if (isLoading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg text-muted">
        <Spinner className="h-5 w-5" />
      </div>
    );
  }

  if (isUnauthorized || !me) {
    const next = encodeURIComponent(`/desktop-auth${location.search}`);
    return <Navigate to={`/auth?tab=login&next=${next}`} replace />;
  }

  const host = typeof window !== "undefined" ? window.location.host : "helloovo";

  const handleAuthorize = async () => {
    setError(null);
    setBusy(true);
    try {
      const res = await api.authorizeDesktop({ codeChallenge: challenge, state });
      let parsed: URL;
      try {
        parsed = new URL(res.redirectUrl);
      } catch {
        throw new Error(
          lang === "zh" ? "桌面端回调地址无效" : "Invalid desktop redirect URL",
        );
      }
      if (parsed.protocol !== "helloovo:") {
        throw new Error(
          lang === "zh"
            ? "拒绝跳转到非 helloovo:// 协议地址"
            : "Refused redirect to unexpected protocol",
        );
      }
      setRedirectUrl(parsed.toString());
      window.location.assign(parsed.toString());
    } catch (err) {
      setError(
        err instanceof ApiError
          ? err.message
          : err instanceof Error
            ? err.message
            : "Authorization failed",
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-bg px-4">
      <div className="w-full max-w-md rounded-2xl border border-border bg-surface p-7 shadow-2xl shadow-black/40">
        <div className="flex items-center gap-3">
          <OvOLogo size={40} />
          <div>
            <h1 className="text-base font-semibold text-text">
              {lang === "zh" ? "授权 helloovo 桌面端" : "Authorize helloovo Desktop"}
            </h1>
            <p className="text-xs text-muted">{host}</p>
          </div>
        </div>

        {!validParams ? (
          <div className="mt-5 space-y-4">
            <InlineAlert tone="error">
              {lang === "zh"
                ? "授权参数无效，请从 helloovo 桌面端重新发起浏览器登录。"
                : "Invalid authorization parameters. Start browser sign-in again from helloovo Desktop."}
            </InlineAlert>
            <Link to="/">
              <Button variant="secondary" className="w-full">
                {lang === "zh" ? "返回首页" : "Back to home"}
              </Button>
            </Link>
          </div>
        ) : redirectUrl ? (
          <div className="mt-5 space-y-4">
            <InlineAlert tone="success">
              {lang === "zh"
                ? "已发送到 helloovo 桌面端，你可以关闭此标签页。"
                : "Authorization sent to helloovo Desktop. You can close this tab."}
            </InlineAlert>
            <a href={redirectUrl} className="block">
              <Button variant="primary" className="w-full">
                <ExternalLink className="h-4 w-4" />
                {lang === "zh" ? "重新打开 helloovo 桌面端" : "Open helloovo Desktop"}
              </Button>
            </a>
          </div>
        ) : (
          <div className="mt-5 space-y-4">
            <div className="rounded-xl border border-border bg-surface2/60 p-3.5 text-xs text-muted">
              <div className="flex items-center gap-2 text-text">
                <ShieldCheck className="h-4 w-4 shrink-0 text-accent" />
                <span className="font-medium">{me.user.email || me.user.name || "helloovo"}</span>
              </div>
              <p className="mt-2 leading-relaxed">
                {lang === "zh"
                  ? "这会让你的 helloovo 桌面端登录当前账号并自动配对本机。授权码 90 秒后过期且仅限发起请求的桌面端使用一次。"
                  : "This signs your helloovo Desktop app into this account and pairs your machine. The one-time PKCE code expires in 90 seconds and can only be redeemed by the desktop app that started this request."}
              </p>
            </div>
            {error ? <InlineAlert tone="error">{error}</InlineAlert> : null}
            <div className="flex gap-2.5">
              <Link to="/" className="flex-1">
                <Button variant="secondary" className="w-full">
                  {lang === "zh" ? "取消" : "Cancel"}
                </Button>
              </Link>
              <Button
                variant="primary"
                className="flex-1"
                onClick={() => void handleAuthorize()}
                disabled={busy}
              >
                {busy ? <Spinner className="h-4 w-4" /> : null}
                {lang === "zh" ? "授权并打开桌面端" : "Authorize & Open"}
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
