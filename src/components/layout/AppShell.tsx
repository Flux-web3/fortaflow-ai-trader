import type { ReactNode } from "react";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Bell, Bot, LogOut, Plug, Settings } from "lucide-react";
import { AppSidebar } from "./AppSidebar";
import { MobileTabBar } from "./MobileTabBar";
import { primaryNav } from "./nav";
import { FortaFlowMark } from "@/components/brand/FortaFlowLogo";
import { ThemeToggleButton } from "@/components/theme/ThemeToggle";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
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
 * A global search box was asked for here and is deliberately absent for the same
 * reason: there is no cross-entity search in this app to put behind it. The only
 * search that exists is the strategy library's own filter, on that page. An input
 * that looks like it searches everything and searches nothing is the London Session
 * pill again in a different costume. When a search service exists, it goes here.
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
  const { user, signOut } = useAuth();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  /*
   * The section this page hangs off, when it is not the section's own index.
   *
   * Derived from the nav table rather than passed in, because otherwise all 25
   * routes would need to declare their own parent and the ones that forgot would
   * be silently wrong. A crumb only appears when the first path segment resolves
   * to a real nav destination *and* we are somewhere below it — so `/backtests`
   * gets nothing, `/backtests/compare` gets a link back to the run history, and a
   * route outside the nav table gets nothing rather than a guess.
   */
  const parent = primaryNav.find(
    (item) => pathname.startsWith(`${item.to}/`) && pathname !== item.to,
  );

  return (
    <div className="min-h-screen bg-background">
      <AppSidebar />
      {/* Steps with AppSidebar's own three widths — 0 / 64px / 240px. If one
          changes, so must the other. */}
      <div className="flex min-h-screen flex-col md:ml-16 lg:ml-60">
        {/* h-14 rather than h-16: 8px off every screen's vertical budget, which is
            a whole table row back above the fold, and the tallest thing in here is
            a 36px control. */}
        <header className="sticky top-0 z-40 grid h-14 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 border-b border-outline-variant bg-surface/85 px-4 backdrop-blur-md supports-[not(backdrop-filter:blur(0))]:bg-surface md:px-6">
          {/* AppSidebar carries the brand and starts at md, so below that breakpoint
              this is the app's only mark. Mark alone and not the sidebar's lockup: the
              wordmark would land immediately left of the page title, two pieces of
              display type competing inside one already-tight column, and the title is
              the thing the user came to this screen for. min-w-0 because wrapping the
              h1 makes this div the grid item, and a grid item with visible overflow
              takes a content-based minimum size — without it the title's `truncate`
              stops truncating. */}
          <div className="flex min-w-0 items-center gap-2.5">
            <FortaFlowMark className="h-8 w-8 md:hidden" />
            {parent ? (
              /* Hidden on a phone, where 375px cannot spend a third of the header
                 on where you came from — the tab bar and the back gesture cover it
                 there. */
              <Link
                to={parent.to}
                className="hidden shrink-0 items-center gap-2 text-[13px] text-on-surface-variant transition-colors hover:text-on-surface sm:flex"
              >
                {parent.label}
                <span aria-hidden="true" className="text-outline">
                  /
                </span>
              </Link>
            ) : null}
            <h1 className="truncate font-display text-base font-semibold text-on-surface md:text-lg">
              {title}
            </h1>
          </div>
          <div className="flex shrink-0 items-center gap-1 md:gap-2">
            <Link
              to="/alerts"
              className="flex h-9 w-9 items-center justify-center rounded-md text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              aria-label="Alerts"
            >
              <Bell className="h-[18px] w-[18px]" />
            </Link>
            <Link
              to="/copilot"
              className="flex h-9 w-9 items-center justify-center rounded-md text-on-surface-variant transition-colors hover:bg-surface-container-high hover:text-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              aria-label="AI trading coach"
            >
              <Bot className="h-[18px] w-[18px]" />
            </Link>
            {/* h-9 w-9 on all three, and not the bare icons this row used to be.
                WCAG 2.2 SC 2.5.8 puts the minimum target at 24x24 CSS px; an 18-20px
                svg with no padding is below it in both dimensions, and these are the
                controls most likely to be pressed on a phone. The icons carry no
                colour of their own any more — a tinted bell and a green bot in the
                chrome of a research terminal is decoration competing with the data.
                Below `sm` the theme toggle steps aside so a page's own actions fit
                at 375px; the theme choice is still in Settings. The bell stays: it
                is how Alerts is reached on a phone (see `mobileTabNav`). */}
            <ThemeToggleButton className="hidden h-9 w-9 items-center justify-center sm:flex" />
            {action}
            <DropdownMenu>
              <DropdownMenuTrigger
                aria-label="Account menu"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-outline-variant bg-surface-container text-[11px] font-bold text-on-surface transition-colors hover:bg-surface-container-high focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                {user?.initials ?? "—"}
              </DropdownMenuTrigger>
              {/* Three items, all of them real destinations. The initials used to be
                  a bare link to /settings, which meant Accounts and sign-out were
                  reachable only by going through it first. */}
              <DropdownMenuContent align="end" className="w-56">
                <DropdownMenuLabel className="flex flex-col gap-0.5">
                  <span className="truncate text-[13px] font-semibold text-on-surface">
                    {user?.name ?? "Signed in"}
                  </span>
                  {user?.email ? (
                    <span className="truncate text-[12px] font-normal text-on-surface-variant">
                      {user.email}
                    </span>
                  ) : null}
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link to="/settings">
                    <Settings className="h-4 w-4" /> Settings
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuItem asChild>
                  <Link to="/accounts">
                    <Plug className="h-4 w-4" /> Connected accounts
                  </Link>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onSelect={() => {
                    void (async () => {
                      await signOut();
                      await navigate({ to: "/", replace: true });
                    })();
                  }}
                >
                  <LogOut className="h-4 w-4" /> Sign out
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        {/*
          `pb-24` clears the fixed MobileTabBar and is only needed below md, where
          the bar exists. It is not repeated in the md padding for a reason worth
          knowing: `md:p-6` is a shorthand and lands later in the stylesheet, so it
          overwrites `pb-24` on its own — which is correct now that the bar is
          `md:hidden`, and was a latent bug before, when the bar was visible at md
          with only 24px of clearance behind it.
        */}
        <main id="main-content" className={cn("flex-1 p-4 pb-24 md:p-6", className)}>
          {children}
        </main>
      </div>
      <MobileTabBar />
    </div>
  );
}
