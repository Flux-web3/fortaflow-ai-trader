import { useId } from "react";
import { cn } from "@/lib/utils";

/**
 * The FortaFlow brand mark, and the wordmark that sits beside it.
 *
 * Before this existed the app borrowed lucide's `Droplet` in a filled circle,
 * which is a placeholder rather than a mark: it belongs to no product in
 * particular and says nothing about this one.
 *
 * The glyph is an "F" whose middle arm lifts off into a trend line — the two
 * halves of the name in one shape. `Forta` is the fixed part, a strategy written
 * down and held to; `Flow` is what it produces once it runs.
 */

/**
 * The mark on its own. Sizes with `className` (`h-9 w-9`, `h-11 w-11`, …); the
 * glyph is stroked on a 32-unit grid rather than filled, so the optical weight
 * holds from a 16px favicon up to the login header instead of thinning out and
 * breaking up the way scaled-down filled paths do.
 *
 * Colour comes from the token set, never literals — but by two different routes,
 * because the two cases have different constraints. The glyph rides on
 * `currentColor`, so a caller can recolour it with any text utility. The gradient
 * stops have to go through `style`: `var()` is substituted in CSS declarations
 * but *not* in SVG presentation attributes, so `stopColor="var(--primary)"` as an
 * attribute parses as an invalid colour and silently renders black.
 */
export function FortaFlowMark({ className }: { className?: string | undefined }) {
  // The sign-in page paints a mark twice — once in the desktop panel, once in the
  // mobile header — so a hardcoded gradient id would put duplicate ids in the
  // document and aim both fills at whichever one the parser reached first.
  // useId() can contain colons, which are legal in an id but ambiguous inside a
  // url() reference, so keep only the characters that are safe in both.
  const gradient = `fortaflow-mark-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;

  return (
    <svg
      viewBox="0 0 32 32"
      role="img"
      aria-label="FortaFlow"
      className={cn("h-10 w-10 shrink-0 text-on-primary", className)}
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="32" y2="32" gradientUnits="userSpaceOnUse">
          <stop offset="0" style={{ stopColor: "var(--primary)" }} />
          <stop offset="1" style={{ stopColor: "var(--secondary)" }} />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill={`url(#${gradient})`} />
      <g
        fill="none"
        stroke="currentColor"
        strokeWidth="3.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {/* Top arm and spine, drawn as one stroke so the corner joins cleanly. */}
        <path d="M22.5 9.5H10V23" />
        {/* The middle arm, lifting away to the right. */}
        <path d="M10 18.4 18.6 12.9" />
      </g>
    </svg>
  );
}

/**
 * "FortaFlow" set as a two-tone wordmark: the held part in the surface colour,
 * the part that moves in the accent. Split with an inline span rather than two
 * elements so it stays one selectable, copyable word.
 */
export function FortaFlowWordmark({ className }: { className?: string | undefined }) {
  return (
    <span
      className={cn("font-display text-2xl font-bold tracking-tight text-on-surface", className)}
    >
      Forta<span className="text-primary">Flow</span>
    </span>
  );
}
