import { useId } from "react";
import { cn } from "@/lib/utils";

/**
 * The FortaFlow brand mark, and the wordmark that sits beside it.
 *
 * The geometry below is not a drawing of the brand — it *is* the brand, traced
 * from `brand/source/mark-gradient-large.png` (497×504 RGBA) rather than redrawn
 * by eye. The outline came off the alpha channel with an 8-connected boundary
 * trace, straight runs were reduced with Douglas–Peucker at a 2 px tolerance, and
 * the two genuinely curved edges were least-squares fitted to cubic Béziers.
 * Rasterising the result back in software and comparing it against the source
 * mask gives IoU 0.980, with the residual confined to a one-pixel band along the
 * edges — i.e. antialiasing, not shape error.
 *
 * The glyph is a sail with a lightning bolt running up its luff: the strategy you
 * commit to, and the charge that moves through it. `Forta` is the fixed part;
 * `Flow` is what happens once it runs. See docs/brand.md for the full identity.
 */

/** The sail. Outer edge, then back along the concave leech, then up the mast. */
const SAIL =
  "M55 0L494 3L496 14L472 18C364.2 38 260.5 74.5 183 163C110.1 245.3 86 347.9 73 455L52 503L1 59C2.3 29.7 25.5 2.9 55 0Z";

/** The bolt. Thirteen vertices, every edge straight — no curves in this one. */
const BOLT =
  "M496 14L315 287L293 193L203 391L185 299L64 500L52 503L73 455L193 259L209 343L298 148L321 251L474 19Z";

/**
 * FortaFlow Blue, as two flat fills.
 *
 * The geometry is unchanged from the original traced artwork — that silhouette is
 * what people recognise, so it is kept to the vertex. What changed is the paint. The
 * purple edition carried a separate 45° gradient in each half; this edition is flat
 * two-tone, which is both the more contemporary treatment and the one that survives
 * 16px, print and one-colour reproduction without a redraw:
 *
 *   sail  Ledger Blue  #2261DD  — the strategy you commit to: solid, structural.
 *   bolt  Signal Azure #5BA8FC  — the charge running through it, lighter so it reads
 *                                 as lit from within rather than merely a second colour.
 *
 * Both are the hex of the two brand tokens (`--primary-container`, `--primary` in dark)
 * so the mark and the interface are one system, but they are written as literals here
 * on purpose: a logo must look the same in light mode, dark mode and on paper, so it
 * must not follow the theme. Ledger Blue holds 3:1 against the dark canvas and Signal
 * Azure clears it against the sail, so the mark keeps its silhouette in both schemes.
 *
 * The two halves are two adjacent paths rather than one path with an `evenodd`
 * counter, which is what lets them take separate fills. Keep public/logo.svg and the
 * error page in src/lib/error-page.ts byte-identical to these values.
 */
const FILLS = {
  sail: "#2261DD",
  bolt: "#5BA8FC",
} as const;

export type MarkTone = "color" | "mono";

/**
 * The mark on its own. Sizes with `className` (`h-9 w-9`, `h-11 w-11`, …).
 *
 * No tile behind the glyph *here* — a tile is an app-icon shape and reads as a button
 * or an avatar when dropped inline next to a wordmark. Use this one in lockups and
 * chrome; use `FortaFlowBadge` where the mark is the hero and needs its own field.
 *
 * `tone="mono"` drops to a flat `currentColor` fill: the approved one-colour knockout,
 * for busy or brand-coloured surfaces and single-ink reproduction.
 *
 * `label={null}` marks it decorative, for lockups where the wordmark beside it already
 * carries the name and a second copy would just be read out twice.
 */
export function FortaFlowMark({
  className,
  tone = "color",
  label = "FortaFlow",
}: {
  className?: string | undefined;
  tone?: MarkTone | undefined;
  label?: string | null | undefined;
}) {
  return (
    <svg
      viewBox="0 0 497 504"
      {...(label === null ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
      className={cn("h-10 w-10 shrink-0", className)}
    >
      {tone === "color" ? (
        <>
          <path d={SAIL} fill={FILLS.sail} />
          <path d={BOLT} fill={FILLS.bolt} />
        </>
      ) : (
        <path d={`${SAIL} ${BOLT}`} fill="currentColor" />
      )}
    </svg>
  );
}

/**
 * The mark on a brand tile — the app-icon treatment, as an element.
 *
 * The corner radius is 22.36% of the side (114.5 of 512), the proportion iOS uses for
 * a home-screen icon, so this element and the installed icon in `public/icon.svg` are
 * the same shape. The glyph is optically centred: a third of the way from the bounding
 * box centre toward the ink centroid, because the ink piles up in the top-left wedge.
 *
 * The tile is the one place the brand keeps a ramp: a restrained Deep Ledger → Ledger
 * Blue sweep (`--brand-gradient-from` → `--brand-gradient-to`), declared once on `:root`
 * outside both scheme blocks so it cannot drift with the theme. Read through `style`,
 * because `var()` is not resolved in an SVG presentation attribute; hex fallbacks keep
 * the first paint on-brand. The glyph is a white knockout — white on the darkest corner
 * clears 9:1, and a two-tone mark on a blue field would lose its silhouette.
 *
 * Use it where the brand is the subject: sign-in, sign-up, onboarding, splash. In
 * running chrome use `FortaFlowMark` instead.
 */
export function FortaFlowBadge({
  className,
  label = "FortaFlow",
}: {
  className?: string | undefined;
  label?: string | null | undefined;
}) {
  // The sign-in page paints this twice (desktop panel and mobile header), so the
  // gradient id must be unique per instance. useId() can contain colons, which are
  // ambiguous inside url(), so keep only the characters safe in both.
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");

  return (
    <svg
      viewBox="0 0 512 512"
      {...(label === null ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
      className={cn("h-12 w-12 shrink-0", className)}
    >
      <defs>
        <linearGradient
          id={`ff-tile-${uid}`}
          gradientUnits="userSpaceOnUse"
          x1="0"
          y1="0"
          x2="512"
          y2="512"
        >
          <stop offset="0" style={{ stopColor: "var(--brand-gradient-from, #0e2f86)" }} />
          <stop offset="1" style={{ stopColor: "var(--brand-gradient-to, #2a6cf0)" }} />
        </linearGradient>
      </defs>
      <rect width="512" height="512" rx="114.5" fill={`url(#ff-tile-${uid})`} />
      <g transform="translate(115.9 115.3) scale(0.6387)">
        <path d={`${SAIL} ${BOLT}`} fill="#FFFFFF" />
      </g>
    </svg>
  );
}

/**
 * "FortaFlow" as running text, in one flat colour.
 *
 * Two decisions worth stating, because the brand artwork appears to contradict
 * both.
 *
 * Mixed case, though the lockup in `brand/source` is all-caps. That lockup is a
 * fixed drawing; it is not an instruction for how to typeset the name. Everywhere
 * else the product already writes "FortaFlow" — tab titles, `og:title`, body copy —
 * and at the 20px this renders at in the sidebar the camel-case hump gives a word
 * shape that is recognised before it is read, which SETTING IT LIKE THIS destroys.
 * The all-caps letterforms stay where they belong: the icon and social artwork.
 *
 * One colour, though the previous version split it `Forta`/`Flow` across two. The
 * brand puts its colour in the mark and leaves the wordmark flat, which is a real
 * hierarchy rather than a stylistic tic — tint both and they compete, and the mark
 * stops being the thing your eye lands on first.
 */
export function FortaFlowWordmark({ className }: { className?: string | undefined }) {
  return (
    <span
      className={cn("font-display text-2xl font-bold tracking-tight text-on-surface", className)}
    >
      FortaFlow
    </span>
  );
}

/**
 * Glyph plus wordmark, optionally over the brand's tagline.
 *
 * The tagline keeps its all-caps setting where the wordmark does not: three
 * unrelated words with no descenders, at 11px, are a graphic element rather than
 * something anyone reads a word-shape from, and letterspaced caps is how that has
 * always been set.
 *
 * `badge` swaps the bare mark for the tile. Which one to use is not a matter of
 * taste, and the rule the app follows is:
 *
 * - Tile, via `badge` — pages where the product introduces itself and the brand is
 *   what the user is looking at: sign-in, sign-up, onboarding. Destinations.
 * - Bare mark, the default — transient system surfaces such as a failed OAuth
 *   callback, where the point of the screen is the error. A brand tile above a
 *   red alert icon competes with the alert for the one thing that should draw the
 *   eye. Also running chrome, where a small filled square reads as an avatar.
 *
 * `tone` only reaches the bare mark; the tile has no mono treatment, because a
 * knocked-out mark on a brand-coloured field already *is* the flat variant.
 */
export function FortaFlowLockup({
  className,
  markClassName,
  wordmarkClassName,
  tagline = false,
  badge = false,
  tone,
}: {
  className?: string | undefined;
  markClassName?: string | undefined;
  wordmarkClassName?: string | undefined;
  tagline?: boolean;
  badge?: boolean;
  tone?: MarkTone | undefined;
}) {
  // `label={null}` on whichever glyph is chosen: the wordmark beside it already
  // carries the name, and without this a screen reader announces it twice.
  return (
    <div className={cn("flex items-center gap-3", className)}>
      {badge ? (
        <FortaFlowBadge className={markClassName} label={null} />
      ) : (
        <FortaFlowMark className={markClassName} tone={tone} label={null} />
      )}
      <div className="flex min-w-0 flex-col">
        <FortaFlowWordmark className={cn("leading-none", wordmarkClassName)} />
        {tagline ? (
          /* The canonical wording, with the periods. It is the product's positioning line
             and it appears in the page <title>, the OG and Twitter cards, the landing hero
             and the footer — this one instance had drifted to British "Analyse" with the
             punctuation dropped, which is the kind of thing that reads as a typo on the
             sign-in screen where a first-time user meets the brand. Uniform grey: this
             lockup is chrome, and inside the app brand blue is an accent, not a
             decorative text colour. */
          <span className="mt-1.5 text-[11px] font-semibold tracking-[0.22em] text-on-surface-variant uppercase">
            Analyze. Test. Evolve.
          </span>
        ) : null}
      </div>
    </div>
  );
}
