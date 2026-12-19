import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import { Loader2, TriangleAlert } from "lucide-react";
import { FortaFlowMark, FortaFlowWordmark } from "@/components/brand/FortaFlowLogo";
import { Button } from "@/components/ui/button";
import { oauthRedirectUri } from "@/components/integrations/oauth";
import { integrationService } from "@/lib/services";
import { accountsOauthSearchSchema } from "@/lib/validation/routeSearch";

/**
 * Where an OAuth provider sends the trader back to.
 *
 * A route of its own for the same reason `/accounts/callback` is one: the visitor left
 * this app entirely and returns on a fresh page load holding a single-use code in the
 * URL, so there is no component still mounted to hand it to.
 *
 * The code is redeemed server-side. It can only be exchanged alongside the provider's
 * client secret, and that secret cannot exist in a browser. This page's whole job is to
 * pass the code to the Edge Function and get out of the way — and to be `noindex`,
 * because a live authorisation code in a URL is not something to hand to a crawler.
 *
 * WHY THE PROVIDER ID IS IN THE QUERY STRING
 * A provider redirects back with only `code` and `state`, but the wire contract's
 * `oauth-callback` needs `providerId` to know which adapter should redeem the code, so
 * the id has to survive the round trip somewhere. It rides in the redirect URI, and both
 * ends build that URI with `oauthRedirectUri` so the string sent at authorisation and
 * the one sent at redemption are identical — OAuth compares them byte for byte, and two
 * call sites composing it by hand is a `redirect_uri_mismatch` that only appears against
 * a real provider.
 *
 * That the id is attacker-choosable does not matter here: it is not a secret and it is
 * not a permission. Tampering with it just names the wrong adapter and redemption fails
 * server-side, where the state check and the trader's JWT are what actually guard the
 * exchange. Nothing on this page is trusted; it is a courier.
 */
// The schema is accountsOauthSearchSchema in src/lib/validation/routeSearch.ts.

export const Route = createFileRoute("/accounts/oauth")({
  validateSearch: accountsOauthSearchSchema,
  head: () => ({
    meta: [
      { title: "Finishing your connection — FortaFlow" },
      { name: "robots", content: "noindex, nofollow" },
    ],
  }),
  component: OauthCallback,
});

function OauthCallback() {
  const navigate = useNavigate();
  const search = Route.useSearch();
  const [failure, setFailure] = useState<string | null>(null);
  // The code is single-use and expires in about a minute. A second attempt would fail
  // and overwrite a success with an error, so it runs exactly once.
  const started = useRef(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;

    const providerRejection = search.error_description ?? search.error;
    if (providerRejection) {
      setFailure(providerRejection);
      return;
    }
    // A missing `state` is refused here too, rather than sent as "" for the server to
    // refuse: a code without state is never redeemable, so it has no reason to leave the
    // page. The schema discards malformed values, so this also covers a code or state
    // that arrived as an object or array.
    const { code, state, provider } = search;
    if (!code || !state || !provider) {
      setFailure("That link was missing what is needed to finish the connection.");
      return;
    }

    void (async () => {
      try {
        const result = await integrationService.oauthCallback({
          providerId: provider,
          code,
          // Rebuilt from the same helper the authorisation step used, so this includes
          // the `?provider=` query and matches what the provider was given.
          redirectUri: oauthRedirectUri(provider),
          state,
        });
        // Straight to the connection so the trader picks up at "choose what to sync"
        // rather than being dropped on a list and having to find what just happened.
        await navigate({
          to: "/accounts/connections/$connectionId",
          params: { connectionId: result.connectionId },
          replace: true,
        });
      } catch (error) {
        setFailure(
          error instanceof Error ? error.message : "That connection could not be completed.",
        );
      }
    })();
  }, [navigate, search]);

  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-5 px-6 text-center">
      <div className="flex items-center gap-2.5">
        <FortaFlowMark className="h-8 w-8" />
        <FortaFlowWordmark className="text-xl" />
      </div>

      {failure ? (
        <>
          <TriangleAlert className="h-6 w-6 text-destructive" aria-hidden />
          {/* role="alert" rather than a bare heading: this state appears after an async
              redemption on a page the trader is passively watching, so it has to be
              announced rather than silently swapped in. */}
          <div className="max-w-sm" role="alert">
            <h1 className="type-section-title text-on-surface">That connection did not finish</h1>
            {/* The provider's own words. Rendered as text, never as markup, and it is the
                rejection reason — never the authorisation code, which is redeemed
                server-side and never reaches this render path. */}
            <p className="mt-1.5 type-value text-on-surface-variant">{failure}</p>
            <p className="mt-1.5 type-meta text-on-surface-variant">
              Nothing was saved, and nothing was granted. You can start again.
            </p>
          </div>
          <div className="flex flex-wrap justify-center gap-3">
            <Button asChild>
              <Link to="/accounts/connect">Try again</Link>
            </Button>
            <Button variant="ghost" asChild>
              <Link to="/accounts">Back to connections</Link>
            </Button>
          </div>
        </>
      ) : (
        <div className="flex flex-col items-center gap-5" role="status" aria-live="polite">
          {/* Grey, not purple. The spinner is a decorative glyph, not the brand mark
              above it, and brand colour is accents, strokes and artwork only. */}
          <Loader2 className="h-6 w-6 animate-spin text-on-surface-variant" aria-hidden />
          <p className="type-value text-on-surface-variant">Finishing the connection…</p>
        </div>
      )}
    </main>
  );
}
