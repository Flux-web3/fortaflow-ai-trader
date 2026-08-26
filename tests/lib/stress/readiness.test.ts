/**
 * `src/lib/stress/readiness.ts` — which baselines can carry a robustness verdict.
 *
 * WHY THIS NEEDS TESTS
 * This guard exists because `buildStressTest` does not have one. It divides by the baseline
 * expectancy to produce all ten scenario ratios, and on a degenerate baseline that division
 * still completes — it just returns numbers that mean nothing. No exception, no undefined, no
 * empty state. The page rendered a red "Overfit Risk" pill and 0 / 100 for a run that filled
 * no trades, which is a specific and damaging falsehood: it tells a trader their rules are
 * fitted to the sample when the truth is that their entry conditions never triggered.
 *
 * The ordering of the checks is the substance of the module, not an implementation detail, so
 * it is pinned here twice. `statsFromR` currently returns NaN for an empty trade list, and an
 * empty-array guard returning zeros is uncommitted in the tree right now. Under the first, a
 * zero-trade baseline reads as "unmeasurable"; under the second, as "flat". Both are wrong and
 * both are avoided only because the trade count is tested before the expectancy. That is a
 * one-line ordering dependency on a helper this module does not import, which is exactly the
 * kind of thing a refactor tidies up without noticing.
 *
 * Every case here is expressed as a baseline object rather than by calling `buildStressTest`,
 * which keeps this file free of `@/`-aliased imports. `tsconfig.tests.json` deliberately
 * declares no path aliases (see its own comment at :64-67), so importing `lib/analysis`
 * would add TS2307 errors to `check:tests`.
 */
import { describe, expect, test } from "bun:test";
import { stressReadiness } from "../../../src/lib/stress/readiness.ts";
import type { StressTest } from "../../../src/lib/types";

/**
 * A baseline in the shape `buildStressTest` returns, defaulting to a healthy one.
 *
 * The two fields nothing here reads — `netReturnPct` and `maxDrawdownPct` — are passed
 * straight through from `backtest.metrics` rather than derived from the trades, so they can
 * disagree with the expectancy entirely. Fixed at plausible values to make the point that
 * the guard does not consult them: a run can show +18% net return and still have no
 * measurable expectancy to stress.
 */
function baseline(overrides: Partial<StressTest["baseline"]> = {}): StressTest["baseline"] {
  return {
    trades: 40,
    winRate: 55,
    expectancy: 0.32,
    profitFactor: 1.8,
    netReturnPct: 18.4,
    maxDrawdownPct: 9.2,
    ...overrides,
  };
}

describe("stressReadiness", () => {
  test("a positive expectancy over real trades is ready", () => {
    expect(stressReadiness(baseline())).toEqual({ state: "ready" });
  });

  test("a single trade with a positive expectancy is still ready", () => {
    // Thin, but measurable. The route warns separately below 30 trades rather than
    // withholding the page, because one trade does produce a real ratio.
    expect(stressReadiness(baseline({ trades: 1, expectancy: 1.4, winRate: 100 }))).toEqual({
      state: "ready",
    });
  });

  test("zero trades is no-trades", () => {
    // What statsFromR actually hands back for an empty list today: NaN expectancy.
    const state = stressReadiness(baseline({ trades: 0, expectancy: Number.NaN, winRate: 0 }));
    expect(state).toEqual({ state: "no-trades" });
  });

  test("zero trades is reported as no-trades whatever the expectancy came back as", () => {
    // The ordering guard. `statsFromR` returns NaN here today and an uncommitted
    // empty-array branch returns 0; either would be classified as a different problem
    // entirely if the expectancy were read before the trade count. All three agree.
    for (const expectancy of [Number.NaN, 0, -0]) {
      expect(stressReadiness(baseline({ trades: 0, expectancy }))).toEqual({
        state: "no-trades",
      });
    }
  });

  test("a negative trade count is no-trades rather than ready", () => {
    // Not reachable from `statsFromR`, which counts an array. Guarded with `<= 0` anyway
    // because the alternative is that a corrupt count falls through to a full verdict.
    expect(stressReadiness(baseline({ trades: -3 }))).toEqual({ state: "no-trades" });
  });

  test("a non-finite expectancy over real trades is unmeasurable", () => {
    for (const expectancy of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(stressReadiness(baseline({ expectancy }))).toEqual({ state: "unmeasurable" });
    }
  });

  test("exactly zero expectancy over real trades is flat, not a collapse", () => {
    // buildStressTest special-cases this to avoid dividing by zero and returns a ratio of 0
    // for all ten scenarios, which renders identically to a total collapse.
    //
    // Reachable by rounding as well as by arithmetic: statsFromR stores expectancy to three
    // decimals, so a 0.0004R average lands here too. That is the right answer rather than a
    // rounding artefact to work around — a strategy whose average trade is four
    // ten-thousandths of a risk unit has nothing left for a wider spread to take.
    expect(stressReadiness(baseline({ expectancy: 0 }))).toEqual({ state: "flat" });
    expect(stressReadiness(baseline({ expectancy: -0 }))).toEqual({ state: "flat" });
  });

  test("a losing baseline is negative, because the deltas would invert", () => {
    // -0.5R baseline, -0.56R stressed: ratio 1.12, so the page reported "+12.0%" for a
    // scenario that made the strategy worse.
    expect(stressReadiness(baseline({ expectancy: -0.5, winRate: 31 }))).toEqual({
      state: "negative",
    });
  });

  test("a loss too small to round away is still negative", () => {
    // The smallest losing baseline that can reach the page, given the three-decimal
    // rounding. It inverts the deltas exactly as hard as a large one does — the sign is
    // what matters here, not the size.
    expect(stressReadiness(baseline({ expectancy: -0.001 }))).toEqual({ state: "negative" });
  });

  test("the healthy fields are not what make a baseline ready", () => {
    // A run can show a strong net return and a modest drawdown while its trade list is
    // empty or its expectancy is unusable, because those two figures come from
    // backtest.metrics rather than from the trades. If this ever starts returning "ready",
    // the guard has begun trusting the wrong fields.
    expect(
      stressReadiness(
        baseline({ trades: 0, expectancy: Number.NaN, netReturnPct: 61.2, maxDrawdownPct: 4.1 }),
      ),
    ).toEqual({ state: "no-trades" });
    expect(
      stressReadiness(baseline({ expectancy: 0, netReturnPct: 61.2, maxDrawdownPct: 4.1 })),
    ).toEqual({ state: "flat" });
  });

  test("only 'ready' means the page can be rendered", () => {
    // The route branches on `state !== "ready"`, so a new state added to the union without
    // a copy entry would fall into the guarded path rather than into a false verdict. This
    // asserts the shape that behaviour depends on: exactly one state is the good one.
    const cases: StressTest["baseline"][] = [
      baseline(),
      baseline({ trades: 0, expectancy: Number.NaN }),
      baseline({ expectancy: Number.NaN }),
      baseline({ expectancy: 0 }),
      baseline({ expectancy: -0.5 }),
    ];
    const ready = cases.filter((b) => stressReadiness(b).state === "ready");
    expect(ready).toHaveLength(1);
  });
});
