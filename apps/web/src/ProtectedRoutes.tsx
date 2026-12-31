import { lazy, Suspense, type ComponentType } from "react";
import { Link, Outlet, Route, Routes } from "react-router";
import { useI18n } from "./lib/i18n";
import { Layout } from "./components/Layout";
import { OvOLogo } from "./components/Logo";
import { Button, Spinner } from "./components/ui";

function RetryPage() {
  const { t } = useI18n();
  return <div className="grid h-full place-items-center">
    <Button variant="secondary" onClick={() => window.location.reload()}>{t("common.retry")}</Button>
  </div>;
}

function page(load: () => Promise<ComponentType>) {
  return lazy(async () => {
    try {
      return { default: await load() };
    } catch (error) {
      console.error("Failed to load the requested page", error);
      return { default: RetryPage };
    }
  });
}

const ChatPage = page(() => import("./pages/ChatPage").then(m => m.ChatPage));
const WorkspacePage = page(() => import("./pages/WorkspacePage").then(m => m.WorkspacePage));
const SettingsPage = page(() => import("./pages/SettingsPage").then(m => m.SettingsPage));
const SetupPage = page(() => import("./pages/SetupPage").then(m => m.SetupPage));
const DevicesPage = page(() => import("./pages/DevicesPage").then(m => m.DevicesPage));
const AutomationsPage = page(() => import("./pages/AutomationsPage").then(m => m.AutomationsPage));
const McpPage = page(() => import("./pages/McpPage").then(m => m.McpPage));
const OrganizationsPage = page(() => import("./pages/OrganizationsPage").then(m => m.OrganizationsPage));
const UsagePage = page(() => import("./pages/UsagePage").then(m => m.UsagePage));
const BindChannelPage = page(() => import("./pages/BindChannelPage").then(m => m.BindChannelPage));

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

export default function ProtectedRoutes() {
  return (
    <Routes>
      <Route path="/setup" element={<SetupPage />} />
      <Route
        element={
          <Layout>
            <Suspense fallback={<div className="grid h-full place-items-center"><Spinner /></div>}>
              <Outlet />
            </Suspense>
          </Layout>
        }
      >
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
  );
}
