import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
  type ErrorComponentProps,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { AuthGate } from "@/lib/auth/AuthGate";
import { AuthProvider } from "@/lib/auth/AuthProvider";
import { DARK_THEME_COLOR, ThemeProvider, themeInitScript } from "@/lib/theme/ThemeProvider";
import { siteUrl } from "@/lib/siteUrl";
import { Toaster } from "@/components/ui/sonner";

/**
 * WCAG 2.4.1. Every signed-in route renders behind a sidebar rail and a header, so
 * without this a keyboard or switch user tabs the whole of both before reaching the
 * content on every single navigation.
 *
 * Visually hidden until focused rather than always on screen: the brief rules out
 * unnecessary floating UI, and a permanently visible bar above the terminal chrome
 * is exactly that. `sr-only` plus `focus:not-sr-only` is the standard pairing —
 * hidden to sighted users, always present in the accessibility tree and in tab
 * order, and it paints itself into the top-left corner the moment it takes focus.
 *
 * The `onClick` is not redundant with the href. Browsers move the *scroll* position
 * to a fragment target reliably but historically do not all move focus there, and
 * `<main>` is not natively focusable, so the following Tab could otherwise resume
 * from the link and land back in the header. Setting `tabIndex = -1` imperatively
 * and focusing makes the jump real without leaving a permanent tab stop on the
 * region. The `?? querySelector("main")` fallback is there because the id lives in
 * AppShell and LandingPage; a future route that renders its own <main> still gets a
 * working skip link instead of a silently dead one.
 */
function SkipToContent() {
  return (
    <a
      href="#main-content"
      onClick={() => {
        const target = document.getElementById("main-content") ?? document.querySelector("main");
        if (!(target instanceof HTMLElement)) return;
        target.tabIndex = -1;
        target.focus();
      }}
      className="sr-only type-value focus:not-sr-only focus:fixed focus:top-3 focus:left-3 focus:z-50 focus:inline-flex focus:min-h-11 focus:items-center focus:rounded-md focus:border focus:border-outline-variant focus:bg-surface-container-high focus:px-4 focus:py-2 focus:font-medium focus:text-on-surface focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
    >
      Skip to main content
    </a>
  );
}

/**
 * Exported so router.tsx can install it as `defaultNotFoundComponent` too.
 *
 * A root route's own `notFoundComponent` only catches a notFound that reaches the
 * root; a child route without one of its own otherwise falls through to the
 * library's built-in, which is unstyled black-on-white and would flash a bare
 * white page in the middle of a dark terminal.
 */
export function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        {/* The status code is the one piece of type on this screen allowed to be
            loud, but `type-metric-hero` and not the 7xl it replaces: 72px was
            decorative, and a 404 is information, not an illustration. */}
        <p className="type-metric-hero text-on-surface-variant">404</p>
        <h1 className="mt-4 type-page-title text-on-surface">Page not found</h1>
        <p className="mt-2 type-value text-on-surface-variant">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary-container px-4 py-2 type-value font-medium text-on-primary-container transition-colors hover:bg-primary-container/88 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

/**
 * Exported for the same reason as NotFoundComponent, and it matters more here: the
 * library's default error component renders the raw message and stack on a white
 * background. Typed as ErrorComponentProps rather than a hand-written shape so it
 * satisfies `defaultErrorComponent` (which also passes `info`).
 */
export function ErrorComponent({ error, reset }: ErrorComponentProps) {
  console.error(error);
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="type-page-title text-on-surface">This page didn't load</h1>
        <p className="mt-2 type-value text-on-surface-variant">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            type="button"
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex min-h-11 items-center justify-center rounded-md bg-primary-container px-4 py-2 type-value font-medium text-on-primary-container transition-colors hover:bg-primary-container/88 focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            Try again
          </button>
          {/* border-outline-variant / bg-surface-container-high rather than
              border-input / bg-accent: these two boundary screens render before the
              app shell, and they were the only place still dressing a secondary
              button in the shadcn aliases. --input is far brighter than the outline
              this product draws everywhere else, and --accent is barely a hover step at
              all. */}
          <a
            href="/"
            className="inline-flex min-h-11 items-center justify-center rounded-md border border-outline-variant bg-background px-4 py-2 type-value font-medium text-on-surface transition-colors hover:bg-surface-container-high focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
          >
            Go home
          </a>
        </div>
      </div>
    </div>
  );
}

export const Route = createRootRouteWithContext<{ queryClient: QueryClient }>()({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      /*
       * `viewport-fit=cover` is load-bearing, not boilerplate. Without it a
       * notched browser letterboxes the page inside the safe area and reports
       * every `env(safe-area-inset-*)` as 0 — so MobileTabBar's
       * `pb-[env(safe-area-inset-bottom)]` silently resolved to nothing and the
       * bottom row of tabs sat under the home indicator. The padding was already
       * there; this is the half that made it real.
       */
      { name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
      { title: "FortaFlow — Trading strategy research and validation" },
      {
        name: "description",
        content:
          "Define versioned trading strategies, backtest them with transparent costs, stress-test the results and review how you trade them. Crypto and forex.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
      /*
       * Root-relative and not absolute. The Open Graph spec asks for a full URL, and
       * every major crawler resolves a root-relative one against the page anyway, but
       * the honest reason it is written this way is that nothing in this app knows its
       * own origin at render time — every other place that needs it reads
       * window.location.origin, which does not exist during SSR, and there is no
       * configured site URL to fall back on. Inventing a domain here would break
       * silently the day it is wrong. So the origin is configuration: set VITE_SITE_URL
       * at build time and siteUrl() makes this absolute, as the social networks need.
       */
      { property: "og:image", content: siteUrl("/og-image.png") },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      {
        property: "og:image:alt",
        content: "FortaFlow — Trading strategy research, backed by evidence.",
      },
      { name: "twitter:image", content: siteUrl("/og-image.png") },
      // A starting value only. ThemeProvider rewrites this from the stylesheet's
      // own background once mounted, so mobile browser chrome tracks the palette
      // instead of needing a second copy of the hex kept in step by hand. The tag
      // has to exist in the markup for that to have something to point at, and the
      // constant lives beside the provider so there is still only one copy.
      { name: "theme-color", content: DARK_THEME_COLOR },
    ],
    links: [
      {
        rel: "stylesheet",
        href: appCss,
      },
      { rel: "preconnect", href: "https://fonts.googleapis.com" },
      { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
      {
        rel: "stylesheet",
        href: "https://fonts.googleapis.com/css2?family=Hanken+Grotesk:wght@500;600;700&family=Inter:wght@400;500;600;700&family=JetBrains+Mono:wght@400;500;600&display=swap",
      },
      { rel: "icon", href: "/favicon.ico", type: "image/x-icon" },
      /*
       * Preferred over the .ico wherever it is supported: one vector that stays sharp
       * on high-density displays and in the tab-switcher at any size.
       *
       * Points at the tile treatment rather than logo.svg, which is the bare mark.
       * Both are approved, but a favicon is the one place the bare mark fails: the
       * bolt is a ~10px feature in 497px of artwork, so it is a third of a pixel at
       * 16px, and the mark's transparent negative space takes the colour of the
       * browser's tab strip — on a dark strip it stops reading as a sail and starts
       * reading as a wedge with a bite out of it. A filled tile keeps its own field
       * at any size against any chrome.
       */
      { rel: "icon", href: "/icon.svg", type: "image/svg+xml" },
      /*
       * A 180x180 PNG and not the SVG that used to be here: iOS Safari silently
       * ignores an SVG apple-touch-icon and falls back to a screenshot of the page.
       * That file is deliberately full-bleed and un-rounded even though it is the same
       * tile — iOS applies its own squircle mask, so a pre-rounded source gets
       * rounded twice and shows pale wedges in the corners.
       */
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: "180x180" },
      // Gives Android/Chrome the maskable icon and the standalone display mode; without
      // it an installed shortcut gets a shrunken favicon in a grey circle.
      { rel: "manifest", href: "/site.webmanifest" },
    ],
  }),
  shellComponent: RootShell,
  component: RootComponent,
  notFoundComponent: NotFoundComponent,
  errorComponent: ErrorComponent,
});

function RootShell({ children }: { children: ReactNode }) {
  return (
    /*
     * `className="dark"` is the server's guess, not the final answer, and the two
     * can legitimately differ: the real choice lives in a cookie the script below
     * reads, and a "system" choice cannot be resolved server-side at all, since
     * prefers-color-scheme is only knowable in the browser. React would flag that
     * as a hydration mismatch on this element, so it is suppressed here — narrowly,
     * on <html> only, where the script is the intended author.
     *
     * Dark specifically, because styles.css keeps the dark palette on `:root`: this
     * markup therefore paints correctly even if the script never runs.
     */
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        {/*
         * Ahead of <HeadContent /> and deliberately not deferred. This has to
         * execute before the body paints, otherwise a light-mode user gets one
         * dark frame first — the flash this whole arrangement exists to avoid.
         */}
        <script dangerouslySetInnerHTML={{ __html: themeInitScript }} />
        <HeadContent />
      </head>
      <body>
        {children}
        <Scripts />
      </body>
    </html>
  );
}

function RootComponent() {
  const { queryClient } = Route.useRouteContext();

  return (
    <ThemeProvider>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <AuthGate>
            {/* First focusable thing in the document, which is the only position that
                makes a skip link do its job. */}
            <SkipToContent />
            {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
            <Outlet />
          </AuthGate>
        </AuthProvider>
        {/*
         * `mobileOffset.bottom` clears MobileTabBar, which is `fixed bottom-0` below
         * md — without it a toast lands on top of the tab bar and covers the primary
         * navigation while it is up. 5rem is the bar plus a gap; the safe-area inset
         * is added on top because the bar itself is padded by it.
         *
         * This is the one genuinely floating element in the tree and it stays: a
         * toast is transient feedback for an action the user just took, not
         * decoration. Nothing else here floats.
         */}
        <Toaster mobileOffset={{ bottom: "calc(5rem + env(safe-area-inset-bottom))" }} />
      </QueryClientProvider>
    </ThemeProvider>
  );
}
