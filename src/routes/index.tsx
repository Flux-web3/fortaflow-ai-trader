import { createFileRoute } from "@tanstack/react-router";
import { LandingPage } from "@/components/landing/LandingPage";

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
    meta: [
      // Leads with the brand promise rather than a feature list: this is the one
      // title that shows up in a shared link, and "Analyze. Test. Evolve." is the
      // line the rest of the page is built to earn.
      { title: "FortaFlow — Analyze. Test. Evolve." },
      {
        name: "description",
        content:
          "FortaFlow turns trading ideas into structured, testable strategies. Build strategy logic, backtest it against Crypto and Forex history, and use the results to improve it. A research and journaling tool — not financial advice.",
      },
      { property: "og:title", content: "FortaFlow — Analyze. Test. Evolve." },
      {
        property: "og:description",
        content:
          "Build structured strategy logic, backtest it across Crypto and Forex, and measure whether you actually traded your plan.",
      },
      /*
       * Twitter reads og:title/og:description when its own are absent, so these two
       * are strictly redundant — they are here because the card is the highest-traffic
       * preview surface and a silent fallback is a thing to rely on, not to depend on.
       * `twitter:card` and `twitter:image` already come from the root route.
       */
      { name: "twitter:title", content: "FortaFlow — Analyze. Test. Evolve." },
      {
        name: "twitter:description",
        content:
          "Turn trading ideas into structured, testable logic — then let the backtest tell you what actually works.",
      },
      /*
       * No <link rel="canonical"> and no absolute og:url, deliberately. Both need an
       * origin, and nothing in this app knows its own at render time — the same reason
       * `__root.tsx` keeps og:image root-relative. A hardcoded hostname here would
       * point every crawler and every social preview at whatever domain was true on
       * the day it was typed, and would fail silently the day it stopped being. The
       * fix, when it is needed, is a build-time VITE_SITE_URL prefix applied in one
       * place, not a literal pasted into this file.
       *
       * Nothing sets `robots` either: this is the one page in the app that should be
       * indexed, and the default is to index. `/login` and `/signup` opt out instead.
       */
    ],
  }),
  component: LandingPage,
});
