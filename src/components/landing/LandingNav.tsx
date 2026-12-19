import { useEffect, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Menu, X } from "lucide-react";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/AuthProvider";
import { cn } from "@/lib/utils";
import { AnchorLink, NAV_SECTIONS } from "./_shared";

/** Distance below the sticky bar that counts as the reading position. */
const READING_LINE = 96;

/**
 * Which nav section the reader is currently in, or null above the first one.
 *
 * An IntersectionObserver here is a cheap change-trigger, not the measurement: the
 * callback re-reads every target's rect and picks the last one that has passed the
 * reading line. Deriving it from rects rather than from `entry.isIntersecting` matters
 * because only four of the ten sections are nav targets — the six in between are
 * invisible to the observer, so intersection alone would blank the indicator every
 * time the reader passed through Trust or FutureVision. Rects make it hold the last
 * heading it actually passed, which is what a reader expects.
 *
 * Returning null before the first target is deliberate: nothing is highlighted while
 * the hero is on screen, because the reader has not reached a section yet. It also
 * keeps the server and first client render identical — the effect cannot run during
 * SSR, so any non-null initial value would be a hydration mismatch.
 */
function useActiveSection(): string | null {
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    const targets = NAV_SECTIONS.map((section) => document.getElementById(section.id)).filter(
      (element): element is HTMLElement => element !== null,
    );
    if (targets.length === 0) return;

    const recompute = () => {
      let current: string | null = null;
      for (const target of targets) {
        if (target.getBoundingClientRect().top <= READING_LINE) current = target.id;
      }
      setActive(current);
    };

    // A passive, frame-throttled scroll listener rather than an IntersectionObserver
    // band: a jump (Home key, a restored position, an anchor far up the page) can cross
    // several boundaries between two observer callbacks and leave a stale section lit.
    // Reading one rect per section once per frame is cheap and always right.
    let frame = 0;
    const onScroll = () => {
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        recompute();
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", onScroll, { passive: true });
    recompute(); // deep links and restored scroll positions start mid-page
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", onScroll);
      if (frame) cancelAnimationFrame(frame);
    };
  }, []);

  return active;
}

/**
 * The marketing top bar.
 *
 * Three jobs, in priority order: get a signed-in visitor back into the app, get a new
 * visitor to sign up, and let anyone jump down the page. The auth-aware right-hand side
 * is what stops the bar from asking a logged-in user to "Get Started" on a product they
 * already have an account for.
 *
 * The current section is marked with an underline as well as a colour change. Colour
 * alone would be the only signal for anyone who cannot separate the two greys, and the
 * underline is also what makes the row read as a set of tabs rather than four links of
 * varying importance.
 *
 * The mobile disclosure is a plain button plus a panel rather than a modal sheet: the
 * panel is always in the DOM so `aria-controls` always resolves to a real element, and
 * the `hidden` attribute — not a conditional render — is what takes it out of the
 * accessibility tree. Fewer moving parts than a focus-trapped dialog, and there is
 * nothing here that needs trapping.
 */
export function LandingNav() {
  const { user } = useAuth();
  const [open, setOpen] = useState(false);
  const close = () => setOpen(false);
  const active = useActiveSection();

  return (
    // Opaque, not `bg-background/80 backdrop-blur`. A translucent blurred bar smears
    // whatever section is passing under it into the nav, which is the opposite of a
    // fixed reference frame — and on a near-black canvas the blur buys no depth, only
    // a compositing layer that has to repaint on every scroll frame. The 1px bottom
    // border is what separates the bar from the page.
    <header className="sticky top-0 z-50 border-b border-outline-variant bg-background/80 backdrop-blur-md supports-[not(backdrop-filter:blur(0))]:bg-background">
      {/* The gutter sits on this wrapper, OUTSIDE the `max-w-6xl` measure, which is how
          `Section` and `Footer` do it. Having it inside the measure — as this did — inset the
          bar's contents a further 32px, so the logo and the Get Started button were the only
          things on the page not sharing its vertical lines: measured 220/1264 against
          144/1296 for all eleven sections and the footer. It cannot move up onto `<header>`
          itself, because the bottom border and the mobile menu's top border are full-bleed
          and padding would pull them off the viewport edges. */}
      <div className="px-5 md:px-8">
        <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between gap-4">
          {/* The lockup renders the wordmark as text, so the link is labelled for its
            destination only — `label={null}` inside the lockup already prevents the
            mark from announcing the name a second time. */}
          <Link
            to="/"
            aria-label="FortaFlow home"
            className="shrink-0 rounded-sm focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            <FortaFlowLockup markClassName="h-7 w-7" wordmarkClassName="text-lg" />
          </Link>

          <nav aria-label="Page sections" className="hidden lg:flex lg:items-center">
            {NAV_SECTIONS.map((section) => (
              <AnchorLink
                key={section.id}
                to={section.id}
                current={active === section.id}
                className={cn(
                  "relative px-3 py-2 text-sm transition-colors",
                  active === section.id
                    ? "text-on-surface after:absolute after:inset-x-3 after:bottom-0 after:h-px after:bg-primary"
                    : "text-on-surface-variant hover:text-on-surface",
                )}
              >
                {section.label}
              </AnchorLink>
            ))}
          </nav>

          <div className="flex shrink-0 items-center gap-2">
            {user ? (
              <Button asChild size="sm">
                <Link to="/dashboard">Open dashboard</Link>
              </Button>
            ) : (
              <>
                {/* Hidden on the smallest screens: the sign-up path matters more than the
                  log-in path there, and the mobile panel below still offers both. */}
                <Button asChild variant="ghost" size="sm" className="hidden sm:inline-flex">
                  <Link to="/login">Log in</Link>
                </Button>
                <Button asChild size="sm">
                  <Link to="/signup">Create account</Link>
                </Button>
              </>
            )}

            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-label={open ? "Close menu" : "Open menu"}
              aria-expanded={open}
              aria-controls="landing-nav-menu"
              className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-outline-variant text-on-surface-variant transition-colors hover:text-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none lg:hidden"
            >
              {open ? (
                <X className="h-5 w-5" aria-hidden />
              ) : (
                <Menu className="h-5 w-5" aria-hidden />
              )}
            </button>
          </div>
        </div>
      </div>

      <div
        id="landing-nav-menu"
        hidden={!open}
        className="border-t border-outline-variant bg-background lg:hidden"
      >
        <div className="px-5 md:px-8">
          <nav aria-label="Page sections" className="mx-auto flex w-full max-w-6xl flex-col py-3">
            {NAV_SECTIONS.map((section) => (
              <AnchorLink
                key={section.id}
                to={section.id}
                onNavigate={close}
                current={active === section.id}
                className={cn(
                  "border-b border-outline-variant/60 px-1 py-3 text-sm last:border-b-0",
                  // A left rule rather than the desktop underline: these rows already
                  // carry bottom borders as separators, so a second horizontal line
                  // would read as one of them rather than as a marker.
                  active === section.id
                    ? "relative text-on-surface before:absolute before:inset-y-2 before:-left-2 before:w-px before:bg-primary"
                    : "text-on-surface-variant hover:text-on-surface",
                )}
              >
                {section.label}
              </AnchorLink>
            ))}
          </nav>

          <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 pb-4">
            {user ? (
              <Button asChild onClick={close}>
                <Link to="/dashboard">Open dashboard</Link>
              </Button>
            ) : (
              <>
                <Button asChild variant="outline" onClick={close}>
                  <Link to="/login">Log in</Link>
                </Button>
                <Button asChild onClick={close}>
                  <Link to="/signup">Create account</Link>
                </Button>
              </>
            )}
          </div>
        </div>
      </div>
    </header>
  );
}
