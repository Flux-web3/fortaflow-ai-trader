import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { useReveal } from "./useReveal";

/**
 * Shared furniture for the landing sections.
 *
 * These exist so the sections agree on vertical rhythm, heading scale and the
 * "this is not real data" marker without each one re-deciding. Anything visual that
 * appears in more than one section belongs here; anything specific to one section
 * stays in that section's file.
 *
 * ── THE LANDING TYPE LADDER ────────────────────────────────────────────────────
 *
 * The landing pages are the one deliberate exception to the app's named type roles
 * (`type-page-title`, `type-section-title`, `type-value`, `type-meta`). Those roles
 * are 20px, 16px and 13px — sized for a dense research terminal where a screen holds
 * forty labelled figures. A marketing page has one argument per screen, so it needs a
 * wider ladder, and forcing `type-page-title` onto a hero headline would shrink it by
 * more than half. Six rungs, and nothing between them:
 *
 *   PAGE TITLE   text-4xl md:text-5xl   the single <h1>, Hero only
 *   SECTION      text-3xl md:text-4xl   every <h2>, via `SectionHeading`
 *   LEAD         text-base md:text-lg   the paragraph under a section <h2>
 *                                       (Hero's lead is one rung up: text-lg md:text-xl)
 *   BLOCK        text-lg md:text-xl     a pull quote holding half a contrast row
 *   CARD         text-base              every card <h3>
 *   BODY         text-sm                card prose, list rows, footnotes
 *   FINE PRINT   text-xs                disclaimers and legal microcopy
 *   MICRO-LABEL  label-caps             the 11px caps label above a figure
 *
 * `type-value` and `type-meta` are still correct *inside* a recreated product surface
 * — a `DemoCard` is imitating the app, so it should use the app's scale. They are
 * wrong for the page's own prose. `LegalLayout` is app-adjacent and uses the named
 * roles throughout, not this ladder.
 *
 * Off-scale literals (`text-[11px]`, `text-[12px]`, `text-[13px]`) are not a seventh
 * rung. Note that `cn()` is `twMerge`, which cannot tell that a custom `@utility`
 * name is a font size — so replacing one of those literals means deleting it, not
 * appending the token beside it.
 */

/**
 * A page section with its own reveal-on-scroll wrapper.
 *
 * `id` and `labelledBy` are separate props because the anchor target and the
 * accessible name are different jobs: the nav scrolls to `id`, while screen readers
 * take the name from the `<h2>` that `labelledBy` points at. Passing one string for
 * both would work until a section needs an anchor that isn't its heading.
 */
export function Section({
  id,
  labelledBy,
  children,
  className,
  tone = "base",
}: {
  id?: string;
  labelledBy: string;
  children: ReactNode;
  className?: string;
  tone?: "base" | "alt";
}) {
  const { ref, shown } = useReveal<HTMLElement>();
  return (
    <section
      ref={ref}
      {...(id ? { id } : {})}
      aria-labelledby={labelledBy}
      className={cn(
        "scroll-mt-20 px-5 py-20 md:px-8 md:py-28",
        tone === "alt" ? "bg-surface-container-low" : "bg-background",
        // The reveal is a transform+opacity pair only — no layout properties — so it
        // stays on the compositor and cannot reflow the page mid-scroll.
        "transition-all duration-700 ease-out",
        shown ? "translate-y-0 opacity-100" : "translate-y-4 opacity-0",
        className,
      )}
    >
      <div className="mx-auto w-full max-w-6xl">{children}</div>
    </section>
  );
}

/** Small uppercase eyebrow above a section heading. */
export function Eyebrow({ children }: { children: ReactNode }) {
  // Grey, not purple. Every small uppercase label in the product reads the same
  // way now, and purple is reserved for fills, strokes and the mark — so the
  // eyebrow stops competing with the heading it is introducing.
  return <p className="label-caps mb-3 text-on-surface-variant">{children}</p>;
}

/**
 * The icon tile that sits above a card title.
 *
 * Three sections were each improvising this at three sizes, and one of them filled it
 * with `bg-primary/10` — a wash that composites to 1.21:1 against the card in dark and
 * 1.17:1 in light, so it read as neither a fill nor an edge in either scheme while
 * still spending the page's accent budget.
 *
 * What actually separates the tile is a real surface step: `check-palette.mjs` measures
 * container -> container-high at OKLab dL 0.040, which is comfortably perceptible, with
 * the hairline border as reinforcement rather than as the whole boundary. Hence
 * `surface-container-high` and not `surface-container` — landing cards are filled at
 * `surface-container` so they survive both section tones, and a tile painted level with
 * its own card is just a border.
 *
 * The accent stays on the glyph, where it is a non-text graphic at full strength
 * (primary vs container measures 10.13:1) instead of a tint nobody can see.
 */
export function IconTile({ icon: Icon, className }: { icon: LucideIcon; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn(
        "inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-outline-variant bg-surface-container-high text-primary",
        className,
      )}
    >
      <Icon className="h-5 w-5" strokeWidth={1.75} />
    </span>
  );
}

/** The standard section heading block: eyebrow, h2, and an optional lead paragraph. */
export function SectionHeading({
  id,
  eyebrow,
  title,
  lead,
  align = "left",
  className,
}: {
  id: string;
  eyebrow?: string;
  title: ReactNode;
  lead?: ReactNode;
  align?: "left" | "center";
  className?: string;
}) {
  return (
    <div
      className={cn(align === "center" ? "mx-auto max-w-2xl text-center" : "max-w-2xl", className)}
    >
      {eyebrow ? <Eyebrow>{eyebrow}</Eyebrow> : null}
      <h2
        id={id}
        className="font-display text-3xl font-bold tracking-tight text-balance text-on-surface md:text-4xl"
      >
        {title}
      </h2>
      {lead ? (
        <p className="mt-4 text-base leading-relaxed text-pretty text-on-surface-variant md:text-lg">
          {lead}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The mandatory "this is demo data" marker.
 *
 * Every product visual on the page carries one of these. It is not decoration and it
 * is not optional — the client requirement is that no number on the page can be
 * mistaken for a real result, so the chip is small but always present and always
 * legible. Default copy is "Illustrative"; the fuller "Illustrative demo data" is
 * available where a caption has room.
 */
export function IllustrativeChip({
  label = "Illustrative",
  className,
}: {
  label?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "label-caps inline-flex items-center gap-1.5 rounded-full border border-outline-variant bg-surface-container-highest px-2.5 py-1 text-on-surface-variant",
        className,
      )}
    >
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-primary/70" />
      {label}
    </span>
  );
}

/**
 * The product-visual card shell. A titled panel with the illustrative chip pinned to
 * its header, so every recreated product surface on the page shares one frame and one
 * demo-data marker rather than each section improvising both.
 *
 * The fill is `surface-container` and not `surface-container-low` on purpose. Sections
 * alternate between `background` and `surface-container-low`, and a card painted at
 * either of those levels disappears entirely on the section that happens to match it.
 * Sitting one step above both means the card reads as raised wherever it is dropped,
 * so `LandingPage` can reorder or re-tone sections without any card silently going
 * flat. Nested `MetricCard`s share this fill but carry their own borders, which is
 * what keeps them legible inside it.
 */
export function DemoCard({
  title,
  eyebrow,
  chipLabel,
  children,
  className,
  headerRight,
}: {
  title?: ReactNode;
  eyebrow?: ReactNode;
  chipLabel?: string;
  children: ReactNode;
  className?: string;
  headerRight?: ReactNode;
}) {
  return (
    <div
      className={cn(
        // rounded-lg to match Panel, the real product surface this frame is imitating
        // — the new direction is minimal radius, and a 2xl corner on a landing mock of
        // a lg-cornered panel misrepresented it. shadow-elevation-1 rather than
        // shadow-sm: Tailwind's default shadow is a black wash, which does nothing on
        // a near-black canvas. The token is tuned for both schemes.
        "rounded-lg border border-outline-variant bg-surface-container p-4 shadow-[var(--shadow-elevation-1)] md:p-6",
        className,
      )}
    >
      {/* Stacked below `sm`, side by side above it. The right-hand cluster is `shrink-0` —
          it has to be, a status pill and a demo-data marker that shrink become unreadable —
          but on a phone that fixed 223px against a 246px row left the title 11 real pixels,
          4% of itself: "Candidate: RSI reversion · EUR/USD · H1" rendered as one ellipsis.
          The card's own identity was the only thing on the row losing the fight. Giving the
          title the full width at base and dropping the cluster onto its own line costs ~28px
          of card height on a phone and takes the title from 4% to 91% at 320 and to whole at
          390. `items-start` is kept on both axes so the eyebrow's cap-line still sets the
          row's top edge rather than the pill's taller pill-shape. */}
      <div className="mb-4 flex flex-col items-start gap-2 sm:flex-row sm:justify-between sm:gap-3">
        <div className="min-w-0 max-w-full">
          {eyebrow ? <p className="label-caps text-on-surface-variant">{eyebrow}</p> : null}
          {title ? (
            <p className="mt-1 truncate font-display text-sm font-semibold text-on-surface">
              {title}
            </p>
          ) : null}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {headerRight}
          <IllustrativeChip {...(chipLabel ? { label: chipLabel } : {})} />
        </div>
      </div>
      {children}
    </div>
  );
}

/**
 * An in-page anchor that scrolls smoothly.
 *
 * The `href` is a genuine fragment, not `#`, so the link works with JS disabled, is
 * middle-clickable, shows a real target in the status bar, and updates the address
 * bar. The click handler is a progressive enhancement on top of that — it only
 * intercepts when it can find the target element, and it drops back to instant
 * scrolling under `prefers-reduced-motion`, where a long smooth scroll is exactly the
 * kind of motion the user asked not to see.
 */
export function AnchorLink({
  to,
  children,
  className,
  onNavigate,
  current = false,
}: {
  to: string;
  children: ReactNode;
  className?: string;
  onNavigate?: () => void;
  /** Marks this as the section currently under the reading position. */
  current?: boolean;
}) {
  return (
    <a
      href={`#${to}`}
      // "location" rather than "page": the target is a region of the document already
      // open, not a different page. Screen readers announce it as the current position,
      // which is the information the visual underline carries.
      {...(current ? { "aria-current": "location" as const } : {})}
      className={cn(
        "rounded-sm transition-colors focus-visible:ring-1 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      onClick={(event) => {
        const target = document.getElementById(to);
        if (!target) return; // let the browser handle it
        event.preventDefault();
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
        // Keep the fragment in the URL even though default navigation was prevented,
        // so the position is shareable and the back button behaves.
        window.history.replaceState(null, "", `#${to}`);
        onNavigate?.();
      }}
    >
      {children}
    </a>
  );
}

/** The real FortaFlow accounts. No member or follower counts are shown anywhere —
 *  there are none to honestly quote yet. */
export const SOCIALS = [
  { name: "LinkedIn", href: "https://www.linkedin.com/company/fortaflow/" },
  { name: "X", href: "https://x.com/FortaFLow" },
  { name: "Discord", href: "https://discord.gg/Kqc5kXHkGa" },
] as const;

/**
 * In-page nav targets for the top bar, in the order the sections appear.
 *
 * That ordering is the point. These four used to read Product · How it works ·
 * Features · Community, which walked the visitor 9th → 3rd → 4th → 10th down a
 * ten-section page: a bar whose left-to-right order contradicts the page's
 * top-to-bottom order gives the reader no model of where anything is.
 *
 * "Community" is gone. It pointed at the closing band, whose heading is "Stop
 * guessing. Start testing." — a signup CTA the bar's own Get Started button already
 * covers, so the link announced a region it did not describe. `markets` takes the
 * fourth slot instead; the anchor already existed and nothing but the footer reached
 * it.
 *
 * The footer keeps its own hand-written columns rather than mapping this list. It
 * groups links under headings and would otherwise render a "Product" link inside a
 * column already headed Product, so the two are related by convention, not by code.
 */
export const NAV_SECTIONS = [
  { id: "how", label: "How it works" },
  { id: "features", label: "Features" },
  { id: "markets", label: "Markets" },
  { id: "product", label: "Product" },
] as const;
