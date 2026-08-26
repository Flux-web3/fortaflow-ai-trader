import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export type MetricTone = "neutral" | "positive" | "negative" | "accent";
export type DeltaDirection = "up" | "down" | "flat";

/*
 * Tone controls the *value* colour only, and only for signed P&L. A net return of
 * -4.2% is allowed to read red because the figure itself carries the sign, so the
 * meaning survives greyscale (SC 1.4.1). Everything that is not a gain/loss stays
 * white — that is the hierarchy the whole product inherits: grey label, white value,
 * green/red only where a number has a direction.
 *
 * "accent" is deliberately identical to "neutral". It used to be text-primary, but
 * violet is now a fill/stroke/border colour and never text, and an accent metric had
 * no meaning beyond "look at this one" — which position and order already convey. The
 * variant is kept so existing callers keep compiling.
 */
const valueTone: Record<MetricTone, string> = {
  neutral: "text-on-surface",
  positive: "text-success",
  negative: "text-destructive",
  accent: "text-on-surface",
};

const deltaGlyph: Record<DeltaDirection, string> = { up: "↗", down: "↘", flat: "→" };

/**
 * The sign of a P&L figure as a MetricTone.
 *
 * `toneFor` in lib/format answers the same question but returns a Tailwind class, which is
 * the wrong currency for a `tone` prop — so callers were writing the comparison inline, and
 * writing it as `>= 0`. That paints a flat 0.00 in the colour of a gain: break-even is
 * neither a gain nor a loss, and green is a wrong answer rather than a rounded one. The
 * branching here is deliberately identical to `toneFor`'s — strictly greater, strictly less,
 * flat falls through to neutral.
 *
 * Two routes still carry a private copy of this under the name `metricTone`
 * (strategies.$strategyId.tsx, strategies.$strategyId_.dna.tsx). They are correct; they
 * should collapse onto this one.
 */
export const signTone = (value: number): MetricTone =>
  value > 0 ? "positive" : value < 0 ? "negative" : "neutral";

/**
 * Tone and caveat for a profit factor, spread straight onto a MetricCard.
 *
 * Profit factor does not share P&L's sign convention, so `toneFor` is the wrong helper for
 * it: break-even is 1.0, not 0, and every valid profit factor is a positive number. Passing
 * one to `toneFor` paints 0.6 — a system losing 40p per pound risked — in the colour of a
 * gain, which is the bug this replaces at two call sites.
 *
 * A non-finite value is not a gain either. With no losing trades the factor is unbounded
 * rather than excellent, so it reads neutral and says why; `ratio()` renders the value
 * itself as `∞`. That keeps the claim on the hint rather than on the colour, which colour
 * could not carry on its own anyway (SC 1.4.1).
 *
 * Lives here beside MetricTone because two routes need it — /dashboard and the strategy DNA
 * page. It was previously private to the latter, which is how the dashboard came to hardcode
 * `tone="positive"` instead.
 */
export const profitFactorTone = (value: number): { tone: MetricTone; hint?: string } => {
  if (!Number.isFinite(value)) return { tone: "neutral", hint: "no losing trades yet" };
  if (value === 1) return { tone: "neutral", hint: "break-even" };
  return { tone: value > 1 ? "positive" : "negative" };
};

const deltaTone: Record<DeltaDirection, string> = {
  up: "text-success",
  down: "text-destructive",
  flat: "text-on-surface-variant",
};

/* Screen readers cannot make anything useful of "↗", so the direction is also spelled
   out for them while the glyph is hidden from the accessibility tree. */
const deltaLabel: Record<DeltaDirection, string> = {
  up: "increased",
  down: "decreased",
  flat: "unchanged",
};

/*
 * The arrow is what makes a red/green delta legible without colour, so it is rendered
 * by the component rather than left to callers to remember.
 */
function Delta({ value, direction }: { value: ReactNode; direction: DeltaDirection }) {
  return (
    <span
      className={cn(
        "flex shrink-0 items-baseline gap-0.5 type-meta font-semibold tabular-nums",
        deltaTone[direction],
      )}
    >
      <span aria-hidden="true">{deltaGlyph[direction]}</span>
      <span className="sr-only">{deltaLabel[direction]} </span>
      {value}
    </span>
  );
}

export function MetricCard({
  label,
  value,
  tone = "neutral",
  hint,
  delta,
  className,
}: {
  label: string;
  value: ReactNode;
  tone?: MetricTone;
  hint?: ReactNode;
  delta?: { value: ReactNode; direction: DeltaDirection };
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex h-24 flex-col justify-between rounded-lg border border-outline-variant bg-surface-container p-4",
        className,
      )}
    >
      <span className="label-caps text-on-surface-variant">{label}</span>
      <div className="flex items-end justify-between gap-2">
        <div className="flex min-w-0 items-baseline gap-2">
          {/* type-metric carries the tabular figures, so a row of tiles keeps its numbers
              on one vertical rhythm and a live value cannot jitter sideways as its digits
              change. That belongs to the role, not to each caller remembering it. */}
          <span className={cn("truncate type-metric", valueTone[tone])}>{value}</span>
          {delta ? <Delta value={delta.value} direction={delta.direction} /> : null}
        </div>
        {hint ? <span className="shrink-0 type-meta text-on-surface-variant">{hint}</span> : null}
      </div>
    </div>
  );
}

export function StatRow({
  label,
  value,
  tone = "neutral",
}: {
  label: string;
  value: ReactNode;
  tone?: "neutral" | "positive" | "negative";
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <span className="min-w-0 truncate type-value text-on-surface-variant">{label}</span>
      <span className={cn("data-mono shrink-0 type-value tabular-nums", valueTone[tone])}>
        {value}
      </span>
    </div>
  );
}
