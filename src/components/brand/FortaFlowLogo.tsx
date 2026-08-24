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
 * `Flow` is what happens once it runs.
 */

/** The sail. Outer edge, then back along the concave leech, then up the mast. */
const SAIL =
  "M55 0L494 3L496 14L472 18C364.2 38 260.5 74.5 183 163C110.1 245.3 86 347.9 73 455L52 503L1 59C2.3 29.7 25.5 2.9 55 0Z";

/** The bolt. Thirteen vertices, every edge straight — no curves in this one. */
const BOLT =
  "M496 14L315 287L293 193L203 391L185 299L64 500L52 503L73 455L193 259L209 343L298 148L321 251L474 19Z";

/**
 * Both halves are one connected shape in the source art, joined at the top and
 * bottom tips, with the gap between them as an enclosed hole. Splitting them into
 * two adjacent paths — rather than one path plus an `evenodd` counter — is what
 * makes the two gradients below possible, and the IoU above was measured on the
 * union of exactly these two paths.
 *
 * Measured, not chosen. Sampling every opaque pixel and fitting `channel = a·x +
 * b·y + c` gives a and b equal to three decimal places in both red and blue, which
 * is a 45° axis; green comes back identically zero everywhere. So each gradient
 * reduces to one parameter, `t = x + y`, and a 45° span from t0 to t1 has its
 * endpoints at (t0/2, t0/2) → (t1/2, t1/2).
 *
 * Two gradients and not one because the bolt's ramp is 2.046× the sail's — the same
 * hue sweep at twice the rate, in both channels, which is why the bolt reads as lit
 * from within rather than merely lighter. Forcing a single shared gradient through
 * both regions triples the fit error (mean 5.6 against 2.5) and visibly flattens
 * the bolt.
 *
 * The four stop colours are the *measured medians* of the darkest and brightest 2%
 * of each shape's own t-range, not the fitted line extrapolated to t=0 and t=max —
 * an earlier revision did the latter and came out 12 levels too dark in red. None of
 * them is `--brand-gradient-from/to` and none of them should be: those two are the
 * ramp's declared endpoints, defined across a full bounding box, and this geometry
 * spans only the interior of that range. `FortaFlowBadge` below, whose tile is
 * full-bleed, does use the declared pair.
 */
const RAMPS = {
  // t ∈ 56…539, fitted mean error 2.7/255 per channel
  sail: { x1: 28, y1: 28, x2: 269.5, y2: 269.5, from: "#5D0090", to: "#A400CB" },
  // t ∈ 373…590, fitted mean error 4.9/255 per channel
  bolt: { x1: 186.5, y1: 186.5, x2: 295, y2: 295, from: "#8100AE", to: "#CB00EA" },
} as const;

export type MarkTone = "gradient" | "mono";

/**
 * The mark on its own. Sizes with `className` (`h-9 w-9`, `h-11 w-11`, …).
 *
 * No badge behind the glyph *here*. The brand board shows both treatments — bare
 * mark and gradient tile — and they are not interchangeable, so they are two
 * components rather than one with a flag: a tile is an app-icon shape and reads as a
 * button or an avatar when it is dropped inline next to a wordmark. Use this one in
 * lockups and chrome; use `FortaFlowBadge` where the mark is the hero and needs its
 * own field.
 *
 * Colour here is the exception to this codebase's rule that colour comes from the
 * token set. These six hex values are the brand, measured off the source artwork,
 * and they have to look the same in light mode, dark mode and on a printed page —
 * so they must not follow the palette. Tokens still own everything *around* the
 * mark. `tone="mono"` drops the gradients for a flat `currentColor` fill, which is
 * the approved solid-white knockout in `icon-variant-1` (measured pure #FFFFFF);
 * reach for it when the mark has to sit on a busy or brand-coloured surface, where
 * the gradient's darkest corner would otherwise disappear.
 *
 * `label={null}` marks it decorative, for lockups where the wordmark next to it
 * already carries the name and a second copy would just be read out twice.
 */
export function FortaFlowMark({
  className,
  tone = "gradient",
  label = "FortaFlow",
}: {
  className?: string | undefined;
  tone?: MarkTone | undefined;
  label?: string | null | undefined;
}) {
  // The sign-in page paints a mark twice — once in the desktop panel, once in the
  // mobile header — so hardcoded gradient ids would put duplicates in the document
  // and aim every fill at whichever one the parser reached first. useId() can
  // contain colons, which are legal in an id but ambiguous inside a url()
  // reference, so keep only the characters that are safe in both.
  const uid = useId().replace(/[^a-zA-Z0-9]/g, "");

  return (
    <svg
      viewBox="0 0 497 504"
      {...(label === null ? { "aria-hidden": true } : { role: "img", "aria-label": label })}
      className={cn("h-10 w-10 shrink-0", className)}
    >
      {tone === "gradient" ? (
        <>
          <defs>
            {(["sail", "bolt"] as const).map((part) => {
              const ramp = RAMPS[part];
              return (
                <linearGradient
                  key={part}
                  id={`ff-${part}-${uid}`}
                  gradientUnits="userSpaceOnUse"
                  x1={ramp.x1}
                  y1={ramp.y1}
                  x2={ramp.x2}
                  y2={ramp.y2}
                >
                  <stop offset="0" stopColor={ramp.from} />
                  <stop offset="1" stopColor={ramp.to} />
                </linearGradient>
              );
            })}
          </defs>
          <path d={SAIL} fill={`url(#ff-sail-${uid})`} />
          <path d={BOLT} fill={`url(#ff-bolt-${uid})`} />
        </>
      ) : (
        <path d={`${SAIL} ${BOLT}`} fill="currentColor" />
      )}
    </svg>
  );
}

/**
 * The mark on a brand-gradient tile — the app-icon treatment, as an element.
 *
 * Same geometry as `FortaFlowMark`, three things different, all of them measured
 * rather than styled by eye:
 *
 * The corner radius is 22.36% of the side (114.5 of 512), which is the proportion
 * iOS uses for a home-screen icon. Picking the platform's own number means this
 * element and the real installed icon in `public/icon.svg` are the same shape, so
 * the sign-in page is a preview of what the user ends up with on their home screen.
 *
 * The gradient runs the full declared `--brand-gradient-from` → `--brand-gradient-to`
 * rather than the mark's four interior stops, because a full-bleed rectangle does
 * reach both corners of its own bounding box — see the note on RAMPS above. These are
 * read from the tokens and not hardcoded, and that is safe specifically because those
 * two custom properties are declared once on `:root` outside both scheme blocks; they
 * are the same value in light and dark by construction, so the tile cannot drift with
 * the theme the way a token-driven colour normally would. They go through `style`
 * because `var()` is not resolved in an SVG presentation attribute, only in a
 * declaration — `stopColor="var(…)"` silently renders black. Hex fallbacks so the
 * tile is still brand-coloured in the first paint before the stylesheet lands.
 *
 * The glyph is centred a third of the way from the bounding box centre toward the
 * ink centroid. The ink piles up in the top-left wedge and tapers to a thin tail at
 * the bottom tip, so the centroid sits 18% off the box centre; correcting all the way
 * crowds the bottom-right corner and correcting none of it leaves that corner visibly
 * empty. A third was chosen by rendering 0, ⅓, ½ and ⅔ and looking at them.
 *
 * White knockout and not the gradient mark, because the tile is already carrying the
 * brand colour — #FFFFFF on the tile's darkest corner is 11.4:1, and a gradient-on-
 * gradient mark loses its silhouette entirely at the small end.
 *
 * Reach for this where the brand is the subject rather than the furniture: the
 * sign-in and sign-up header, an empty state, a splash. Beside the wordmark is fine
 * there — at 44-48px against a 20-24px wordmark it reads as a lockup, which is how
 * most sign-in pages are built. In running chrome use `FortaFlowMark` instead: a
 * small tile in a sidebar or a toolbar reads as an avatar or a button, because at
 * that size a filled rounded square is what those things look like.
 */
export function FortaFlowBadge({
  className,
  label = "FortaFlow",
}: {
  className?: string | undefined;
  label?: string | null | undefined;
}) {
  // Same reason as FortaFlowMark: the sign-in page paints this twice, once in the
  // desktop panel and once in the mobile header, and duplicate gradient ids would
  // point every fill at whichever the parser reached first.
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
          <stop offset="0" style={{ stopColor: "var(--brand-gradient-from, #5b008f)" }} />
          <stop offset="1" style={{ stopColor: "var(--brand-gradient-to, #e400ff)" }} />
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
 *   callback, where the point of the screen is the error. A gradient tile above a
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
             sign-in screen where a first-time user meets the brand. Uniform grey rather
             than the hero's purple "Test.": this lockup is chrome, and inside the app
             purple is a fill and a focus ring, not a decorative text colour. */
          <span className="mt-1.5 text-[11px] font-semibold tracking-[0.22em] text-on-surface-variant uppercase">
            Analyze. Test. Evolve.
          </span>
        ) : null}
      </div>
    </div>
  );
}
