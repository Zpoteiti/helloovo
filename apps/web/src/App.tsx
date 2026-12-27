import type { ReactNode } from "react";
import { BrowserRouter, Link, Navigate, Outlet, Route, Routes, useLocation } from "react-router";
import { RefreshCw } from "lucide-react";
import { AuthProvider, useAuth } from "./lib/auth";
import { useI18n } from "./lib/i18n";
import { Layout } from "./components/Layout";
import { OvOLogo } from "./components/Logo";
import { Button, Spinner } from "./components/ui";
import { AuthPage } from "./pages/AuthPage";
import { SetupPage } from "./pages/SetupPage";
import { ChatPage } from "./pages/ChatPage";
import { DevicesPage } from "./pages/DevicesPage";
import { WorkspacePage } from "./pages/WorkspacePage";
import { AutomationsPage } from "./pages/AutomationsPage";
import { McpPage } from "./pages/McpPage";
import { OrganizationsPage } from "./pages/OrganizationsPage";
import { UsagePage } from "./pages/UsagePage";
import { SettingsPage } from "./pages/SettingsPage";
import { BindChannelPage } from "./pages/BindChannelPage";
import { DesktopAuthorizePage } from "./pages/DesktopAuthorizePage";
import { PrivacyPage, TermsPage } from "./pages/LegalPages";

function FullScreenLoading() {
  const { t } = useI18n();
  return (
    <div className="flex min-h-screen flex-col items-center justify-center gap-3 bg-bg text-muted">
      <OvOLogo size={48} />
      <span className="flex items-center gap-2 text-xs">
        <Spinner className="h-3.5 w-3.5" />
        {t("common.loading")}
      </span>
    </div>
  );
}

function AuthGate({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const location = useLocation();
  const { me, isLoading, isUnauthorized, error, refetch } = useAuth();
  if (isLoading) return <FullScreenLoading />;
  if (isUnauthorized) {
    const returnTo = `${location.pathname}${location.search}`;
    const shouldPreserve = returnTo.startsWith("/c/");
    const target = shouldPreserve
      ? `/auth?next=${encodeURIComponent(returnTo)}`
      : "/auth";
    return <Navigate to={target} replace />;
  }
  if (!me) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-bg px-4">
        <div className="w-full max-w-sm rounded-2xl border border-border bg-surface p-6 text-center shadow-xl">
          <OvOLogo size={44} className="mx-auto" />
          <p className="mt-4 text-sm font-medium text-text">{t("common.error")}</p>
          <p className="mt-1 text-xs leading-relaxed text-muted">
            {error instanceof Error ? error.message : t("common.networkError")}
          </p>
          <div className="mt-4 flex items-center justify-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void refetch()}>
              <RefreshCw className="h-3.5 w-3.5" />
              {t("common.retry")}
            </Button>
            <Link to="/auth">
              <Button variant="ghost" size="sm">
                {t("auth.login")}
              </Button>
            </Link>
          </div>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

function ProtectedLayout() {
  return (
    <AuthGate>
      <Layout>
        <Outlet />
      </Layout>
    </AuthGate>
  );
}

function NotFoundPage() {
  const { t } = useI18n();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-4 text-center">
      <OvOLogo size={48} />
      <p className="text-sm font-medium text-text">404</p>
      <Link to="/" className="text-xs font-medium text-accent hover:underline">
        {t("legal.backHome")}
      </Link>
    </div>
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
          <Route
            path="/setup"
            element={
              <AuthGate>
                <SetupPage />
              </AuthGate>
            }
          />
          <Route element={<ProtectedLayout />}>
            <Route path="/" element={<ChatPage />} />
            <Route path="/c/:conversationId" element={<ChatPage />} />
            <Route path="/devices" element={<DevicesPage />} />
            <Route path="/workspace" element={<WorkspacePage />} />
            <Route path="/automations" element={<AutomationsPage />} />
            <Route path="/mcp" element={<McpPage />} />
            <Route path="/organizations" element={<OrganizationsPage />} />
            <Route path="/usage" element={<UsagePage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/bind" element={<BindChannelPage />} />
            <Route path="*" element={<NotFoundPage />} />
          </Route>
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
