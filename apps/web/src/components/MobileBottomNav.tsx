import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { NavLink, useLocation, useNavigate } from "react-router";
import {
  BarChart3,
  Building2,
  Clock,
  FolderOpen,
  Globe,
  LogOut,
  MessageSquare,
  Monitor,
  Moon,
  MoreHorizontal,
  Plug,
  Settings,
  Sun,
  X,
} from "lucide-react";
import { useAuth } from "../lib/auth";
import { useI18n } from "../lib/i18n";
import { useTheme } from "../lib/theme";
import { cn } from "./ui";

export function MobileBottomNav({ unreadAutomations = 0 }: { unreadAutomations?: number }) {
  const { t, lang, setLang } = useI18n();
  const { theme, toggleTheme } = useTheme();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const location = useLocation();
  const [moreOpen, setMoreOpen] = useState(false);
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);

  const isChatActive = location.pathname === "/" || location.pathname.startsWith("/c/");
  const isMoreRoute = ["/automations", "/mcp", "/organizations", "/usage", "/settings"].some(
    (prefix) => location.pathname === prefix || location.pathname.startsWith(`${prefix}/`),
  );

  useEffect(() => {
    setMoreOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    if (!moreOpen) return;
    closeBtnRef.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [moreOpen]);

  const tabClass = (active: boolean) =>
    cn(
      "relative flex min-h-12 flex-1 flex-col items-center justify-center gap-0.5 rounded-xl px-1 py-1 text-[11px] leading-tight font-medium transition-colors",
      active ? "bg-accent-soft text-accent" : "text-muted hover:text-text",
    );

  const moreItems = [
    {
      to: "/automations",
      icon: Clock,
      label: t("nav.automations"),
      dot: unreadAutomations > 0,
    },
    { to: "/mcp", icon: Plug, label: t("nav.mcp") },
    { to: "/organizations", icon: Building2, label: t("nav.organizations") },
    { to: "/usage", icon: BarChart3, label: t("nav.usage") },
    { to: "/settings", icon: Settings, label: t("settings.title") },
  ];

  return (
    <>
      <nav
        aria-label="Mobile navigation"
        className="ovo-mobile-tabbar fixed inset-x-0 bottom-0 z-40 items-center justify-around gap-1 border-t border-border bg-surface/92 px-2 pt-1.5 backdrop-blur-xl"
      >
        <NavLink
          to="/"
          className={() => tabClass(isChatActive)}
          aria-current={isChatActive ? "page" : undefined}
        >
          <MessageSquare className="h-[19px] w-[19px]" />
          <span className="truncate">{t("chat.capChat")}</span>
        </NavLink>

        <NavLink
          to="/workspace"
          className={({ isActive }) => tabClass(isActive)}
        >
          <FolderOpen className="h-[19px] w-[19px]" />
          <span className="truncate">{t("nav.workspace")}</span>
        </NavLink>

        <NavLink
          to="/devices"
          className={({ isActive }) => tabClass(isActive)}
        >
          <Monitor className="h-[19px] w-[19px]" />
          <span className="truncate">{t("nav.devices")}</span>
        </NavLink>

        <button
          type="button"
          onClick={() => setMoreOpen((prev) => !prev)}
          aria-expanded={moreOpen}
          aria-haspopup="dialog"
          className={cn(tabClass(moreOpen || isMoreRoute), "cursor-pointer")}
        >
          <MoreHorizontal className="h-[19px] w-[19px]" />
          <span className="truncate">
            {lang === "zh"
              ? t("workspace.moreActions").slice(0, 2)
              : t("workspace.moreActions").split(" ")[0]}
          </span>
          {unreadAutomations > 0 ? (
            <span className="absolute top-2 right-[28%] h-1.5 w-1.5 rounded-full bg-emerald-400" />
          ) : null}
        </button>
      </nav>

      {moreOpen
        ? createPortal(
            <div className="fixed inset-0 z-[70] flex items-end sm:hidden">
              <div
                className="absolute inset-0 bg-black/55 backdrop-blur-[2px]"
                onClick={() => setMoreOpen(false)}
                aria-hidden="true"
              />
              <div
                role="dialog"
                aria-modal="true"
                aria-label={t("settings.title")}
                className="animate-fade-up relative w-full rounded-t-2xl border-t border-border bg-surface px-3 pt-2 pb-[calc(1rem+env(safe-area-inset-bottom))] shadow-2xl shadow-black/50"
              >
                <div className="mx-auto mb-2 h-1 w-9 rounded-full bg-border-strong" />
                <div className="mb-1 flex items-center justify-between px-2">
                  <span className="text-xs font-semibold tracking-wider text-faint uppercase">
                    {t("nav.platform")}
                  </span>
                  <button
                    ref={closeBtnRef}
                    type="button"
                    onClick={() => setMoreOpen(false)}
                    aria-label={t("common.close")}
                    className="flex h-8 w-8 cursor-pointer items-center justify-center rounded-lg text-muted hover:bg-surface2 hover:text-text"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>

                <div className="divide-y divide-border/70">
                  <div className="space-y-0.5 pb-2">
                    {moreItems.map((item) => {
                      const Icon = item.icon;
                      const active =
                        location.pathname === item.to ||
                        location.pathname.startsWith(`${item.to}/`);
                      return (
                        <button
                          key={item.to}
                          type="button"
                          onClick={() => {
                            setMoreOpen(false);
                            navigate(item.to);
                          }}
                          className={cn(
                            "flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium transition-colors",
                            active
                              ? "bg-accent-soft text-accent"
                              : "text-text hover:bg-surface2",
                          )}
                        >
                          <Icon className="h-4 w-4 shrink-0 text-muted" />
                          <span className="min-w-0 flex-1 truncate">{item.label}</span>
                          {item.dot ? (
                            <span className="h-2 w-2 rounded-full bg-emerald-400" />
                          ) : null}
                        </button>
                      );
                    })}
                  </div>

                  <div className="grid grid-cols-2 gap-2 py-3">
                    <button
                      type="button"
                      onClick={toggleTheme}
                      className="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-border bg-surface2 px-3 text-xs font-medium text-text transition-colors hover:border-border-strong"
                    >
                      {theme === "dark" ? (
                        <Sun className="h-4 w-4 text-accent" />
                      ) : (
                        <Moon className="h-4 w-4 text-accent" />
                      )}
                      <span className="truncate">
                        {theme === "dark" ? t("settings.themeLight") : t("settings.themeDark")}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setLang(lang === "en" ? "zh" : "en")}
                      className="flex min-h-11 cursor-pointer items-center justify-center gap-2 rounded-xl border border-border bg-surface2 px-3 text-xs font-medium text-text transition-colors hover:border-border-strong"
                    >
                      <Globe className="h-4 w-4 text-accent" />
                      <span className="truncate">
                        {lang === "en" ? t("settings.languageZh") : t("settings.languageEn")}
                      </span>
                    </button>
                  </div>

                  <div className="pt-2">
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        void logout();
                      }}
                      className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-xl px-3 py-2 text-left text-sm font-medium text-danger transition-colors hover:bg-danger/10"
                    >
                      <LogOut className="h-4 w-4 shrink-0" />
                      <span>{t("settings.signOut")}</span>
                    </button>
                  </div>
                </div>
              </div>
            </div>,
            document.body,
          )
        : null}
    </>
  );
}
