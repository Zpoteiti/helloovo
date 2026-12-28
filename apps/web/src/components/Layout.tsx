import { useState } from "react";
import type { ReactNode } from "react";
import { NavLink, useLocation, useNavigate } from "react-router";
import { useQuery } from "@tanstack/react-query";
import {
  BarChart3,
  Building2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Clock,
  FolderOpen,
  Globe,
  MessageCircle,
  MessagesSquare,
  Monitor,
  Plug,
  Settings,
} from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useIsMobile } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import { useDesktopAutoPair } from "../lib/useDesktopAutoPair";
import type { Conversation } from "../lib/types";
import { OvOLogo } from "./Logo";
import { Avatar, cn } from "./ui";

const SIDEBAR_STORAGE = "ovo:sidebar-collapsed";

function NavItem({
  to,
  icon,
  label,
  collapsed,
  dot,
  end,
}: {
  to: string;
  icon: ReactNode;
  label: string;
  collapsed: boolean;
  dot?: boolean;
  end?: boolean;
}) {
  return (
    <NavLink
      to={to}
      end={end}
      title={collapsed ? label : undefined}
      className={({ isActive }) =>
        cn(
          "relative mx-2 flex h-10 items-center rounded-lg text-sm font-medium transition-colors",
          collapsed ? "justify-center px-0" : "gap-3 px-2",
          isActive
            ? "bg-accent/10 text-accent"
            : "text-muted hover:bg-surface2 hover:text-text",
        )
      }
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center [&>svg]:h-5 [&>svg]:w-5">
        {icon}
      </span>
      {!collapsed ? <span className="truncate whitespace-nowrap">{label}</span> : null}
      {dot ? (
        <span className="absolute top-2 right-2 h-2 w-2 rounded-full bg-emerald-400 ring-2 ring-surface" />
      ) : null}
    </NavLink>
  );
}

function SectionLabel({ label, collapsed }: { label: string; collapsed: boolean }) {
  return (
    <div className="flex h-7 items-center overflow-hidden px-4 text-[10px] font-semibold tracking-[0.14em] whitespace-nowrap text-faint uppercase">
      {collapsed ? (
        <span className="mx-auto h-1 w-1 rounded-full bg-border-strong" />
      ) : (
        label
      )}
    </div>
  );
}

function ConversationLink({
  conversation,
  fallback,
  collapsed,
}: {
  conversation: Conversation;
  fallback: string;
  collapsed: boolean;
}) {
  const label =
    conversation.title || conversation.channelName || conversation.preview || fallback;
  return (
    <NavLink
      to={`/c/${conversation.id}`}
      title={collapsed ? label : undefined}
      className={({ isActive }) =>
        cn(
          "mx-2 flex h-8 items-center gap-2 rounded-lg px-2 pl-7 text-xs transition-colors",
          isActive ? "bg-accent/10 text-accent" : "text-muted hover:bg-surface2 hover:text-text",
        )
      }
    >
      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-50" />
      <span className="truncate">{label}</span>
      {conversation.unreadCount ? (
        <span className="ml-auto h-1.5 w-1.5 rounded-full bg-emerald-400" />
      ) : null}
    </NavLink>
  );
}

function CollapsibleList({
  icon,
  label,
  open,
  onToggle,
  collapsed,
  onRequestExpand,
  emptyLabel,
  items,
  fallback,
  hint,
}: {
  icon: ReactNode;
  label: string;
  open: boolean;
  onToggle: () => void;
  collapsed: boolean;
  onRequestExpand: () => void;
  emptyLabel: string;
  items: Conversation[];
  fallback: string;
  hint?: string;
}) {
  return (
    <div>
      <button
        type="button"
        title={collapsed ? label : undefined}
        onClick={() => {
          if (collapsed) onRequestExpand();
          else onToggle();
        }}
        className={cn(
          "mx-2 flex h-9 w-[calc(100%_-_1rem)] cursor-pointer items-center rounded-lg text-sm font-medium text-muted transition-colors hover:bg-surface2 hover:text-text",
          collapsed ? "justify-center px-0" : "gap-3 px-2",
        )}
      >
        <span className="flex h-5 w-5 shrink-0 items-center justify-center [&>svg]:h-5 [&>svg]:w-5">
          {icon}
        </span>
        {!collapsed ? (
          <>
            <span className="flex-1 truncate text-left text-[13px] whitespace-nowrap">{label}</span>
            {hint ? <span className="font-mono text-[10px] text-faint">{hint}</span> : null}
            {open ? (
              <ChevronDown className="h-3.5 w-3.5 text-faint" />
            ) : (
              <ChevronRight className="h-3.5 w-3.5 text-faint" />
            )}
          </>
        ) : null}
      </button>
      {!collapsed && open ? (
        <div className="mt-0.5 space-y-0.5 pb-1">
          {items.length === 0 ? (
            <p className="px-4 pl-9 py-1 text-[11px] text-faint">{emptyLabel}</p>
          ) : (
            items.map((item) => (
              <ConversationLink
                key={item.id}
                conversation={item}
                fallback={fallback}
                collapsed={collapsed}
              />
            ))
          )}
        </div>
      ) : null}
    </div>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { me } = useAuth();
  useDesktopAutoPair(Boolean(me));
  const navigate = useNavigate();
  const location = useLocation();
  const isMobile = useIsMobile(768);
  const [storedCollapsed, setStoredCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE) === "1";
    } catch {
      return false;
    }
  });
  const collapsed = storedCollapsed || isMobile;
  const [channelsOpen, setChannelsOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);

  const conversationsQuery = useQuery({
    queryKey: ["conversations"],
    queryFn: api.getConversations,
    staleTime: 15_000,
    retry: false,
  });
  const conversations = conversationsQuery.data;
  const unreadAutomations = conversations?.unreadAutomations ?? 0;
  const channelMirrors = conversations?.channelMirrors ?? [];
  const sideQuests = conversations?.sideQuests ?? [];
  const activeConversationId = location.pathname.startsWith("/c/")
    ? location.pathname.slice(3)
    : null;

  const toggleCollapsed = () => {
    if (isMobile) return;
    const next = !storedCollapsed;
    setStoredCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_STORAGE, next ? "1" : "0");
    } catch {
      // Ignore storage failures.
    }
  };

  const userName = me?.user?.name || me?.user?.email || "OvO";

  return (
    <div className="flex h-screen w-full overflow-hidden bg-bg text-text">
      <aside
        className={cn(
          "relative z-40 flex h-screen shrink-0 flex-col border-r border-border bg-surface/80 backdrop-blur-xl transition-[width] duration-200 ease-out",
          collapsed ? "w-16" : "w-[248px]",
        )}
      >
        <button
          type="button"
          onClick={() => navigate("/")}
          title="helloovo"
          className={cn(
            "flex h-16 w-full shrink-0 cursor-pointer items-center transition-colors hover:bg-surface2/40",
            collapsed ? "justify-center px-0" : "gap-3 px-4",
          )}
        >
          <OvOLogo size={32} />
          {!collapsed ? (
            <span className="text-[17px] font-semibold tracking-tight text-text whitespace-nowrap">
              helloovo
            </span>
          ) : null}
        </button>

        {!isMobile ? (
          <button
            type="button"
            onClick={toggleCollapsed}
            aria-label={collapsed ? t("nav.expand") : t("nav.collapse")}
            title={collapsed ? t("nav.expand") : t("nav.collapse")}
            className="absolute top-[76px] right-[-12px] z-50 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-border bg-surface text-muted shadow-sm transition-colors hover:border-border-strong hover:text-text"
          >
            {collapsed ? (
              <ChevronRight className="h-3.5 w-3.5" />
            ) : (
              <ChevronLeft className="h-3.5 w-3.5" />
            )}
          </button>
        ) : null}

        <nav className="no-scrollbar min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-2">
          <SectionLabel label={t("nav.daily")} collapsed={collapsed} />
          <div className="space-y-0.5">
            <NavItem
              to="/devices"
              icon={<Monitor />}
              label={t("nav.devices")}
              collapsed={collapsed}
            />
            <NavItem
              to="/workspace"
              icon={<FolderOpen />}
              label={t("nav.workspace")}
              collapsed={collapsed}
            />
            <NavItem
              to="/automations"
              icon={<Clock />}
              label={t("nav.automations")}
              collapsed={collapsed}
              dot={unreadAutomations > 0}
            />
          </div>

          <div className="mt-4">
            <SectionLabel label={t("nav.platform")} collapsed={collapsed} />
            <div className="space-y-0.5">
              <NavItem
                to="/mcp"
                icon={<Plug />}
                label={t("nav.mcp")}
                collapsed={collapsed}
              />
              <NavItem
                to="/organizations"
                icon={<Building2 />}
                label={t("nav.organizations")}
                collapsed={collapsed}
              />
              <NavItem
                to="/usage"
                icon={<BarChart3 />}
                label={t("nav.usage")}
                collapsed={collapsed}
              />
            </div>
          </div>

          <div className="mt-4 space-y-0.5 border-t border-border/70 pt-3">
            <CollapsibleList
              icon={<MessagesSquare />}
              label={t("nav.channelMessages")}
              open={channelsOpen}
              onToggle={() => setChannelsOpen((prev) => !prev)}
              collapsed={collapsed}
              onRequestExpand={() => setStoredCollapsed(false)}
              emptyLabel={t("nav.noChannels")}
              items={channelMirrors}
              fallback={t("nav.channelMessages")}
            />
            <CollapsibleList
              icon={<MessageCircle />}
              label={t("nav.sideQuests")}
              open={sideOpen}
              onToggle={() => setSideOpen((prev) => !prev)}
              collapsed={collapsed}
              onRequestExpand={() => setStoredCollapsed(false)}
              emptyLabel={t("nav.noSideQuests")}
              items={sideQuests}
              fallback={t("nav.btwHint")}
              hint={t("nav.btwHint")}
            />
          </div>
          {activeConversationId && collapsed ? (
            <span className="sr-only">{activeConversationId}</span>
          ) : null}
        </nav>

        {typeof window !== "undefined" &&
        typeof (
          window as unknown as {
            ovoDesktop?: { cobrowserToggle?: () => Promise<unknown> };
          }
        ).ovoDesktop?.cobrowserToggle === "function" ? (
          <div className="shrink-0 border-t border-border/70 px-2 py-2">
            <button
              type="button"
              data-ovo-cobrowser-trigger="1"
              title={collapsed ? t("nav.browser") : undefined}
              onClick={() => {
                void (
                  window as unknown as {
                    ovoDesktop: { cobrowserToggle: () => Promise<unknown> };
                  }
                ).ovoDesktop.cobrowserToggle();
              }}
              className={cn(
                "flex h-9 w-full cursor-pointer items-center rounded-lg border border-accent/30 bg-accent/10 text-xs font-medium text-accent transition-colors hover:bg-accent/15",
                collapsed ? "justify-center px-0" : "gap-2.5 px-2.5",
              )}
            >
              <Globe className="h-4 w-4 shrink-0" />
              {!collapsed ? <span className="truncate">{t("nav.browser")}</span> : null}
            </button>
          </div>
        ) : null}

        <button
          type="button"
          onClick={() => navigate("/settings")}
          title={collapsed ? userName : undefined}
          className={cn(
            "flex h-14 w-full shrink-0 cursor-pointer items-center border-t border-border text-left transition-colors hover:bg-surface2/60",
            collapsed ? "justify-center px-0" : "gap-3 px-4",
          )}
        >
          <Avatar src={me?.user?.image} name={me?.user?.name} email={me?.user?.email} size="md" />
          {!collapsed ? (
            <>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-sm font-medium text-text">{userName}</span>
                <span className="block truncate text-[11px] text-faint">
                  {t("nav.accountTagline")}
                </span>
              </span>
              <Settings className="h-4 w-4 shrink-0 text-faint" />
            </>
          ) : null}
        </button>
      </aside>

      <main className="flex h-screen min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
    </div>
  );
}
