import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { Info } from "lucide-react";
import { FortaFlowLockup } from "@/components/brand/FortaFlowLogo";

/**
 * The shell both legal pages sit in.
 *
 * A shared layout rather than two hand-built pages because the one thing these
 * documents have to get right is looking like the same document. A privacy policy
 * whose headings are a different size from the terms it is linked to reads as two
 * drafts by two people, which is exactly the impression a legal page cannot afford.
 * The `Section` helper below exists for the same reason and is the only sanctioned
 * way either page opens a heading.
 *
 * There is no `@tailwindcss/typography` in this project and this is not the place to
 * add one — a `prose` class would bring its own type scale and colour decisions and
 * override the token set everywhere else in the app agrees on. Instead these pages use
 * the app's own named type roles — `type-page-title`, `type-section-title`,
 * `type-value` — which is the whole point of having them: a legal page reached from
 * inside the product should be set at the product's scale, not at the landing page's
 * wider marketing ladder. Each role already carries family, size, line-height,
 * tracking and weight, so nothing here restates those; the remaining rhythm is
 * `space-y-*` on the section and `text-on-surface-variant` for body against
 * `text-on-surface` for headings.
 *
 * `max-w-3xl` on the article and not the page: 65-75 characters is the measure prose
 * is comfortable at, and these are documents someone may actually have to read a
 * screenful of. The header and footer share the same constraint so the lockup lines
 * up with the first paragraph rather than floating out at the window edge.
 */

/** A bulleted list at the same measure and colour as the paragraphs around it. */
export function LegalList({ children }: { children: ReactNode }) {
  // Markers at full `on-surface-variant`, not `/50`. At half opacity they composite to
  // 2.33:1 against the light-scheme canvas, under the 3:1 that a non-text graphic
  // carrying structure needs (1.4.11) — and the marker is the only thing telling a
  // sighted reader where one clause ends and the next begins.
  return <ul className="ml-5 list-disc space-y-2 marker:text-on-surface-variant">{children}</ul>;
}

/**
 * The link treatment, matching the `inlineAction` rule the auth screen settled on:
 * brand blue is reserved for accents, strokes and the mark, so a link is white-and-semibold
 * with an underline that is always painted and only brightens on hover. Weight and
 * colour alone do not mark a link sitting in a grey sentence, and a legal page is the
 * last place to make someone hunt for the one they need.
 *
 * Both consumers are the footer nav, hence `min-h-11`: as bare inline text these were
 * ~20px tall, half the 44px comfortable target, and they are the only navigation on
 * the page.
 */
const legalLink =
  "inline-flex min-h-11 items-center rounded-sm font-semibold text-on-surface underline decoration-outline underline-offset-2 transition-colors hover:decoration-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function LegalLayout({
  title,
  lastUpdated,
  children,
}: {
  title: string;
  lastUpdated: string;
  children: ReactNode;
}) {
  // Which of the two documents is on screen, so the footer can offer the other one
  // rather than a dead link to itself. Derived from the title because that is the
  // only thing distinguishing them and it saves both pages passing a redundant prop.
  const isPrivacy = title.toLowerCase().includes("privacy");

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b border-outline-variant bg-surface-container-low">
        <div className="mx-auto max-w-3xl px-6 py-6">
          {/* Back to the landing page, not to the app: a signed-out visitor who
              followed the footer link from `/` has no session to return to, and the
              lockup is the only thing on the page that says whose policy this is. */}
          <Link
            to="/"
            className="inline-flex min-h-11 items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <FortaFlowLockup markClassName="h-8 w-8" wordmarkClassName="text-lg" />
          </Link>
        </div>
      </header>

      <main className="mx-auto max-w-3xl px-6 pb-24 pt-12">
        {/* The app's named type roles, not the landing ladder. These pages are read
            from inside the product as often as from the marketing footer, so they use
            `type-page-title` / `type-section-title` / `type-value` — each of which
            already carries family, size, line-height, tracking and weight, so nothing
            else here sets those. A 34px marketing headline on a document that has to
            match the app's own scale was the wrong loudness. */}
        <h1 className="type-page-title text-on-surface">{title}</h1>
        <p className="label-caps mt-3 text-on-surface-variant">Last updated {lastUpdated}</p>

        {/* Said once, at the top, before anything that sounds like a legal
            undertaking. This document was written by the people who built the app
            from what the app actually does — which makes it accurate about the
            software and no substitute for a lawyer's review, and pretending
            otherwise would be the one genuinely dishonest thing a page like this
            can do. */}
        <div className="mt-8 flex items-start gap-3.5 rounded-xl border border-outline-variant bg-surface-container p-4">
          <Info className="mt-0.5 h-[18px] w-[18px] shrink-0 text-secondary" aria-hidden="true" />
          <div className="type-value space-y-2 text-on-surface-variant">
            <p>
              <span className="font-semibold text-on-surface">
                This document has not been reviewed by a lawyer.
              </span>{" "}
              It is published for transparency about how FortaFlow actually works, and it is not
              legal advice. Where it is incomplete, that is because FortaFlow is early in its
              development, not because something is being withheld.
            </p>
            <p>
              FortaFlow is a research, backtesting and journaling tool. It does not provide
              financial, investment or tax advice, it is not a broker or an exchange, and it does
              not execute trades.
            </p>
          </div>
        </div>

        <article className="mt-12">{children}</article>
      </main>

      <footer className="border-t border-outline-variant bg-surface-container-low">
        <div className="mx-auto flex max-w-3xl flex-col gap-3 px-6 py-8 sm:flex-row sm:items-center sm:justify-between">
          <p className="type-value text-on-surface-variant">
            Research and journaling tool. Not financial advice.
          </p>
          <nav className="flex items-center gap-5 type-value" aria-label="Legal pages">
            {/* The sibling document, because someone who has just read one of these
                is the most likely person in the app to want the other. */}
            {isPrivacy ? (
              <Link to="/terms" className={legalLink}>
                Terms of Service
              </Link>
            ) : (
              <Link to="/privacy" className={legalLink}>
                Privacy Policy
              </Link>
            )}
            <Link
              to="/"
              className="inline-flex min-h-11 items-center rounded-sm text-on-surface-variant transition-colors hover:text-on-surface focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Home
            </Link>
          </nav>
        </div>
      </footer>
    </div>
  );
}

/** A heading plus its body at a fixed rhythm, so both documents break identically. */
export function Section({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="mt-10 first:mt-0">
      <h2 className="type-section-title text-on-surface">{heading}</h2>
      <div className="type-value mt-3 space-y-3 text-on-surface-variant">{children}</div>
    </section>
  );
}
