import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { Menu, X } from "lucide-react";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/lib/auth/AuthProvider";
import { AnchorLink, NAV_SECTIONS } from "./_shared";

/**
 * The marketing top bar.
 *
 * Three jobs, in priority order: get a signed-in visitor back into the app, get a new
 * visitor to sign up, and let anyone jump down the page. The auth-aware right-hand side
 * is what stops the bar from asking a logged-in user to "Get Started" on a product they
 * already have an account for.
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

  return (
    // Opaque, not `bg-background/80 backdrop-blur`. A translucent blurred bar smears
    // whatever section is passing under it into the nav, which is the opposite of a
    // fixed reference frame — and on a near-black canvas the blur buys no depth, only
    // a compositing layer that has to repaint on every scroll frame. The 1px bottom
    // border is what separates the bar from the page.
    <header className="sticky top-0 z-50 border-b border-outline-variant bg-background">
      <div className="mx-auto flex h-16 w-full max-w-6xl items-center justify-between gap-4 px-5 md:px-8">
        {/* The lockup renders the wordmark as text, so the link is labelled for its
            destination only — `label={null}` inside the lockup already prevents the
            mark from announcing the name a second time. */}
        <Link
          to="/"
          aria-label="FortaFlow home"
          className="shrink-0 rounded-sm focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none"
        >
          <FortaFlowLockup markClassName="h-8 w-8" wordmarkClassName="text-xl" />
        </Link>

        <nav aria-label="Page sections" className="hidden lg:flex lg:items-center">
          {NAV_SECTIONS.map((section) => (
            <AnchorLink
              key={section.id}
              to={section.id}
              className="px-3 py-2 text-sm text-on-surface-variant hover:text-on-surface"
            >
              {section.label}
            </AnchorLink>
          ))}
        </nav>

        <div className="flex shrink-0 items-center gap-2">
          {user ? (
            <Button asChild size="sm">
              <Link to="/dashboard">Go to Dashboard</Link>
            </Button>
          ) : (
            <>
              {/* Hidden on the smallest screens: the sign-up path matters more than the
                  log-in path there, and the mobile panel below still offers both. */}
              <Button asChild variant="ghost" size="sm" className="hidden sm:inline-flex">
                <Link to="/login">Log in</Link>
              </Button>
              <Button asChild size="sm">
                <Link to="/signup">Get Started</Link>
              </Button>
            </>
          )}

          <button
            type="button"
            onClick={() => setOpen((value) => !value)}
            aria-label={open ? "Close menu" : "Open menu"}
            aria-expanded={open}
            aria-controls="landing-nav-menu"
            className="inline-flex h-9 w-9 items-center justify-center rounded-lg border border-outline-variant text-on-surface-variant transition-colors hover:text-on-surface focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none lg:hidden"
          >
            {open ? (
              <X className="h-5 w-5" aria-hidden />
            ) : (
              <Menu className="h-5 w-5" aria-hidden />
            )}
          </button>
        </div>
      </div>

      <div
        id="landing-nav-menu"
        hidden={!open}
        className="border-t border-outline-variant bg-background lg:hidden"
      >
        <nav
          aria-label="Page sections"
          className="mx-auto flex w-full max-w-6xl flex-col px-5 py-3 md:px-8"
        >
          {NAV_SECTIONS.map((section) => (
            <AnchorLink
              key={section.id}
              to={section.id}
              onNavigate={close}
              className="border-b border-outline-variant/60 px-1 py-3 text-sm text-on-surface-variant last:border-b-0 hover:text-on-surface"
            >
              {section.label}
            </AnchorLink>
          ))}
        </nav>

        <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-5 pb-4 md:px-8">
          {user ? (
            <Button asChild onClick={close}>
              <Link to="/dashboard">Go to Dashboard</Link>
            </Button>
          ) : (
            <>
              <Button asChild variant="outline" onClick={close}>
                <Link to="/login">Log in</Link>
              </Button>
              <Button asChild onClick={close}>
                <Link to="/signup">Get Started</Link>
              </Button>
            </>
          )}
        </div>
      </div>
    </header>
  );
}
