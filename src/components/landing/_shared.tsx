import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useReveal } from "./useReveal";

/**
 * Shared furniture for the landing sections.
 *
 * These exist so thirteen sections agree on vertical rhythm, heading scale and the
 * "this is not real data" marker without each one re-deciding. Anything visual that
 * appears in more than one section belongs here; anything specific to one section
 * stays in that section's file.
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
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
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
}: {
  to: string;
  children: ReactNode;
  className?: string;
  onNavigate?: () => void;
}) {
  return (
    <a
      href={`#${to}`}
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

/** In-page nav targets, shared by the top bar and the footer so they cannot drift. */
export const NAV_SECTIONS = [
  { id: "product", label: "Product" },
  { id: "how", label: "How it works" },
  { id: "features", label: "Features" },
  { id: "about", label: "Community" },
] as const;
