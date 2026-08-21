import { Link, useRouterState } from "@tanstack/react-router";
import {
  Bell,
  BookOpen,
  Bot,
  CircleHelp,
  History,
  LayoutDashboard,
  LineChart,
  Network,
  Plug,
  Settings,
  UserRound,
} from "lucide-react";
import { FortaFlowMark, FortaFlowWordmark } from "@/components/brand/FortaFlowLogo";
import { cn } from "@/lib/utils";

export const primaryNav = [
  { to: "/dashboard", label: "Overview", icon: LayoutDashboard },
  { to: "/journal", label: "Journal", icon: BookOpen },
  { to: "/strategies", label: "Strategies", icon: Network },
  { to: "/backtests", label: "Backtests", icon: History },
  { to: "/alerts", label: "Alerts", icon: Bell },
  { to: "/analytics", label: "Analytics", icon: LineChart },
  // Last because it is set up once and then forgotten, unlike everything above it.
  // Not in MobileTabBar for the same reason — those five slots are for daily use;
  // the way in on a phone is through Settings.
  { to: "/accounts", label: "Accounts", icon: Plug },
] as const;

export function AppSidebar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    <nav className="fixed left-0 top-0 z-50 hidden h-full w-[280px] flex-col border-r border-outline-variant bg-surface-container-low py-5 lg:flex">
      <div className="mb-8 px-4">
        <Link to="/dashboard" className="flex items-center gap-3">
          <FortaFlowMark className="h-9 w-9" />
          <span className="min-w-0">
            <FortaFlowWordmark className="block text-xl" />
            <span className="block text-[13px] text-on-surface-variant">Trading Intelligence</span>
          </span>
        </Link>
      </div>

      <div className="flex flex-1 flex-col gap-1 px-2">
        {primaryNav.map(({ to, label, icon: Icon }) => {
          const active = pathname === to || pathname.startsWith(`${to}/`);
          return (
            <Link
              key={to}
              to={to}
              className={cn(
                "flex items-center gap-3 rounded-lg px-4 py-2 text-sm transition-colors",
                active
                  ? "border-r-2 border-primary bg-surface-container-high font-semibold text-primary"
                  : "text-on-surface-variant hover:bg-surface-container-high hover:text-on-surface",
              )}
            >
              <Icon className="h-[18px] w-[18px] shrink-0" />
              <span className="truncate">{label}</span>
            </Link>
          );
        })}

        <Link
          to="/copilot"
          className={cn(
            "mt-4 flex items-center gap-3 border-t border-outline-variant px-4 pb-2 pt-5 text-sm transition-colors",
            pathname.startsWith("/copilot")
              ? "font-semibold text-primary"
              : "text-on-surface-variant hover:text-on-surface",
          )}
        >
          <Bot className="h-[18px] w-[18px] shrink-0 text-secondary" />
          <span className="truncate">AI Copilot</span>
        </Link>
      </div>

      <div className="mt-auto flex flex-col gap-1 border-t border-outline-variant px-2 pt-2">
        {[
          { to: "/settings", label: "Settings", icon: Settings },
          { to: "/settings", label: "Help", icon: CircleHelp },
          { to: "/settings", label: "Profile", icon: UserRound },
        ].map(({ to, label, icon: Icon }) => (
          <Link
            key={label}
            to={to}
            className="flex items-center gap-3 rounded-lg px-4 py-2 text-sm text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface"
          >
            <Icon className="h-[18px] w-[18px] shrink-0" />
            <span className="truncate">{label}</span>
          </Link>
        ))}
      </div>
    </nav>
  );
}
