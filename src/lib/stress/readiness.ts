import type { StressTest } from "../types";

/**
 * Whether a stress test's baseline can carry a robustness verdict at all.
 *
 * Every figure on the stress-test page is a ratio against the baseline's expectancy, and
 * `buildStressTest` derives that baseline from the run's R-multiples with `statsFromR`.
 * On a run that filled no trades there is nothing to average, so the baseline expectancy
 * is not a real measurement. `buildStressTest` then divides by it anyway
 * (`analysis/index.ts`): every scenario's ratio comes out 0 or NaN, `> 0` and `>= 0.4`
 * are both false for either, so all ten scenarios are marked "fail", the weighted score
 * floors at 0, and `robustnessBand(0)` returns "Overfit Risk".
 *
 * The page rendered that as a verdict: a red "Overfit Risk" pill, 0 / 100, every delta
 * column reading a total collapse, a summary saying the edge "retains roughly 0% of its
 * baseline expectancy", and the band's own copy — "Expectancy collapses under nearly
 * every perturbation, which is the signature of a result fitted to this exact sample. Do
 * not trade it without a fresh out-of-sample test."
 *
 * All of which describes a strategy that was never tested. A run with no trades has no
 * expectancy to collapse, and telling a trader their rules are overfitted when the truth
 * is that their entry conditions never triggered points them at the wrong problem
 * entirely — they would go and loosen a strategy that may well be sound, on the strength
 * of arithmetic performed on an empty array.
 *
 * Deliberately keyed on the baseline's own numbers rather than on the symptoms, because
 * the symptoms are not stable. Today an empty run reaches the page as NaN and prints
 * "NaN%"; an empty-array guard in `statsFromR` would make it 0 and print "0.0%" instead,
 * which is tidier and just as false. Both land in `no-trades` here.
 *
 * The three degenerate-but-non-empty cases are separated out for the same reason. Each
 * produces an equally misleading page from a different cause, and each has something
 * different and true to say instead.
 */
export type StressReadiness =
  /** A finite, positive baseline expectancy. Every ratio on the page means something. */
  | { state: "ready" }
  /** The run completed but filled nothing, so there is no trade to make worse. */
  | { state: "no-trades" }
  /**
   * Trades exist but the baseline expectancy is not a finite number, which means at least
   * one stored R-multiple is not either. Distinguished from "no-trades" because the fix is
   * different: this is a data fault in the run, not an empty result.
   */
  | { state: "unmeasurable" }
  /**
   * Trades exist and expectancy is exactly zero. `buildStressTest` special-cases this to
   * avoid dividing by it and hands back a ratio of 0 for all ten scenarios, which reads as
   * a total collapse. It is not one: there was no edge either way, and a scenario cannot
   * take away expectancy that was never there.
   */
  | { state: "flat" }
  /**
   * Trades exist and the baseline loses money. Nothing divides by zero here, which is why
   * this case survived longest — the arithmetic completes and the numbers are wrong anyway.
   *
   * Every delta on the page is `stressed / baseline - 1`, and dividing a negative by a
   * negative flips its sign. A scenario that takes a -0.50R baseline down to -0.56R reports
   * "+12.0%", and the status ladder gives it "warning" rather than "fail" because 1.12
   * clears the 0.4 threshold comfortably. The Weakest-scenarios card then renders the
   * contradiction in one sentence: "Expectancy moves +12.0% to -0.56R per trade."
   *
   * The band is separately floored at "Overfit Risk", since `robustnessScoreFromTrades`
   * only credits scenarios whose stressed expectancy is above zero. So the page as a whole
   * showed a bottom-of-the-scale verdict alongside a table of apparent improvements.
   */
  | { state: "negative" };

/**
 * Ordered from the emptiest cause outward, so the state names the first thing that is
 * missing rather than a symptom of it.
 *
 * The trade count is checked before the expectancy for that reason, and the reason is not
 * cosmetic: an empty run's expectancy is NaN today and would be exactly 0 behind an
 * empty-array guard in `statsFromR`, so reading the expectancy first would report the same
 * run as "unmeasurable" or as "flat" depending on which version of that helper is in the
 * tree. Both would send the trader looking for a corrupt trade record or a missing edge in
 * a run whose real problem is that nothing ever triggered.
 */
export function stressReadiness(baseline: StressTest["baseline"]): StressReadiness {
  if (baseline.trades <= 0) return { state: "no-trades" };
  if (!Number.isFinite(baseline.expectancy)) return { state: "unmeasurable" };
  if (baseline.expectancy === 0) return { state: "flat" };
  if (baseline.expectancy < 0) return { state: "negative" };
  return { state: "ready" };
}
