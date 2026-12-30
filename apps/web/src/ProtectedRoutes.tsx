import { Link, Outlet, Route, Routes } from "react-router";
import { useI18n } from "./lib/i18n";
import { Layout } from "./components/Layout";
import { OvOLogo } from "./components/Logo";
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
            <Outlet />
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
