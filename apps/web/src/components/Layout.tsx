import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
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
  Menu,
  MessageCircle,
  MessagesSquare,
  Monitor,
  Plug,
  Settings,
  X,
} from "lucide-react";
import { api } from "../lib/api";
import { useAuth } from "../lib/auth";
import { useIsMobile } from "../lib/hooks";
import { useI18n } from "../lib/i18n";
import { BrowserDraftContext, useBrowserDraft } from "../lib/browserDraft";
import { useDesktopAutoPair } from "../lib/useDesktopAutoPair";
import type { Conversation } from "../lib/types";
import { OvOLogo } from "./Logo";
import { MobileBottomNav } from "./MobileBottomNav";
import { Avatar, cn } from "./ui";

const SIDEBAR_STORAGE = "ovo:sidebar-collapsed";

interface MobileMenuContextValue {
  isMobile: boolean;
  drawerOpen: boolean;
  openMobileDrawer: () => void;
}

const MobileMenuContext = createContext<MobileMenuContextValue>({
  isMobile: false,
  drawerOpen: false,
  openMobileDrawer: () => undefined,
});

export function useMobileMenu(): MobileMenuContextValue {
  return useContext(MobileMenuContext);
}

function useIsShortLandscape(): boolean {
  const [matches, setMatches] = useState(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia("(max-height: 500px)").matches;
  });

  useEffect(() => {
    const media = window.matchMedia("(max-height: 500px)");
    const handler = (event: MediaQueryListEvent) => setMatches(event.matches);
    setMatches(media.matches);
    media.addEventListener("change", handler);
    return () => media.removeEventListener("change", handler);
  }, []);

  return matches;
}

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
  const openChat = useCallback(() => { void navigate("/"); }, [navigate]);
  const browserDraft = useBrowserDraft(openChat);
  const isMobile = useIsMobile(640);
  const isShortLandscape = useIsShortLandscape();
  const isTablet = useIsMobile(1024) && !isMobile;
  const [storedCollapsed, setStoredCollapsed] = useState(() => {
    try {
      return localStorage.getItem(SIDEBAR_STORAGE) === "1";
    } catch {
      return false;
    }
  });
  const [tabletExpanded, setTabletExpanded] = useState(false);
  const collapsed = isMobile ? false : isTablet ? !tabletExpanded : storedCollapsed;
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
    if (isTablet) {
      setTabletExpanded((prev) => !prev);
      return;
    }
    const next = !storedCollapsed;
    setStoredCollapsed(next);
    try {
      localStorage.setItem(SIDEBAR_STORAGE, next ? "1" : "0");
    } catch {
      // Ignore storage failures.
    }
  };

  const userName = me?.user?.name || me?.user?.email || "OvO";
  const drawerRef = useRef<HTMLDialogElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const sheetRef = useRef<HTMLElement | null>(null);
  const drawerEnteredRef = useRef(false);
  const [drawerOpen, setDrawerOpen] = useState(false);

  const openMobileDrawer = useCallback(async () => {
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    if (!drawer || !scroller) return;
    drawerEnteredRef.current = false;
    if (!drawer.open) {
      drawer.showModal();
    }
    if (!CSS.supports("scroll-initial-target", "nearest")) {
      scroller.scrollTo({ left: scroller.offsetWidth, behavior: "instant" as ScrollBehavior });
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    }
    scroller.scrollTo({ left: 0, behavior: "auto" });
  }, []);

  const closeMobileDrawer = useCallback(() => {
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    if (!drawer?.open || !scroller) return;
    scroller.scrollTo({ left: scroller.offsetWidth, behavior: "auto" });
  }, []);

  // Keep IntersectionObserver as single source of truth for drawer open/closed state.
  useEffect(() => {
    if (!isMobile) {
      if (drawerRef.current?.open) {
        drawerRef.current.close();
      }
      drawerEnteredRef.current = false;
      setDrawerOpen(false);
      return;
    }
    const drawer = drawerRef.current;
    const scroller = scrollerRef.current;
    const sheet = sheetRef.current;
    if (!drawer || !scroller || !sheet) return;

    const visibleThreshold = 1 / Math.max(window.innerWidth, 1);
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries.at(-1);
        if (!entry) return;
        if (entry.intersectionRatio >= visibleThreshold) {
          drawerEnteredRef.current = true;
        }
        if (drawerEnteredRef.current && entry.intersectionRatio < visibleThreshold && drawer.open) {
          drawerEnteredRef.current = false;
          drawer.close();
          setDrawerOpen(false);
        } else if (entry.intersectionRatio === 1) {
          setDrawerOpen(true);
        }
      },
      { root: drawer, threshold: [visibleThreshold, 1] },
    );
    observer.observe(sheet);

    let onScroll: (() => void) | undefined;
    if (!CSS.supports("animation-timeline: scroll()")) {
      onScroll = () => {
        const w = Math.max(sheet.offsetWidth, 1);
        const ratio = Math.max(0, Math.min(1, 1 - scroller.scrollLeft / w));
        drawer.style.setProperty("--drawer-backdrop", String(ratio));
      };
      scroller.addEventListener("scroll", onScroll, { passive: true });
    }
    return () => {
      observer.disconnect();
      if (onScroll) scroller.removeEventListener("scroll", onScroll);
    };
  }, [isMobile]);

  // Close drawer automatically after navigating to another route.
  useEffect(() => {
    if (isMobile && drawerRef.current?.open) {
      closeMobileDrawer();
    }
  }, [location.pathname, isMobile, closeMobileDrawer]);

  // Track soft-keyboard focus on composer textarea as a reliable fallback to CSS :has().
  useEffect(() => {
    let rafId = 0;
    const updateFocus = () => {
      const active = document.activeElement;
      const inComposer =
        active instanceof HTMLTextAreaElement && Boolean(active.closest("[data-ovo-composer]"));
      document.documentElement.dataset.composerFocused = inComposer ? "true" : "false";
    };
    const onFocusOut = () => {
      cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(updateFocus);
    };
    document.addEventListener("focusin", updateFocus);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      cancelAnimationFrame(rafId);
      document.removeEventListener("focusin", updateFocus);
      document.removeEventListener("focusout", onFocusOut);
      delete document.documentElement.dataset.composerFocused;
    };
  }, []);

  const isChatRoute = location.pathname === "/" || location.pathname.startsWith("/c/");

  const hasCobrowser =
    typeof window !== "undefined" &&
    typeof (
      window as unknown as {
        ovoDesktop?: { cobrowserToggle?: () => Promise<unknown> };
      }
    ).ovoDesktop?.cobrowserToggle === "function";

  const renderSidebarBody = (isCollapsed: boolean, onClose?: () => void) => {
    // Portrait mobile keeps top-level page nav in the bottom 4-tab bar / More sheet.
    const compactMobileDrawer = Boolean(onClose) && !isShortLandscape;
    return (
    <>
      <div className="flex h-16 w-full shrink-0 items-center justify-between">
        <button
          type="button"
          onClick={() => {
            navigate("/");
            onClose?.();
          }}
          title="helloovo"
          className={cn(
            "flex h-16 flex-1 cursor-pointer items-center transition-colors hover:bg-surface2/40",
            isCollapsed ? "justify-center px-0" : "gap-3 px-4",
          )}
        >
          <OvOLogo size={32} />
          {!isCollapsed ? (
            <span className="text-[17px] font-semibold tracking-tight text-text whitespace-nowrap">
              helloovo
            </span>
          ) : null}
        </button>
        {onClose ? (
          <button
            type="button"
            autoFocus
            onClick={onClose}
            aria-label={t("nav.collapse")}
            className="mr-3 flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted transition-colors hover:bg-surface2 hover:text-text"
          >
            <X className="h-5 w-5" />
          </button>
        ) : null}
      </div>

      {!onClose && !isMobile ? (
        <button
          type="button"
          onClick={toggleCollapsed}
          aria-label={isCollapsed ? t("nav.expand") : t("nav.collapse")}
          title={isCollapsed ? t("nav.expand") : t("nav.collapse")}
          className="absolute top-[76px] right-[-12px] z-50 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-border bg-surface text-muted shadow-sm transition-colors hover:border-border-strong hover:text-text"
        >
          {isCollapsed ? (
            <ChevronRight className="h-3.5 w-3.5" />
          ) : (
            <ChevronLeft className="h-3.5 w-3.5" />
          )}
        </button>
      ) : null}

      <nav className="no-scrollbar min-h-0 flex-1 overflow-x-hidden overflow-y-auto py-2">
        {!compactMobileDrawer ? (
          <>
            <SectionLabel label={t("nav.daily")} collapsed={isCollapsed} />
            <div className="space-y-0.5">
              <NavItem
                to="/devices"
                icon={<Monitor />}
                label={t("nav.devices")}
                collapsed={isCollapsed}
              />
              <NavItem
                to="/workspace"
                icon={<FolderOpen />}
                label={t("nav.workspace")}
                collapsed={isCollapsed}
              />
              <NavItem
                to="/automations"
                icon={<Clock />}
                label={t("nav.automations")}
                collapsed={isCollapsed}
                dot={unreadAutomations > 0}
              />
            </div>

            <div className="mt-4">
              <SectionLabel label={t("nav.platform")} collapsed={isCollapsed} />
              <div className="space-y-0.5">
                <NavItem
                  to="/mcp"
                  icon={<Plug />}
                  label={t("nav.mcp")}
                  collapsed={isCollapsed}
                />
                <NavItem
                  to="/organizations"
                  icon={<Building2 />}
                  label={t("nav.organizations")}
                  collapsed={isCollapsed}
                />
                <NavItem
                  to="/usage"
                  icon={<BarChart3 />}
                  label={t("nav.usage")}
                  collapsed={isCollapsed}
                />
              </div>
            </div>
          </>
        ) : null}

        <div
          className={cn(
            "space-y-0.5",
            !compactMobileDrawer && "mt-4 border-t border-border/70 pt-3",
          )}
        >
          <CollapsibleList
            icon={<MessagesSquare />}
            label={t("nav.channelMessages")}
            open={channelsOpen}
            onToggle={() => setChannelsOpen((prev) => !prev)}
            collapsed={isCollapsed}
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
            collapsed={isCollapsed}
            onRequestExpand={() => setStoredCollapsed(false)}
            emptyLabel={t("nav.noSideQuests")}
            items={sideQuests}
            fallback={t("nav.btwHint")}
            hint={t("nav.btwHint")}
          />
        </div>
        {activeConversationId && isCollapsed ? (
          <span className="sr-only">{activeConversationId}</span>
        ) : null}
      </nav>

      {hasCobrowser ? (
        <div className="shrink-0 border-t border-border/70 px-2 py-2">
          <button
            type="button"
            data-ovo-cobrowser-trigger="1"
            title={isCollapsed ? t("nav.browser") : undefined}
            onClick={() => {
              onClose?.();
              void (
                window as unknown as {
                  ovoDesktop: { cobrowserToggle: () => Promise<unknown> };
                }
              ).ovoDesktop.cobrowserToggle();
            }}
            className={cn(
              "flex h-9 w-full cursor-pointer items-center rounded-lg border border-accent/30 bg-accent/10 text-xs font-medium text-accent transition-colors hover:bg-accent/15",
              isCollapsed ? "justify-center px-0" : "gap-2.5 px-2.5",
            )}
          >
            <Globe className="h-4 w-4 shrink-0" />
            {!isCollapsed ? <span className="truncate">{t("nav.browser")}</span> : null}
          </button>
        </div>
      ) : null}

      {!compactMobileDrawer ? (
        <button
          type="button"
          onClick={() => {
            navigate("/settings");
            onClose?.();
          }}
          title={isCollapsed ? userName : undefined}
          className={cn(
            "flex h-14 w-full shrink-0 cursor-pointer items-center border-t border-border text-left transition-colors hover:bg-surface2/60",
            isCollapsed ? "justify-center px-0" : "gap-3 px-4",
          )}
        >
          <Avatar src={me?.user?.image} name={me?.user?.name} email={me?.user?.email} size="md" />
          {!isCollapsed ? (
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
      ) : null}
    </>
    );
  };

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-bg text-text">
      {!isMobile ? (
        <aside
          className={cn(
            "relative z-40 flex h-dvh shrink-0 flex-col border-r border-border bg-surface/80 backdrop-blur-xl transition-[width] duration-200 ease-out",
            collapsed ? "w-16" : "w-[248px]",
          )}
        >
          {renderSidebarBody(collapsed)}
        </aside>
      ) : (
        <dialog
          ref={drawerRef}
          id="ovo-mobile-drawer"
          aria-label="Navigation menu"
          className="ovo-drawer"
          onClick={(event) => {
            if (sheetRef.current && !sheetRef.current.contains(event.target as Node)) {
              closeMobileDrawer();
            }
          }}
          onCancel={(event) => {
            if (event.cancelable) {
              event.preventDefault();
              closeMobileDrawer();
            }
          }}
        >
          <div ref={scrollerRef} className="ovo-drawer-scroller">
            <aside ref={sheetRef} className="ovo-drawer-sheet">
              {renderSidebarBody(false, closeMobileDrawer)}
            </aside>
          </div>
        </dialog>
      )}

      <div className="flex h-dvh min-w-0 flex-1 flex-col overflow-hidden">
        {isMobile && !isChatRoute ? (
          <div className="flex min-h-11 shrink-0 items-center gap-2 border-b border-border bg-surface/85 px-2.5 pt-[max(0.25rem,env(safe-area-inset-top))] pb-1 backdrop-blur-xl">
            <button
              type="button"
              onClick={() => void openMobileDrawer()}
              aria-label={t("nav.expand")}
              aria-expanded={drawerOpen}
              aria-controls="ovo-mobile-drawer"
              className="flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-lg text-text transition-colors hover:bg-surface2"
            >
              <Menu className="h-5 w-5" />
            </button>
            <button
              type="button"
              onClick={() => navigate("/")}
              className="flex min-w-0 cursor-pointer items-center gap-2"
            >
              <OvOLogo size={20} />
              <span className="truncate text-[14px] font-semibold tracking-tight text-text">
                helloovo
              </span>
            </button>
          </div>
        ) : null}
        <MobileMenuContext.Provider
          value={{ isMobile, drawerOpen, openMobileDrawer: () => void openMobileDrawer() }}
        >
          <BrowserDraftContext.Provider value={browserDraft}>
            <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{children}</main>
          </BrowserDraftContext.Provider>
        </MobileMenuContext.Provider>
      </div>
      {isMobile ? <MobileBottomNav unreadAutomations={unreadAutomations} /> : null}
    </div>
  );
}
