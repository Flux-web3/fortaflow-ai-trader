import { Link, useRouterState } from "@tanstack/react-router";
import { Bell, Bot, BookOpen, Home, Network } from "lucide-react";
import { cn } from "@/lib/utils";

const mobileNav = [
  { to: "/dashboard", label: "Home", icon: Home },
  { to: "/journal", label: "Journal", icon: BookOpen },
  { to: "/strategies", label: "Strategies", icon: Network },
  { to: "/alerts", label: "Alerts", icon: Bell },
  { to: "/copilot", label: "AI Chat", icon: Bot },
] as const;

export function MobileTabBar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    <nav className="fixed inset-x-0 bottom-0 z-50 grid grid-cols-5 border-t border-outline-variant bg-surface-container-low pb-[env(safe-area-inset-bottom)] lg:hidden">
      {mobileNav.map(({ to, label, icon: Icon }) => {
        const active = pathname === to || pathname.startsWith(`${to}/`);
        return (
          <Link
            key={to}
            to={to}
            className={cn(
              "flex flex-col items-center gap-1 py-2.5 text-[11px] font-medium transition-colors",
              active ? "text-primary" : "text-on-surface-variant",
            )}
          >
            <Icon className="h-5 w-5" strokeWidth={active ? 2.4 : 1.8} />
            <span className="truncate">{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
