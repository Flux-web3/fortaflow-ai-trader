import { Link, useRouterState } from "@tanstack/react-router";
import { mobileTabNav } from "./nav";
import { cn } from "@/lib/utils";

/**
 * The five workspace destinations, taken straight from the shared nav table so the
 * phone and the rail cannot drift apart.
 *
 * WHY BACKTESTS IS HERE NOW, AND WHAT IT REPLACED
 * `/backtests` was missing entirely, so the core surface of the product — the
 * thing the app exists to do — could not be reached from a phone at all.
 *
 * The slot came from AI Coach, and the reason it is the right one to give up is
 * that it is the only former tab with a permanent duplicate elsewhere in the
 * chrome: AppShell's header carries a Bot link to `/copilot` at every width, so
 * the coach is still one tap from every screen. Alerts has a header bell for the
 * same reason and could have gone instead, but a saved-conditions list is a
 * workspace surface and belongs beside the other four, whereas the coach is an
 * assistant you summon — which is exactly what a header button is for. The rail
 * makes the same judgement: it groups the coach under Analysis, not Workspace.
 *
 * Alerts is also left out (see `mobileTabNav`): Personal data made the workspace
 * six, and the bell in the header is Alerts' permanent duplicate.
 *
 * `/accounts` is still not here, and still on purpose: it is configured once and
 * then forgotten, and both Settings and the account menu link to it.
 */
export function MobileTabBar() {
  const pathname = useRouterState({ select: (s) => s.location.pathname });

  return (
    /*
     * `md:hidden`, not `lg:hidden`: from md upward AppSidebar takes over as a 64px
     * icon rail, and two navigations on screen at once is worse than either.
     *
     * `bg-sidebar` and not a content surface, so the bar reads as the same chrome
     * as the rail and the canvas stays the brightest thing on screen.
     *
     * `pb-[env(safe-area-inset-bottom)]` pads *below* the tab rows, so the home
     * indicator gets its own band and the targets keep their full height. This
     * only resolves to a real number because the viewport meta in __root.tsx sets
     * `viewport-fit=cover` — without that the inset reports 0 and this is a no-op.
     *
     * `grid-cols-5` is fixed rather than derived from the list, and that is the
     * constraint rather than an oversight: five is the ceiling for a bottom tab bar
     * — Material caps it there and iOS pushes the sixth into a "More" tab — so a
     * sixth workspace destination is a decision about what leaves, not something
     * this grid should silently absorb at 62px a column.
     */
    <nav
      aria-label="Main"
      className="fixed inset-x-0 bottom-0 z-50 grid grid-cols-5 border-t border-sidebar-border bg-sidebar pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {mobileTabNav.map(({ to, label, icon: Icon }) => {
        const active = pathname === to || pathname.startsWith(`${to}/`);
        return (
          <Link
            key={to}
            to={to}
            aria-label={label}
            aria-current={active ? "page" : undefined}
            className={cn(
              /*
               * min-h-14 is 56px against SC 2.5.8's 24px floor and the 44px this
               * product holds itself to on touch. The old rows were content-sized
               * — icon plus label plus 10px of padding — which happened to clear
               * it, but nothing said so, and a shorter label or a tighter icon
               * would have quietly dropped below.
               */
              "relative flex min-h-14 flex-col items-center justify-center gap-1 px-1 text-[11px] transition-colors",
              active
                ? /*
                   * Weight, a top rule matching the rail's active rule, and
                   * aria-current. No tinted label and no filled pill: the
                   * previous version signalled the current tab with `text-primary`
                   * plus a slightly heavier icon stroke, which is colour doing the
                   * work (WCAG 1.4.1) with a cue too subtle to be the backup.
                   */
                  "font-semibold text-on-surface before:absolute before:inset-x-3 before:top-0 before:h-[2px] before:rounded-full before:bg-sidebar-primary before:content-['']"
                : "text-sidebar-foreground",
            )}
          >
            <Icon className="h-5 w-5" strokeWidth={active ? 2.2 : 1.8} />
            <span className="w-full truncate text-center">{label}</span>
          </Link>
        );
      })}
    </nav>
  );
}
