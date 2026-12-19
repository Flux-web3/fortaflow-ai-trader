import { createFileRoute } from "@tanstack/react-router";
import { LandingPage } from "@/components/landing/LandingPage";
import { SITE_URL, siteUrl } from "@/lib/siteUrl";

/**
 * The public marketing landing page.
 *
 * This route used to *be* the sign-in screen. It moved to `/login` and `/signup` —
 * two real, linkable routes — because a single combined screen at `/` left the
 * product with no public front door: every visitor who had not signed up yet was
 * shown a password field before anything had explained what FortaFlow does, and
 * there was no URL to send someone to that meant "create an account". The auth
 * screen itself was relocated, not rewritten; see `@/components/auth/AuthScreen`.
 *
 * `AuthGate` knows `/` is public, so this renders for signed-out visitors. A
 * signed-in one is *not* bounced away from here — a landing page is a legitimate
 * place to arrive from a bookmark or a shared link, so `LandingNav` swaps its
 * calls-to-action for a link into the app instead.
 */
export const Route = createFileRoute("/")({
  head: () => ({
    // Only with a configured origin: a relative canonical or og:url is worse than none.
    links: SITE_URL ? [{ rel: "canonical", href: siteUrl("/") }] : [],
    meta: [
      ...(SITE_URL ? [{ property: "og:url", content: siteUrl("/") }] : []),
      // The positioning line first: this is the title that appears in search results and
      // every shared link, so it says what the product is rather than a slogan.
      { title: "FortaFlow — Trading strategy research and validation" },
      {
        name: "description",
        content:
          "Turn trading ideas into versioned rules, backtest them on crypto and forex history with every cost stated, stress-test the result and compare it with how you actually trade. Research software — not a broker, not financial advice.",
      },
      { property: "og:site_name", content: "FortaFlow" },
      { property: "og:title", content: "FortaFlow — Test the strategy before you trust it" },
      {
        property: "og:description",
        content:
          "Versioned strategy rules, transparent backtests, stress scenarios and execution review for crypto and forex traders.",
      },
      { name: "twitter:title", content: "FortaFlow — Test the strategy before you trust it" },
      {
        name: "twitter:description",
        content:
          "Versioned strategy rules, transparent backtests, stress scenarios and execution review for crypto and forex traders.",
      },
      /*
       * Canonical and og:url come from VITE_SITE_URL (see src/lib/siteUrl.ts) and are
       * omitted when it is unset, rather than guessing a hostname.
       *
       * Nothing sets `robots` either: this is the one page in the app that should be
       * indexed, and the default is to index. `/login` and `/signup` opt out instead.
       */
    ],
  }),
  component: LandingPage,
});
