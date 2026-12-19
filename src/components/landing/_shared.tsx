import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { useReveal } from "./useReveal";

/**
 * Shared furniture for the landing sections.
 *
 * ── LAYOUT ─────────────────────────────────────────────────────────────────────
 * One measure (`max-w-6xl`) and one gutter (`px-5 md:px-8`) for every section, the nav
 * and the footer, so the whole page shares two vertical lines. Sections are separated by
 * a full-bleed hairline and generous padding rather than by alternating background
 * slabs: the page reads as one continuous document, not a stack of boxes.
 *
 * ── THE LANDING TYPE LADDER ────────────────────────────────────────────────────
 * The public page is the one deliberate exception to the app's named type roles, which
 * are sized for a dense research terminal. Rungs, and nothing between them:
 *
 *   DISPLAY      text-4xl sm:text-5xl lg:text-[3.5rem]   the single <h1>, Hero only
 *   SECTION      text-3xl md:text-[2.5rem]               every <h2>, via SectionHeading
 *   LEAD         text-base md:text-lg                    the paragraph under an <h2>
 *   CARD         text-base / text-lg                     <h3>
 *   BODY         text-sm                                 prose, list rows
 *   FINE PRINT   text-xs                                 disclaimers
 *   MICRO-LABEL  label-caps                              the 11px caps label
 *
 * Inside a recreated product surface (`ProductFrame`) the app's own roles
 * (`type-value`, `type-meta`, `type-metric`) are correct, because that frame is
 * imitating the app.
 */

/**
 * In-page targets for the top bar and footer, in page order. The bar's left-to-right
 * order matches the page's top-to-bottom order so the reader gets a model of the page.
 */
export const NAV_SECTIONS = [
  { id: "workflow", label: "Workflow" },
  { id: "capabilities", label: "Capabilities" },
  { id: "methodology", label: "Methodology" },
  { id: "roadmap", label: "Roadmap" },
] as const;

/** The real FortaFlow accounts. No member or follower counts — there are none to quote. */
export const SOCIALS = [
  { name: "LinkedIn", href: "https://www.linkedin.com/company/fortaflow/" },
  { name: "X", href: "https://x.com/FortaFLow" },
  { name: "Discord", href: "https://discord.gg/Kqc5kXHkGa" },
] as const;

/** The page gutter and measure, shared by every band so all of them align. */
export function Container({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className="px-5 md:px-8">
      <div className={cn("mx-auto w-full max-w-6xl", className)}>{children}</div>
    </div>
  );
}

/**
 * A page section with a reveal-on-scroll entrance. `id` is the anchor target and
 * `labelledBy` the accessible name — separate jobs, so separate props.
 */
export function Section({
  id,
  labelledBy,
  children,
  className,
  band = false,
}: {
  id?: string;
  labelledBy: string;
  children: ReactNode;
  className?: string;
  /** A recessed band (lowest container) for the one or two sections that need weight. */
  band?: boolean;
}) {
  const { ref, shown } = useReveal<HTMLDivElement>();
  return (
    <section
      {...(id ? { id } : {})}
      aria-labelledby={labelledBy}
      className={cn(
        "scroll-mt-16 border-t border-outline-variant py-20 md:py-28",
        band ? "bg-surface-container-lowest" : "bg-background",
        className,
      )}
    >
      <Container>
        {/* The reveal is transform + opacity only, so it cannot reflow the page. */}
        <div
          ref={ref}
          className={cn(
            "transition-[opacity,transform] duration-700 ease-out",
            shown ? "translate-y-0 opacity-100" : "translate-y-4 opacity-0",
          )}
        >
          {children}
        </div>
      </Container>
    </section>
  );
}

/** Small uppercase eyebrow with a short azure rule — the page's one recurring accent. */
export function Eyebrow({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p className={cn("label-caps flex items-center gap-2 text-on-surface-variant", className)}>
      <span aria-hidden className="h-px w-5 bg-primary" />
      {children}
    </p>
  );
}

/** Eyebrow, <h2> and optional lead. */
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
      {eyebrow ? (
        <Eyebrow className={cn("mb-4", align === "center" && "justify-center")}>{eyebrow}</Eyebrow>
      ) : null}
      <h2
        id={id}
        className="font-display text-3xl font-semibold tracking-[-0.025em] text-balance text-on-surface md:text-[2.5rem] md:leading-[1.1]"
      >
        {title}
      </h2>
      {lead ? (
        <p className="mt-5 text-base leading-relaxed text-pretty text-on-surface-variant md:text-lg">
          {lead}
        </p>
      ) : null}
    </div>
  );
}

/**
 * The mandatory "this is not real data" marker. Every product visual on the page
 * carries one; no number on the page may be mistaken for a real result.
 */
export function IllustrativeChip({
  label = "Illustrative data",
  className,
}: {
  label?: string;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "label-caps inline-flex shrink-0 items-center gap-1.5 rounded-full border border-outline-variant bg-surface-container-high px-2.5 py-1 text-on-surface-variant",
        className,
      )}
    >
      <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-warning" />
      {label}
    </span>
  );
}

/**
 * The frame every recreated product surface sits in: a title bar with a breadcrumb,
 * optional status and the illustrative marker, then the content. One frame, so every
 * visual on the page reads as the same product.
 */
export function ProductFrame({
  crumbs,
  status,
  children,
  className,
  bodyClassName,
}: {
  crumbs: ReadonlyArray<string>;
  status?: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
}) {
  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl border border-outline-variant bg-surface-container-low shadow-[var(--shadow-elevation-3)]",
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-outline-variant bg-surface-container-lowest px-4 py-2.5">
        <p className="flex min-w-0 items-center gap-1.5 type-meta text-on-surface-variant">
          {crumbs.map((crumb, i) => (
            <span key={crumb} className="flex min-w-0 items-center gap-1.5">
              {i > 0 ? <span aria-hidden>/</span> : null}
              <span className={cn("truncate", i === crumbs.length - 1 && "text-on-surface")}>
                {crumb}
              </span>
            </span>
          ))}
        </p>
        <div className="flex items-center gap-2">
          {status}
          <IllustrativeChip />
        </div>
      </div>
      <div className={cn("p-4 md:p-5", bodyClassName)}>{children}</div>
    </div>
  );
}

/**
 * An in-page anchor that scrolls smoothly. The `href` is a genuine fragment, so the link
 * works without JS and is middle-clickable; the handler is progressive enhancement and
 * falls back to instant scrolling under `prefers-reduced-motion`.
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
  current?: boolean;
}) {
  return (
    <a
      href={`#${to}`}
      {...(current ? { "aria-current": "location" as const } : {})}
      className={cn(
        "rounded-sm transition-colors focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
        className,
      )}
      onClick={(event) => {
        const target = document.getElementById(to);
        if (!target) return;
        event.preventDefault();
        const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
        target.scrollIntoView({ behavior: reduced ? "auto" : "smooth", block: "start" });
        window.history.replaceState(null, "", `#${to}`);
        onNavigate?.();
      }}
    >
      {children}
    </a>
  );
}
