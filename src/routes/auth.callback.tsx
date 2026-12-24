import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { TriangleAlert } from "lucide-react";
import {
  FortaFlowLockup,
  FortaFlowMark,
  FortaFlowWordmark,
} from "@/components/brand/FortaFlowLogo";
import { deletionReturn, forgetDeletion } from "@/lib/account/deletionReturn";
import { useAuth } from "@/lib/auth/AuthProvider";
import { Button } from "@/components/ui/button";

/**
 * Where Google sends the visitor back to.
 *
 * A dedicated landing route rather than sending them straight to /dashboard. Two
 * reasons, and both are things the dashboard cannot do:
 *
 *  - The visitor arrives holding a single-use code, not a session. Somewhere has
 *    to be reachable while signed out for long enough to trade one for the other,
 *    and every other route behind the gate would bounce them to sign-in first.
 *  - A refused or expired sign-in comes back as ?error=… on this URL and nothing
 *    else. Landing on a page that has no idea an OAuth attempt was in flight
 *    turns "you cancelled at the consent screen" into a silent no-op.
 *
 * The code itself is exchanged by supabase-js, not here: the client is built with
 * detectSessionInUrl on by default, so it spots the code, redeems it, and strips
 * it from the URL as part of start-up. This route's whole job is to wait for the
 * result and then send the visitor to the right place.
 */
export const Route = createFileRoute("/auth/callback")({
  head: () => ({
    meta: [
      { title: "Signing you in — FortaFlow" },
      // A one-use code sitting in the URL is not something to hand to a crawler.
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: AuthCallback,
});

/** How long to keep waiting for a session before calling the attempt failed. */
const SETTLE_GRACE_MS = 2_000;

/**
 * The provider's complaint, if it sent one, in words worth showing someone.
 *
 * Checks the query string and the fragment because which one carries the error
 * depends on the flow in use — PKCE puts it in the query, implicit in the hash —
 * and that is set outside this codebase.
 */
function readProviderError(search: string, hash: string): string | null {
  const params = new URLSearchParams(search);
  const fragment = new URLSearchParams(hash.replace(/^#/, ""));
  const read = (key: string) => params.get(key) ?? fragment.get(key);

  const code = read("error") ?? read("error_code");
  const description = read("error_description");
  if (!code && !description) return null;

  // Refusing at the consent screen is a decision, not a fault, and Supabase's
  // wording for it reads like a system failure.
  if (code === "access_denied") {
    return "You cancelled that sign-in before it finished. Nothing has changed on your account.";
  }
  if (code?.includes("flow_state") || description?.includes("code verifier")) {
    return "That sign-in attempt expired before it came back. Please try again.";
  }
  if (description?.includes("not allowed")) {
    return `${description} — this URL needs adding to the Redirect URLs allowlist in the Supabase dashboard, under Authentication -> URL Configuration.`;
  }
  // Supabase's own descriptions are decent; prefer them to a guess.
  return description ?? `Sign-in failed (${code}).`;
}

function AuthCallback() {
  const { user, isLoading } = useAuth();
  const navigate = useNavigate();
  const [failure, setFailure] = useState<string | null>(null);
  /** They left to delete one account and came back in another. */
  const [another, setAnother] = useState(false);
  const refused = useRef(false);

  // Read the URL once, on the client. The fragment never reaches the server, and
  // supabase-js clears the query as it redeems the code, so this has to happen
  // before anything else gets a chance to tidy up.
  useEffect(() => {
    const providerError = readProviderError(window.location.search, window.location.hash);
    if (providerError) {
      refused.current = true;
      setFailure(providerError);
    }
  }, []);

  useEffect(() => {
    // Signed in. Onboarding is the destination for a brand-new account, which is
    // most of the traffic through here — an OAuth sign-in is often a sign-up.
    if (!user) return;
    const back = deletionReturn(user.id);
    // Refused at Google, but still signed in from before: say so instead of going on as if it had worked.
    if (back && refused.current) return;
    if (back === "other") return setAnother(true);
    if (back === "same") {
      navigate({ to: "/settings", replace: true });
      return;
    }
    navigate({ to: user.onboarded ? "/dashboard" : "/onboarding", replace: true });
  }, [user, navigate]);

  useEffect(() => {
    if (isLoading || user || failure) return;
    // Every public method on the Supabase auth client waits on the same start-up
    // promise that redeems the code, so arriving here with no session already
    // means the exchange came back empty-handed. The delay is defence in depth
    // against that ordering changing under us: a sign-in that is merely slow
    // should not get reported to the user as one that failed.
    const timer = setTimeout(() => {
      setFailure("We couldn't complete that sign-in. The link may have already been used.");
    }, SETTLE_GRACE_MS);
    return () => clearTimeout(timer);
  }, [isLoading, user, failure]);

  if (failure) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <div className="w-full max-w-md text-center">
          {/* A refused sign-in is the one screen a visitor can reach with no chrome
              around it at all — no shell, no sidebar, and they are still signed out,
              so there is nothing else on the page that says whose app this is. The
              waiting branch below gets that from its own mark; without a lockup here
              the failure reads as a bare browser error rather than ours. */}
          <FortaFlowLockup
            className="mb-8 justify-center"
            markClassName="h-8 w-8"
            wordmarkClassName="text-xl"
          />
          <span className="mx-auto flex h-11 w-11 items-center justify-center rounded-full bg-destructive/15">
            <TriangleAlert className="h-5 w-5 text-destructive" />
          </span>
          <h1 className="mt-5 font-display text-xl font-bold text-on-surface">
            That sign-in didn't finish
          </h1>
          <p className="mt-2 text-balance text-sm leading-relaxed text-on-surface-variant">
            {failure}
          </p>
          <Button asChild className="mt-6">
            {user ? (
              <Link to="/settings">Back to settings</Link>
            ) : (
              <Link to="/login">Back to sign in</Link>
            )}
          </Button>
        </div>
      </main>
    );
  }

  if (another) {
    return (
      <main className="flex min-h-screen items-center justify-center bg-background p-6">
        <div role="alert" className="w-full max-w-md text-center">
          <h1 className="font-display text-xl font-bold text-on-surface">
            That is a different account
          </h1>
          <p className="mt-2 text-balance text-sm leading-relaxed text-on-surface-variant">
            You left to delete one account and signed in to another: {user?.email}. Nothing was
            deleted. To delete the first one, sign out and sign in with its Google account.
          </p>
          <Button asChild className="mt-6">
            <Link to="/dashboard" onClick={forgetDeletion}>
              Continue with this account
            </Link>
          </Button>
        </div>
      </main>
    );
  }

  return (
    <main role="status" className="flex min-h-screen items-center justify-center bg-background p-6">
      <div className="flex flex-col items-center gap-4">
        <FortaFlowMark className="h-11 w-11 animate-pulse" />
        <FortaFlowWordmark />
        <p className="text-[13px] text-on-surface-variant">Finishing your sign-in…</p>
      </div>
    </main>
  );
}
