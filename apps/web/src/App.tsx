import { lazy, Suspense, useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api } from "./lib/api";
import { conversationList } from "./lib/conversations";
import { BrowserRouter, Link, Navigate, Route, Routes, useLocation } from "react-router";
import { RefreshCw } from "lucide-react";
import { AuthProvider, useAuth } from "./lib/auth";
import { useI18n } from "./lib/i18n";
import { OvOLogo } from "./components/Logo";
import { Button, Spinner } from "./components/ui";
import { AuthPage } from "./pages/AuthPage";
import { DesktopAuthorizePage } from "./pages/DesktopAuthorizePage";
import { PrivacyPage, TermsPage } from "./pages/LegalPages";

// Load the signed-in shell only after authentication. Route-specific code stays lazy.
const ProtectedRoutes = lazy(() =>
  import("./ProtectedRoutes").catch((error: unknown) => {
    console.error("Failed to load signed-in pages", error);
    return { default: () => <LoadError retry={() => window.location.reload()} /> };
  }),
);

function FullScreenLoading() {
  const { t } = useI18n();
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-bg text-muted">
      <OvOLogo size={48} />
      <span className="flex items-center gap-2 text-xs">
        <Spinner className="h-3.5 w-3.5" />
        {t("common.loading")}
      </span>
    </div>
  );
}

function LoadError({ error, retry, showLogin }: {
  error?: unknown;
  retry: () => void;
  showLogin?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg px-4">
      <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 text-center shadow-xl">
        <OvOLogo size={44} className="mx-auto" />
        <p className="mt-4 text-sm font-medium text-text">{t("common.error")}</p>
        <p className="mt-1 text-xs leading-relaxed text-muted">
          {error instanceof Error ? error.message : t("common.networkError")}
        </p>
        <div className="mt-4 flex items-center justify-center gap-2">
          <Button variant="secondary" size="sm" onClick={retry}>
            <RefreshCw className="h-3.5 w-3.5" />
            {t("common.retry")}
          </Button>
          {showLogin && (
            <Link to="/auth">
              <Button variant="ghost" size="sm">
                {t("auth.login")}
              </Button>
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}

function AuthGate() {
  const location = useLocation();
  const { me, isLoading, isUnauthorized, error, refetch } = useAuth();
  const client = useQueryClient();
  const needsLayout = Boolean(me) && location.pathname !== "/setup";
  // Start the sidebar request while the signed-in JavaScript is downloading.
  useEffect(() => {
    if (needsLayout) void client.prefetchQuery(conversationList);
  }, [client, needsLayout]);
  const userId = me?.user.id;
  useEffect(() => {
    if (!userId) return;
    // One explicit, idempotent provisioning request per sign-in. Browsing
    // files and constructing an Agent prompt never install or upgrade tools.
    void client.fetchQuery({
      queryKey: ["builtinSetup", userId], queryFn: api.initializeSkills, staleTime: Infinity, retry: 1,
    }).then(async result => {
      if (result.changed) await Promise.all(["skills", "files", "computer"].map(
        key => client.invalidateQueries({ queryKey: [key] }),
      ));
    }).catch(error => console.warn("[skills] provisioning failed", error));
  }, [client, userId]);
  if (isLoading) return <FullScreenLoading />;
  if (isUnauthorized) {
    const returnTo = `${location.pathname}${location.search}`;
    const target = returnTo.startsWith("/c/")
      ? `/auth?next=${encodeURIComponent(returnTo)}`
      : "/auth";
    return <Navigate to={target} replace />;
  }
  if (!me) return <LoadError error={error} retry={() => void refetch()} showLogin />;
  return (
    <Suspense fallback={<FullScreenLoading />}>
      <ProtectedRoutes />
    </Suspense>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/auth" element={<AuthPage />} />
          <Route path="/desktop-auth" element={<DesktopAuthorizePage />} />
          <Route path="/privacy" element={<PrivacyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="*" element={<AuthGate />} />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
