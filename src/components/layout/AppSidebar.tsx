import { Link, useRouterState } from "@tanstack/react-router";
import { FortaFlowMark, FortaFlowWordmark } from "@/components/brand/FortaFlowLogo";
import { compareNav, navGroups, primaryNav } from "./nav";
import { cn } from "@/lib/utils";

export function AppSidebar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const isActive = (to: string) => pathname === to || pathname.startsWith(`${to}/`);

  return (
    /*
     * Sits below the canvas, not above it: --sidebar is 0.105 against a 0.13
     * page, so the rail recedes and the research surface is the brightest thing
     * on screen. Navigation is chrome.
     *
     * Three widths, not two. Below md the MobileTabBar takes over entirely; at md
     * this is a 64px icon rail, because a tablet has the pointer for a rail but
     * not the width to spend 240px of it on labels; at lg the labels appear.
     * AppShell's content margin steps in the same places and has to stay in step.
     */
    <nav
      aria-label="Main"
      className="fixed left-0 top-0 z-50 hidden h-full w-16 flex-col border-r border-sidebar-border bg-sidebar py-3 md:flex lg:w-60"
    >
      <Link
        to="/dashboard"
        aria-label="FortaFlow home"
        className="mb-2 flex items-center justify-center gap-2.5 rounded-md px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring lg:justify-start"
      >
        {/* The bare mark, not the gradient tile. At 32px in a nav rail a filled rounded
            square is the shape of an avatar or a button, so the tile would read as one —
            which is the rule `FortaFlowBadge`'s own doc states, and this was the one call
            site breaking it. It also made the same chrome slot render two different
            treatments by viewport, since `AppShell`'s mobile header already paints
            `FortaFlowMark` here. The tile belongs on sign-in and sign-up, where the brand
            is the subject. This is still the logo; it is just the running-chrome cut of it. */}
        <FortaFlowMark className="h-8 w-8" label={null} />
        {/* text-on-surface, never brand blue: the mark is where the colour lives,
            and tinting both makes them compete. */}
        <FortaFlowWordmark className="hidden truncate text-[17px] leading-none lg:block" />
      </Link>

      <div className="flex flex-1 flex-col overflow-y-auto">
        {navGroups.map((group, groupIndex) => (
          <div
            key={group.id}
            className={cn(
              "flex flex-col gap-0.5 px-2",
              // A 1px rule between groups so the structure survives the icon-only
              // rail, where the caps labels below are hidden and would otherwise
              // be the only thing separating one group from the next.
              groupIndex > 0 && "mt-2 border-t border-sidebar-border pt-2",
              group.id === "account" && "mt-auto",
            )}
          >
            <p className="label-caps hidden px-3 pb-1 pt-1.5 text-on-surface-variant lg:block">
              {group.label}
            </p>
            {primaryNav
              .filter((item) => item.group === group.id)
              .map(({ to, label, icon: Icon }) => {
                const active = isActive(to);
                return (
                  <div key={to} className="flex flex-col gap-0.5">
                    <Link
                      to={to}
                      aria-label={label}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "relative flex items-center justify-center gap-2.5 rounded-md px-3 py-2 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring lg:justify-start",
                        active
                          ? /*
                             * Surface lift, weight, a 2px rule and aria-current —
                             * four signals, none of them a tinted label. The rule
                             * is on the leading edge because this is a left-hand
                             * rail; the previous version drew it on the right, on
                             * the border the content area already owns.
                             */
                            "bg-sidebar-accent font-semibold text-sidebar-accent-foreground before:absolute before:inset-y-1 before:left-0 before:w-[2px] before:rounded-full before:bg-sidebar-primary before:content-['']"
                          : "text-sidebar-foreground hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
                      )}
                    >
                      {/* The active icon takes the brand azure — a non-text graphic, so it
                          carries the brand without tinting the label. */}
                      <Icon
                        aria-hidden
                        className={cn(
                          "h-4 w-4 shrink-0 transition-colors",
                          active && "text-sidebar-primary",
                        )}
                      />
                      <span className="hidden truncate lg:block">{label}</span>
                    </Link>

                    {to === "/backtests" && active ? (
                      /* Shown only while the Backtests section is open, which keeps
                         the resting rail quiet and puts the link where someone
                         already looking at runs is looking. */
                      <Link
                        to={compareNav.to}
                        aria-label={compareNav.label}
                        aria-current={isActive(compareNav.to) ? "page" : undefined}
                        className={cn(
                          "flex items-center justify-center gap-2.5 rounded-md px-3 py-1.5 text-[13px] transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sidebar-ring lg:justify-start lg:pl-9",
                          isActive(compareNav.to)
                            ? "font-semibold text-sidebar-accent-foreground"
                            : "text-on-surface-variant hover:text-sidebar-accent-foreground",
                        )}
                      >
                        <compareNav.icon className="h-4 w-4 shrink-0 lg:hidden" />
                        <span className="hidden truncate lg:block">{compareNav.label}</span>
                      </Link>
                    ) : null}
                  </div>
                );
              })}
          </div>
        ))}
      </div>
    </nav>
  );
}
