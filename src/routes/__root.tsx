import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  Outlet,
  Link,
  createRootRouteWithContext,
  useRouter,
  HeadContent,
  Scripts,
} from "@tanstack/react-router";
import { useEffect, type ReactNode } from "react";

import appCss from "../styles.css?url";
import { reportLovableError } from "../lib/lovable-error-reporting";
import { AuthGate } from "@/lib/auth/AuthGate";
import { AuthProvider } from "@/lib/auth/AuthProvider";
import { DARK_THEME_COLOR, ThemeProvider, themeInitScript } from "@/lib/theme/ThemeProvider";
import { Toaster } from "@/components/ui/sonner";

function NotFoundComponent() {
  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-7xl font-bold text-foreground">404</h1>
        <h2 className="mt-4 text-xl font-semibold text-foreground">Page not found</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          The page you're looking for doesn't exist or has been moved.
        </p>
        <div className="mt-6">
          <Link
            to="/"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Go home
          </Link>
        </div>
      </div>
    </div>
  );
}

function ErrorComponent({ error, reset }: { error: Error; reset: () => void }) {
  console.error(error);
  const router = useRouter();
  useEffect(() => {
    reportLovableError(error, { boundary: "tanstack_root_error_component" });
  }, [error]);

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-4">
      <div className="max-w-md text-center">
        <h1 className="text-xl font-semibold tracking-tight text-foreground">
          This page didn't load
        </h1>
        <p className="mt-2 text-sm text-muted-foreground">
          Something went wrong on our end. You can try refreshing or head back home.
        </p>
        <div className="mt-6 flex flex-wrap justify-center gap-2">
          <button
            onClick={() => {
              router.invalidate();
              reset();
            }}
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90"
          >
            Try again
          </button>
          <a
            href="/"
            className="inline-flex items-center justify-center rounded-md border border-input bg-background px-4 py-2 text-sm font-medium text-foreground transition-colors hover:bg-accent"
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
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "FortaFlow — Trading Strategy Intelligence" },
      {
        name: "description",
        content:
          "Document, backtest and improve trading strategies with structured logic and AI analysis.",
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
       * silently the day it is wrong. If a specific crawler ever refuses this, the fix
       * is a build-time VITE_SITE_URL prefix, not a hardcoded hostname.
       */
      { property: "og:image", content: "/og-image.png" },
      { property: "og:image:width", content: "1200" },
      { property: "og:image:height", content: "630" },
      { property: "og:image:alt", content: "FortaFlow" },
      { name: "twitter:image", content: "/og-image.png" },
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
            {/* Required: nested routes render here. Removing <Outlet /> breaks all child routes. */}
            <Outlet />
          </AuthGate>
        </AuthProvider>
        <Toaster />
      </QueryClientProvider>
    </ThemeProvider>
  );
}
