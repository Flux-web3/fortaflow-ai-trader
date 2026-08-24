import { useEffect, type ReactNode } from "react";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { useAuth } from "./AuthProvider";
import { FortaFlowMark, FortaFlowWordmark } from "@/components/brand/FortaFlowLogo";
import type { AuthUser } from "@/lib/types";

/** Paths reachable without a session. Anything absent from this table is gated, so a route added
 *  later is protected the moment its file exists — forgetting this table fails closed.
 *
 *  `/` is the public marketing landing page now, not the sign-in form; the form lives at `/login`
 *  and `/signup`, and all three are open because a signed-out visitor has to be able to reach the
 *  page that lets them sign in. `/privacy` and `/terms` are open for a different reason: they are
 *  linked from the landing page footer, which a signed-out visitor is looking at, so gating them
 *  would bounce someone reading the privacy policy to a sign-in form.
 *
 *  /auth/callback has to be here even though it exists only to *produce* a session: the visitor
 *  arrives back from Google with a code in the URL and no session yet, and gating that path
 *  would bounce them to sign-in before the code could be exchanged. The route redirects the
 *  moment the session lands, so nothing behind the gate is reachable through it. */
const publicPaths = new Set(["/", "/login", "/signup", "/privacy", "/terms", "/auth/callback"]);

/** Onboarding needs a session but not a completed one, or it could never be finished. */
const onboardingPath = "/onboarding";

/** Where this visitor belongs instead of `pathname`, or null to let the route render. */
function redirectFor(
  pathname: string,
  isLoading: boolean,
  user: AuthUser | null,
): "/" | "/login" | "/onboarding" | null {
  // A null user while the session is still being read means "not known yet", not "signed out" —
  // on the server and on the first client paint that is every visitor.
  if (isLoading || publicPaths.has(pathname)) return null;
  // `/login` and not `/` since the split: someone who typed or bookmarked a gated URL is trying
  // to get *in*, and dropping them on the marketing page — which they have demonstrably already
  // moved past — makes them find the sign-in link before they can do the thing they came for.
  // `/` stays in the return type because it is still a legitimate destination for other rules.
  if (!user) return "/login";
  if (!user.onboarded && pathname !== onboardingPath) return "/onboarding";
  return null;
}

/** Whether `pathname` is one this visitor has no claim to yet — either because it needs a session
 *  they do not have, or because the session has not been read back yet. */
function isBlocked(pathname: string, isLoading: boolean, user: AuthUser | null): boolean {
  if (publicPaths.has(pathname)) return false;
  return isLoading || redirectFor(pathname, isLoading, user) !== null;
}

/** Gate over the authenticated area: signed-out visitors go to sign-in, half-signed-up ones go to
 *  onboarding, and nothing else renders until one of those is settled.
 *
 *  Deliberately not the router's `beforeLoad` + `redirect()`. This app server-renders (`ssr: true`)
 *  and the session lives in localStorage, so `authService.getSession()` returns null whenever
 *  `window` is undefined — a guard running on the server cannot tell "signed out" from "on the
 *  server", and would bounce signed-in visitors to sign-in on every hard navigation. Once the
 *  session is carried by a cookie or a real provider, redirectFor() can move into a root
 *  `beforeLoad` unchanged.
 *
 *  It wraps <Outlet /> rather than living inside AppShell so it also covers the pages that draw
 *  their own layout, and so no route added later can forget to opt in. */
export function AuthGate({ children }: { children: ReactNode }) {
  const { user, isLoading } = useAuth();
  const navigate = useNavigate();
  // The path actually on screen — deliberately not `location`, which the router advances to the
  // destination the moment a navigation starts, well before <Outlet /> swaps to the new match.
  // Gating on `location` would stop withholding while the page being left is still painted.
  const pathname = useRouterState({
    select: (s) => s.resolvedLocation?.pathname ?? s.location.pathname,
  });
  // Where the router is heading. Checking both ends closes the window in which the outgoing match
  // is still mounted and the incoming one has not resolved yet.
  const pending = useRouterState({ select: (s) => s.location.pathname });

  const redirectTo = redirectFor(pathname, isLoading, user);
  const withheld = isBlocked(pathname, isLoading, user) || isBlocked(pending, isLoading, user);

  useEffect(() => {
    if (redirectTo) navigate({ to: redirectTo, replace: true });
  }, [redirectTo, navigate]);

  if (withheld) return <SessionSplash />;
  return <>{children}</>;
}

/** Held for the single paint it takes to read the session, plus the tick a redirect is in flight.
 *  Not a skeleton of the page behind it — that page may not be this visitor's to preview. */
function SessionSplash() {
  return (
    <div role="status" className="flex min-h-screen items-center justify-center bg-background">
      <div className="flex flex-col items-center gap-4">
        <FortaFlowMark className="h-11 w-11" />
        <FortaFlowWordmark />
        <span className="text-[13px] text-on-surface-variant">Checking your session…</span>
      </div>
    </div>
  );
}
