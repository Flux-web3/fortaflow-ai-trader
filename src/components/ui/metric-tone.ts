// The tone vocabulary for MetricCard values and the two helpers that pick a tone from a
// number. Kept out of `metric-card.tsx` so that file exports only components (React Fast
// Refresh); `metric-card.tsx` re-exports the `MetricTone` type for existing importers.

export type MetricTone = "neutral" | "positive" | "negative" | "accent";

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
