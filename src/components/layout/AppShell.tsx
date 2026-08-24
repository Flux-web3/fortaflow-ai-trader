import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Bell, Bot } from "lucide-react";
import { AppSidebar } from "./AppSidebar";
import { MobileTabBar } from "./MobileTabBar";
import { FortaFlowMark } from "@/components/brand/FortaFlowLogo";
import { ThemeToggleButton } from "@/components/theme/ThemeToggle";
import { useAuth } from "@/lib/auth/AuthProvider";
import { cn } from "@/lib/utils";

/**
 * The chrome every signed-in route renders inside: rail, header, content, mobile tabs.
 *
 * WHAT USED TO BE IN THE HEADER AND WHY IT IS GONE
 * A pill reading "London Session" behind a green status dot, defaulted in this
 * component's own signature and never passed by any of the 25 routes that render it.
 * So it said "London Session" at 03:00 in Tokyo, on a Sunday, to a trader who only
 * trades crypto — and the green dot claimed a live feed behind it. Nothing in this app
 * tracks a trading session; the dot was decoration wearing the costume of telemetry,
 * which is the one thing an analytical product cannot afford in its own chrome. It is
 * removed rather than corrected because the honest version — a clock-derived session
 * label — is a different feature, and it belongs where a trader would act on it rather
 * than in a corner of every screen.
 *
 * The active-account switcher is the header's real answer to "what am I looking at",
 * and it lives on the dashboard next to the figures it changes.
 */
export function AppShell({
  title,
  action,
  children,
  className,
}: {
  title: string;
  action?: ReactNode;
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
          <div className="flex shrink-0 items-center gap-1 md:gap-2">
            <Link
              to="/alerts"
              className="flex h-9 w-9 items-center justify-center rounded-md text-on-surface-variant transition-colors hover:text-primary focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              aria-label="Alerts"
            >
              <Bell className="h-5 w-5" />
            </Link>
            <Link
              to="/copilot"
              className="flex h-9 w-9 items-center justify-center rounded-md text-secondary transition-colors hover:text-primary focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
              aria-label="AI trading coach"
            >
              <Bot className="h-5 w-5" />
            </Link>
            {/* h-9 w-9 on all three, and not the bare 20x20 icons this row used to be.
                WCAG 2.2 SC 2.5.8 puts the minimum target at 24x24 CSS px; a 20px svg
                with no padding is below it in both dimensions, and these are the
                controls most likely to be pressed on a phone. The icons are unchanged
                — only the hit area grew. */}
            <ThemeToggleButton className="flex h-9 w-9 items-center justify-center" />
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
