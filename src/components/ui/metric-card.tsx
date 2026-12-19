import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

import type { MetricTone } from "./metric-tone";

export type { MetricTone };
export type DeltaDirection = "up" | "down" | "flat";

/*
 * Tone controls the *value* colour only, and only for signed P&L. A net return of
 * -4.2% is allowed to read red because the figure itself carries the sign, so the
 * meaning survives greyscale (SC 1.4.1). Everything that is not a gain/loss stays
 * white — that is the hierarchy the whole product inherits: grey label, white value,
 * green/red only where a number has a direction.
 *
 * "accent" is deliberately identical to "neutral". It used to be text-primary, but
 * the brand colour is reserved for focus, links and selection, never a value, and an accent metric had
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
    // The label keeps its width and the value wraps (anywhere, for fingerprints and
    // version strings with no spaces): a long value used to be `shrink-0` and pushed the
    // whole report wider than the viewport.
    <div className="flex items-baseline justify-between gap-4 py-2">
      <span className="shrink-0 type-value text-on-surface-variant">{label}</span>
      <span
        className={cn(
          "data-mono min-w-0 text-right type-value tabular-nums [overflow-wrap:anywhere]",
          valueTone[tone],
        )}
      >
        {value}
      </span>
    </div>
  );
}
