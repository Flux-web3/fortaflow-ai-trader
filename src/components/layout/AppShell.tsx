import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Bell, Bot } from "lucide-react";
import { AppSidebar } from "./AppSidebar";
import { MobileTabBar } from "./MobileTabBar";
import { FortaFlowMark } from "@/components/brand/FortaFlowLogo";
import { ThemeToggleButton } from "@/components/theme/ThemeToggle";
import { useAuth } from "@/lib/auth/AuthProvider";
import { cn } from "@/lib/utils";

export function AppShell({
  title,
  action,
  session = "London Session",
  children,
  className,
}: {
  title: string;
  action?: ReactNode;
  session?: string;
  children: ReactNode;
  className?: string;
}) {
  const { user } = useAuth();

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      <div className="flex min-h-screen flex-col lg:ml-[280px]">
        <header className="sticky top-0 z-40 grid h-16 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-outline-variant bg-surface px-4 md:px-6">
          {/* AppSidebar carries the brand and is `lg:flex`, so below that breakpoint this
              is the app's only mark. Mark alone and not the sidebar's lockup: the wordmark
              would land immediately left of the page title, two pieces of display type
              competing inside one already-tight column, and the title is the thing the
              user came to this screen for. min-w-0 because wrapping the h1 makes this div
              the grid item, and a grid item with visible overflow takes a content-based
              minimum size — without it the title's `truncate` stops truncating. */}
          <div className="flex min-w-0 items-center gap-3">
            <FortaFlowMark className="h-9 w-9 lg:hidden" />
            <h1 className="truncate font-display text-lg font-bold text-primary md:text-xl">
              {title}
            </h1>
          </div>
          <div className="flex shrink-0 items-center gap-2 md:gap-4">
            <span className="hidden items-center gap-2 rounded-full border border-outline-variant bg-surface-container px-3 py-1.5 text-[13px] text-on-surface md:flex">
              <span className="h-2 w-2 rounded-full bg-secondary" />
              {session}
            </span>
            <Link
              to="/alerts"
              className="text-on-surface-variant transition-colors hover:text-primary"
              aria-label="Alerts"
            >
              <Bell className="h-5 w-5" />
            </Link>
            <Link
              to="/copilot"
              className="text-secondary transition-colors hover:text-primary"
              aria-label="AI trading coach"
            >
              <Bot className="h-5 w-5" />
            </Link>
            <ThemeToggleButton />
            {action}
            <Link
              to="/settings"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-outline-variant bg-surface-container text-[11px] font-bold text-primary"
              aria-label="Profile and settings"
            >
              {user?.initials ?? "AM"}
            </Link>
          </div>
        </header>
        <main className={cn("flex-1 p-4 pb-24 md:p-6 lg:pb-6", className)}>{children}</main>
      </div>
      <MobileTabBar />
    </div>
  );
}
