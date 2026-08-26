/**
 * Subject reachability for ADX, the stochastic, VWAP and the two derived Bollinger
 * readings.
 *
 * An indicator that is implemented, exported and correct is still invisible to a trader
 * until some phrasing of its name resolves to it. Until then the rule lands in `skipped`
 * with "not a value this engine can measure from price data", the backtest runs looser
 * than the strategy it claims to test, and none of the maths in `indicators.test.ts` is
 * ever reached. So every spelling below is compiled for real and asserted to produce a
 * testable condition — the failure this file exists to catch is a working indicator
 * nobody can name.
 *
 * WHY THE BARS CARRY A GENUINE INTRABAR RANGE
 * The neighbouring suites build bars by copying `close` into open/high/low, which is
 * fine for close-only indicators and actively misleading for these two. With
 * high == low == close on every bar there is no directional movement, so ADX and both DI
 * lines are identically zero or NaN, and the stochastic's range is zero on every window
 * so %K is degenerate. A test suite on those bars would pass with the wiring reversed.
 * The wave built here has a varying high-low range and a varying non-zero volume, so
 * every series under test has real numbers in it and a crossover has somewhere to cross.
 *
 * THE NEGATIVE CONTROL AT THE BOTTOM IS NOT FILLER
 * Widening a regex cascade until every spelling resolves is one edit away from a
 * cascade that resolves everything, including the rules this engine is supposed to
 * decline and report. "Order block present" must stay in `skipped`, or the guarantee in
 * the header of rules.ts — that a rule is never silently assumed — has been traded away
 * for convenience.
 */

import { describe, expect, test } from "bun:test";

import { adx, bollinger, stochastic, vwap } from "../../src/lib/backtest/indicators.ts";
import { SeriesCache, compileRules } from "../../src/lib/backtest/rules.ts";
import type { Bars } from "../../src/lib/backtest/rules.ts";
import type { StrategyCondition } from "../../src/lib/types/index.ts";

const HOUR_MS = 3_600_000;
/** A fixed UTC start, so the VWAP session resets land on the same bars every run. */
const START_MS = Date.UTC(2024, 0, 8, 0, 0, 0);

/**
 * A multi-cycle wave with a real body, wick and volume on every bar.
 *
 * Local to this file on purpose: `tests/backtest/fixtures.ts` is a shared fixture with
 * its own contract, and a bar shape invented for the two range-based indicators here
 * does not belong in it.
 *
 * The open is the previous close, so the series has continuity a directional-movement
 * calculation can read; the range term is on a different frequency from the price term
 * so the wick width is not a constant multiple of the body, which is what makes the
 * +DM/-DM comparison non-trivial rather than alternating mechanically.
 */
function waveBars(n: number, cycles = 3): Bars {
  const time: number[] = [];
  const open: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];

  for (let i = 0; i < n; i += 1) {
    const phase = (i / n) * cycles * 2 * Math.PI;
    const mid = 100 + 8 * Math.sin(phase);
    const o = close[i - 1] ?? mid;
    const range = 0.4 + 0.25 * Math.abs(Math.cos(phase * 1.7));
    time.push(START_MS + i * HOUR_MS);
    open.push(o);
    close.push(mid);
    high.push(Math.max(o, mid) + range);
    low.push(Math.min(o, mid) - range);
    volume.push(800 + 400 * (1 + Math.sin(phase * 0.5)));
  }

  return { time, open, high, low, close, volume };
}

const BARS = waveBars(240);

let nextId = 0;
const condition = (subject: string, operator: string, value: string): StrategyCondition => ({
  id: `c${(nextId += 1)}`,
  category: "indicator",
  subject,
  operator: operator as StrategyCondition["operator"],
  value,
  join: "IF",
});

const compileOne = (subject: string, operator: string, value: string) =>
  compileRules([condition(subject, operator, value)], new SeriesCache(BARS));

/** Compile one condition and hand back the compiled form, failing loudly on a skip. */
function testable(subject: string, operator: string, value: string) {
  const { groups, skipped } = compileOne(subject, operator, value);
  expect(skipped).toEqual([]);
  expect(groups[0]?.length).toBe(1);
  return groups[0]![0]!;
}

/**
 * Element-wise agreement, NaN included.
 *
 * NaN is a value here, not an absence: the warm-up bars of every one of these series are
 * NaN by design, and a cache accessor that silently substituted 0 for them would compile
 * fine and fire rules on bars where the indicator does not exist yet. So the NaN
 * positions are compared as strictly as the numbers.
 */
function sameSeries(actual: number[], expected: number[]): void {
  expect(actual.length).toBe(expected.length);
  for (let i = 0; i < expected.length; i += 1) {
    const a = actual[i]!;
    const b = expected[i]!;
    if (Number.isNaN(a) || Number.isNaN(b)) {
      expect(Number.isNaN(a)).toBe(Number.isNaN(b));
      continue;
    }
    expect(a).toBeCloseTo(b, 10);
  }
}

describe("SeriesCache accessors for ADX, stochastic and VWAP", () => {
  test("adx memoizes per period and matches the indicator directly", () => {
    const cache = new SeriesCache(BARS);
    const first = cache.adx(14);
    // Identity, not equality: the point of the cache is that the second reference to
    // ADX(14) in a rule set does not walk the bars again.
    expect(cache.adx(14)).toBe(first);
    expect(cache.adx()).toBe(first);
    expect(cache.adx(20)).not.toBe(first);

    const direct = adx(BARS.high, BARS.low, BARS.close, 14);
    sameSeries(first.adx, direct.adx);
    sameSeries(first.plusDi, direct.plusDi);
    sameSeries(first.minusDi, direct.minusDi);
  });

  test("stochastic memoizes per parameter triple and matches the indicator directly", () => {
    const cache = new SeriesCache(BARS);
    const slow = cache.stochastic(14, 3, 3);
    expect(cache.stochastic(14, 3, 3)).toBe(slow);
    expect(cache.stochastic()).toBe(slow);
    // Each of the three parameters has to be in the key. A key that dropped the
    // smoothing would hand the fast line's caller the slow line, and the label would
    // still read (14,1,3) — wrong in a way nothing downstream could notice.
    expect(cache.stochastic(14, 1, 3)).not.toBe(slow);
    expect(cache.stochastic(5, 3, 3)).not.toBe(slow);
    expect(cache.stochastic(14, 3, 5)).not.toBe(slow);

    const direct = stochastic(BARS.high, BARS.low, BARS.close, 14, 3, 3);
    sameSeries(slow.k, direct.k);
    sameSeries(slow.d, direct.d);
  });

  test("vwap memoizes on its bare name and matches the indicator directly", () => {
    const cache = new SeriesCache(BARS);
    const first = cache.vwap();
    expect(cache.vwap()).toBe(first);
    sameSeries(first, vwap(BARS.time, BARS.high, BARS.low, BARS.close, BARS.volume));
  });

  test("bollinger already carries bandwidth and %B, so no accessor was added", () => {
    const cache = new SeriesCache(BARS);
    const b = cache.bollinger(20, 2);
    const direct = bollinger(BARS.close, 20, 2);
    sameSeries(b.bandwidth, direct.bandwidth);
    sameSeries(b.percentB, direct.percentB);
  });
});

describe("ADX and DI condition compilation", () => {
  test.each([
    ["ADX", "above", "25"],
    ["adx(14)", "above", "25"],
    ["ADX (20)", "above", "25"],
    ["adx 14", "above", "25"],
    ["14 adx", "above", "25"],
    ["+DI", "above", "-DI"],
    ["DI+", "above", "DI-"],
    ["plus di", "above", "minus di"],
    ["-DI", "above", "+DI"],
    ["+DI(14)", "above", "20"],
    ["-di 20", "above", "20"],
  ])("compiles %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(skipped).toEqual([]);
    expect(groups[0]?.length).toBe(1);
  });

  test("ADX above 25 is testable and restated with the period it used", () => {
    // Named explicitly because it is the acceptance criterion for this branch, and
    // because it is the phrasing a trend filter is written in more often than any other.
    const compiled = testable("ADX", "above", "25");
    expect(compiled.label).toBe("ADX(14) above 25");
  });

  test("the DI lines resolve to different series, not two references to one", () => {
    const plus = testable("+DI", "above", "-DI");
    expect(plus.label).toBe("+DI(14) above -DI(14)");
    // A copy-paste slip returning plusDi for both would make this comparison false on
    // every bar and the rule would read as a strategy that never triggers.
    const fired = BARS.close.filter((_, i) => plus.test(i)).length;
    expect(fired).toBeGreaterThan(0);
    const minus = testable("-DI", "above", "+DI");
    expect(BARS.close.filter((_, i) => minus.test(i)).length).toBeGreaterThan(0);
  });

  test("ADX holds real numbers after its warm-up and none before it", () => {
    // Compiling proves a series was found; it does not prove the series is not all NaN.
    // ADX needs 2 * period - 1 bars before its first reading, so nothing may fire
    // before then and something must fire after.
    const compiled = testable("ADX", "above", "0");
    for (let i = 0; i < 2 * 14 - 1; i += 1) expect(compiled.test(i)).toBe(false);
    expect(BARS.close.filter((_, i) => compiled.test(i)).length).toBeGreaterThan(0);
  });

  test("the label reports a non-default period rather than the default", () => {
    expect(testable("ADX (20)", "above", "25").label).toBe("ADX(20) above 25");
    expect(testable("14 adx", "above", "25").label).toBe("ADX(14) above 25");
  });
});

describe("Stochastic condition compilation", () => {
  test.each([
    ["stochastic", "above", "80"],
    ["stoch", "below", "20"],
    ["stochastic %k", "above", "80"],
    ["stoch k", "above", "80"],
    ["%k", "above", "80"],
    ["stochastic %d", "above", "80"],
    ["stoch d", "above", "80"],
    ["%d", "above", "80"],
    ["slow stochastic", "above", "80"],
    ["fast stochastic", "above", "80"],
    ["stochastic(14,3,3)", "above", "80"],
    ["stoch(5,3,3)", "below", "20"],
    ["stochastic %k", "crosses_above", "stochastic %d"],
  ])("compiles %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(skipped).toEqual([]);
    expect(groups[0]?.length).toBe(1);
  });

  test("Stochastic %K crosses_above 80 is testable and fires", () => {
    // The second acceptance criterion. An overbought crossover is the whole point of the
    // indicator, so it is asserted to actually happen on an oscillating series rather
    // than only to compile.
    const compiled = testable("Stochastic %K", "crosses_above", "80");
    expect(compiled.label).toBe("Stochastic %K(14,3,3) crosses above 80");
    expect(BARS.close.filter((_, i) => compiled.test(i)).length).toBeGreaterThan(0);
  });

  test("a bare stochastic is %K, not %D", () => {
    // "Stochastic above 80" is a statement about the close's place in the range, which
    // is %K. Resolving it to the slower averaged line would fire on different bars.
    const bare = testable("stochastic", "above", "80");
    expect(bare.label).toBe("Stochastic %K(14,3,3) above 80");
    const cache = new SeriesCache(BARS);
    const s = cache.stochastic();
    const k = BARS.close.filter((_, i) => (s.k[i] ?? NaN) > 80).length;
    const fired = BARS.close.filter((_, i) => bare.test(i)).length;
    expect(fired).toBe(k);
    // And the two lines are genuinely different, so the assertion above has teeth.
    expect(BARS.close.filter((_, i) => (s.d[i] ?? NaN) > 80).length).not.toBe(k);
  });

  test("fast stochastic drops the smoothing pass and says so in the label", () => {
    const fast = testable("fast stochastic", "above", "80");
    expect(fast.label).toBe("Stochastic %K(14,1,3) above 80");
    const slow = testable("slow stochastic", "above", "80");
    expect(slow.label).toBe("Stochastic %K(14,3,3) above 80");
    // Unsmoothed %K reaches the threshold on more bars than the 3-bar smoothed line, so
    // this also proves the label is not merely cosmetic — a different series was used.
    const cache = new SeriesCache(BARS);
    sameSeries(
      cache.stochastic(14, 1, 3).k,
      stochastic(BARS.high, BARS.low, BARS.close, 14, 1, 3).k,
    );
    expect(BARS.close.filter((_, i) => fast.test(i)).length).not.toBe(
      BARS.close.filter((_, i) => slow.test(i)).length,
    );
  });

  test("explicit parameters override the speed word", () => {
    expect(testable("fast stoch(14,3,3)", "above", "80").label).toBe(
      "Stochastic %K(14,3,3) above 80",
    );
    expect(testable("stoch(5,3,3)", "below", "20").label).toBe("Stochastic %K(5,3,3) below 20");
  });

  test("%D resolves to the averaged line", () => {
    const d = testable("%d", "above", "80");
    expect(d.label).toBe("Stochastic %D(14,3,3) above 80");
    const s = new SeriesCache(BARS).stochastic();
    expect(BARS.close.filter((_, i) => d.test(i)).length).toBe(
      BARS.close.filter((_, i) => (s.d[i] ?? NaN) > 80).length,
    );
  });
});

describe("VWAP condition compilation", () => {
  test.each([
    ["Price", "above", "vwap"],
    ["Price", "below", "session vwap"],
    ["Price", "above", "volume weighted average price"],
    ["Price", "crosses_above", "daily vwap"],
    ["VWAP", "above", "EMA(20)"],
  ])("compiles %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(skipped).toEqual([]);
    expect(groups[0]?.length).toBe(1);
  });

  test("the label names it as the session series it is", () => {
    expect(testable("Price", "above", "vwap").label).toBe("Close above Session VWAP");
  });

  test("price is on both sides of VWAP, which is why it carries no level side", () => {
    const above = testable("Price", "above", "vwap");
    const below = testable("Price", "below", "vwap");
    expect(BARS.close.filter((_, i) => above.test(i)).length).toBeGreaterThan(0);
    expect(BARS.close.filter((_, i) => below.test(i)).length).toBeGreaterThan(0);
  });

  test("sweeping VWAP is declined rather than resolved to a guessed side", () => {
    // A mean has no side to fail back under. `sweeps` must report that instead of
    // testing the low-sweep form and calling ordinary trade around the average a sweep.
    const { groups, skipped } = compileOne("Price", "sweeps", "VWAP");
    expect(groups).toEqual([]);
    expect(skipped.length).toBe(1);
    expect(skipped[0]?.reason).toContain("not a level with a side");
  });
});

describe("Bollinger bandwidth and %B condition compilation", () => {
  test.each([
    ["bandwidth", "below", "2"],
    ["band width", "below", "2"],
    ["bb bandwidth", "below", "2"],
    ["bollinger bandwidth", "below", "2"],
    ["bollinger band width", "below", "2"],
    ["bb width", "below", "2"],
    ["bollinger(20,2) bandwidth", "below", "2"],
    ["%b", "above", "1"],
    ["percent b", "above", "1"],
    ["percent-b", "above", "1"],
    ["bb %b", "above", "1"],
    ["bollinger %b", "above", "1"],
    ["bollinger percent b", "above", "1"],
    ["bollinger(20,2) %b", "above", "1"],
  ])("compiles %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(skipped).toEqual([]);
    expect(groups[0]?.length).toBe(1);
  });

  test("the labels use the same (period, multiplier) suffix as the bands", () => {
    expect(testable("bollinger bandwidth", "below", "2").label).toBe(
      "Bollinger bandwidth (20, 2σ) below 2",
    );
    expect(testable("%b", "above", "1").label).toBe("Bollinger %B (20, 2σ) above 1");
    expect(testable("bollinger(30,3) bandwidth", "below", "2").label).toBe(
      "Bollinger bandwidth (30, 3σ) below 2",
    );
  });

  test("both resolve to the band series they name, on the scale it is defined on", () => {
    const b = new SeriesCache(BARS).bollinger(20, 2);
    // bandwidth is a percent of the basis, so a squeeze threshold typed as "2" is 2%
    // and no rescaling happens between the indicator and the rule.
    const width = testable("bandwidth", "below", "2");
    expect(BARS.close.filter((_, i) => width.test(i)).length).toBe(
      BARS.close.filter((_, i) => (b.bandwidth[i] ?? NaN) < 2).length,
    );
    // %B is on 0-1, so "above 1" is the idiomatic close outside the upper band.
    const percentB = testable("%b", "above", "1");
    expect(BARS.close.filter((_, i) => percentB.test(i)).length).toBe(
      BARS.close.filter((_, i) => (b.percentB[i] ?? NaN) > 1).length,
    );
  });

  test("the existing band spellings still resolve to the bands", () => {
    // The new branch sits immediately before the band branch in the cascade, so this is
    // the regression it could cause: "bollinger" alone must still be the basis.
    expect(testable("Price", "above", "bollinger").label).toBe(
      "Close above Bollinger middle (20, 2σ)",
    );
    expect(testable("Price", "above", "BB upper").label).toBe(
      "Close above Bollinger upper (20, 2σ)",
    );
    expect(testable("Price", "below", "bollinger(20,2) lower").label).toBe(
      "Close below Bollinger lower (20, 2σ)",
    );
  });
});

describe("subjects that are still not measurable stay skipped", () => {
  test.each([
    ["order block present", "above", "0"],
    ["liquidity void", "above", "0"],
    ["width", "below", "2"],
    ["di", "above", "20"],
    ["fair value gap", "above", "0"],
  ])("declines %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(groups).toEqual([]);
    expect(skipped.length).toBe(1);
    expect(skipped[0]?.reason).toContain("not a value this engine can measure");
  });

  test("the ambiguous short spellings are the point of that list", () => {
    // A bare "width" could be a spread or a range as easily as a band width, and a bare
    // "di" names no side, so both are reported rather than resolved to a choice this
    // code made. Prefixed and signed forms of the same rules do resolve — the cascade is
    // narrow on purpose, not incomplete.
    expect(compileOne("width", "below", "2").skipped.length).toBe(1);
    expect(compileOne("bb width", "below", "2").skipped).toEqual([]);
    expect(compileOne("di", "above", "20").skipped.length).toBe(1);
    expect(compileOne("+di", "above", "20").skipped).toEqual([]);
  });
});
