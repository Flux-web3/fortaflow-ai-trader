/**
 * Level-aware operators: `sweeps` and `breaks`.
 *
 * Both used to decide which side of price a level sat on by matching /high|resistance/
 * against the raw right-hand text. That reads "20-bar high" correctly and everything
 * else by luck:
 *
 *   - "BB upper" and "PDH" name a side without either word in them, so both fell to the
 *     low branch. For `sweeps` that is not a mis-weighting, it is the opposite test —
 *     the low-sweep rule (`low < level && close > level`) fires on a clean break and
 *     hold ABOVE an upper band, which is the event a sweep is defined as not being.
 *   - Nothing threw and nothing was reported. The run completed, the rule appeared in
 *     the restated list, and the trades were from a strategy nobody wrote.
 *
 * So the side now comes from `Operand.levelSide`, set where the series is chosen. These
 * tests are written against the fixture's own band values rather than against numbers
 * copied from a previous run, so a sign error in the engine cannot be matched by a sign
 * error in the expectation.
 */

import { describe, expect, test } from "bun:test";

import { SeriesCache, compileRules } from "../../src/lib/backtest/rules.ts";
import type { Bars } from "../../src/lib/backtest/rules.ts";
import { bollinger } from "../../src/lib/backtest/indicators.ts";
import type { StrategyCondition } from "../../src/lib/types/index.ts";

const HOUR_MS = 3_600_000;
const START_MS = Date.UTC(2024, 0, 8, 9, 0, 0);

/** [open, high, low, close] per bar, which is how the fixtures below read. */
type Ohlc = readonly [number, number, number, number];

const barsOf = (rows: readonly Ohlc[]): Bars => ({
  time: rows.map((_, i) => START_MS + i * HOUR_MS),
  open: rows.map((r) => r[0]),
  high: rows.map((r) => r[1]),
  low: rows.map((r) => r[2]),
  close: rows.map((r) => r[3]),
  volume: rows.map(() => 1_000),
});

let nextId = 0;
const condition = (subject: string, operator: string, value: string): StrategyCondition => ({
  id: `c${(nextId += 1)}`,
  category: "price",
  subject,
  operator: operator as StrategyCondition["operator"],
  value,
  join: "IF",
});

/** Compile one condition and return it, or fail loudly if the engine declined it. */
function compileOne(bars: Bars, subject: string, operator: string, value: string) {
  const result = compileRules([condition(subject, operator, value)], new SeriesCache(bars, 0.01));
  if (result.groups[0]?.[0] === undefined) {
    throw new Error(
      `"${subject} ${operator} ${value}" was skipped: ${result.skipped[0]?.reason ?? "no reason"}`,
    );
  }
  return result.groups[0][0];
}

/** Every bar index the condition is true on. */
const firesOn = (bars: Bars, test: (i: number) => boolean) =>
  bars.close.map((_, i) => i).filter((i) => test(i));

/* -------------------------------------------------------------------------- */
/* sweeps                                                                      */
/* -------------------------------------------------------------------------- */

describe("sweeps reads the level's side, not its name", () => {
  /*
    Closes are fixed first because Bollinger is computed from close alone — which means
    the highs and lows can then be chosen relative to the bands without changing them.
    Four flat closes and one jump is the shape that produces a close outside its own
    1σ band, and the multiplier is 1 rather than 2 for an arithmetic reason: with n=5,
    four equal closes and one outlier, the outlier lands EXACTLY on the 2σ band, so a
    2σ fixture would be testing a boundary instead of a break.
  */
  const closes = [100, 100, 100, 100, 110, 100, 100];
  const bands = bollinger(closes, 5, 1);
  const HOLD = 4; // closes above the upper band and stays there
  const SWEEP = 5; // wicks above the upper band and closes back under it

  const bars = barsOf([
    [100, 100.5, 99.5, closes[0]!],
    [100, 100.5, 99.5, closes[1]!],
    [100, 100.5, 99.5, closes[2]!],
    [100, 100.5, 99.5, closes[3]!],
    [100, 110.0, 99.0, closes[4]!], // high == close: a hold, no rejection wick
    [110, 107.0, 99.0, closes[5]!], // high above the band, close back under it
    [100, 100.5, 97.0, closes[6]!], // and one that does the same to the lower band
  ]);

  test("the fixture really is one hold and one sweep", () => {
    // Warm-up: the first band value exists at index period-1.
    expect(Number.isNaN(bands.upper[3]!)).toBe(true);
    expect(Number.isNaN(bands.upper[HOLD]!)).toBe(false);

    // The hold bar closes ABOVE its upper band and never comes back under it.
    expect(bars.close[HOLD]!).toBeGreaterThan(bands.upper[HOLD]!);
    // ...and it is exactly the bar the old low-sweep test would have fired on, because
    // its low is under the band while its close is over it.
    expect(bars.low[HOLD]!).toBeLessThan(bands.upper[HOLD]!);

    // The sweep bar pushes through intrabar and closes back under.
    expect(bars.high[SWEEP]!).toBeGreaterThan(bands.upper[SWEEP]!);
    expect(bars.close[SWEEP]!).toBeLessThan(bands.upper[SWEEP]!);
  });

  test("an upper band sweep fires on the rejection, not on the break", () => {
    const compiled = compileOne(bars, "Price", "sweeps", "BB(5,1) upper");
    expect(firesOn(bars, compiled.test)).toEqual([SWEEP]);
  });

  test("a swept high biases short", () => {
    expect(compileOne(bars, "Price", "sweeps", "BB(5,1) upper").bias).toBe(-1);
  });

  test("the restated rule names the band it was tested against", () => {
    // The label is what the results page shows the trader, so a rule silently resolved
    // to a 20-period default would be visible there rather than only in this file.
    expect(compileOne(bars, "Price", "sweeps", "BB(5,1) upper").label).toContain(
      "Bollinger upper (5, 1σ)",
    );
  });

  test("a lower band sweep is a distinct test, not the same one negated", () => {
    const compiled = compileOne(bars, "Price", "sweeps", "BB(5,1) lower");
    const expected = bars.close
      .map((_, i) => i)
      .filter(
        (i) =>
          Number.isFinite(bands.lower[i]!) &&
          bars.low[i]! < bands.lower[i]! &&
          bars.close[i]! > bands.lower[i]!,
      );
    // Asserted non-empty first: an expectation derived from the data passes vacuously
    // if the fixture happens to contain no lower sweep at all.
    expect(expected.length).toBeGreaterThan(0);
    expect(expected).not.toContain(SWEEP);
    expect(firesOn(bars, compiled.test)).toEqual(expected);
    expect(compiled.bias).toBe(1);
  });
});

describe("sweeps declines a level with no side", () => {
  const bars = barsOf([
    [100, 101, 99, 100],
    [100, 101, 99, 100.5],
    [100, 101, 99, 101],
    [100, 101, 99, 100.5],
    [100, 101, 99, 100],
    [100, 101, 99, 99.5],
  ]);

  const skipReason = (value: string) => {
    const result = compileRules([condition("Price", "sweeps", value)], new SeriesCache(bars, 0.01));
    expect(result.groups).toEqual([]);
    return result.skipped[0]?.reason ?? "";
  };

  test("a moving average is not a level to close back over", () => {
    // A sweep needs a side to close back onto. Picking one would produce a rule that
    // runs, reports, and means something the trader did not write — so it is declined
    // and named in the skipped list the results page renders.
    expect(skipReason("EMA(5)")).toContain("not a level with a side");
  });

  test("the Bollinger basis is a mean, not a boundary", () => {
    expect(skipReason("BB(5,1) middle")).toContain("not a level with a side");
  });

  test("a bare number has no side either", () => {
    expect(skipReason("100.5")).toContain("not a level with a side");
  });

  test("the reason tells the trader what to write instead", () => {
    // A skipped condition that only says "cannot be tested" leaves the trader to guess.
    const reason = skipReason("EMA(5)");
    expect(reason).toContain("swing high");
    expect(reason).toContain("Bollinger band");
  });

  test("previous day and swing levels are accepted", () => {
    // The counterpart to the three above: these carry a side, so they must NOT skip.
    // Twenty-plus bars so the default swing lookback has its warm-up.
    const long = barsOf(
      Array.from({ length: 40 }, (_, i): Ohlc => [100, 101 + (i % 3), 99 - (i % 3), 100]),
    );
    for (const value of ["previous day high", "PDL", "swing high", "20-bar low", "resistance"]) {
      const result = compileRules(
        [condition("Price", "sweeps", value)],
        new SeriesCache(long, 0.01),
      );
      expect(result.skipped).toEqual([]);
      expect(result.groups[0]?.length).toBe(1);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* breaks                                                                      */
/* -------------------------------------------------------------------------- */

describe("breaks points the way its level does", () => {
  /*
    Bar 2 closes up through the previous bar's high — a break of a high.
    Bar 4 closes DOWN through a high, from above it. That is a rejection, and the
    direction-agnostic cross this operator used to run counted it as a break of a high
    and then applied an upward bias to it.
    Bar 5 closes down through the previous bar's low — a break of a low.
  */
  const bars = barsOf([
    [100.0, 100.5, 99.5, 100.0],
    [100.0, 100.5, 99.5, 100.0],
    [100.0, 101.0, 99.0, 100.8], // up through high[1] = 100.5
    [100.8, 101.6, 100.0, 101.5], // closes above high[2], setting up the rejection
    [101.5, 101.6, 99.5, 100.0], // down through high[3] = 101.6, from above
    [100.0, 100.5, 99.0, 99.0], // down through low[4] = 99.5
  ]);

  test("a high is broken upward only", () => {
    const compiled = compileOne(bars, "Price", "breaks", "previous candle high");
    expect(firesOn(bars, compiled.test)).toEqual([2]);
    expect(compiled.bias).toBe(1);
  });

  test("a low is broken downward only", () => {
    const compiled = compileOne(bars, "Price", "breaks", "previous candle low");
    expect(firesOn(bars, compiled.test)).toEqual([5]);
    expect(compiled.bias).toBe(-1);
  });

  test("crossing back down through a high is not a break of it", () => {
    // The assertion the old cross-either-way test could not make. Bar 4 satisfies it.
    const compiled = compileOne(bars, "Price", "breaks", "previous candle high");
    expect(compiled.test(4)).toBe(false);
  });

  test("a previous close carries no side, so it stays undirected", () => {
    // "Previous candle close" is a price to compare against, not a level with a side.
    const compiled = compileOne(bars, "Price", "breaks", "previous candle close");
    expect(compiled.bias).toBe(0);
  });

  test("an unsided level still runs, in both directions, with no invented bias", () => {
    // Unlike `sweeps`, a break has a meaning without a side — it is a cross — so a
    // number or a moving average is run rather than declined. What it must not do is
    // guess a direction and feed it to direction inference.
    const compiled = compileOne(bars, "Price", "breaks", "100.5");
    expect(firesOn(bars, compiled.test)).toEqual([2, 4]);
    expect(compiled.bias).toBe(0);
    expect(compileOne(bars, "Price", "breaks", "EMA(3)").bias).toBe(0);
  });

  test("neither operator fires on the first bar", () => {
    // Both read index i-1, and index -1 is undefined rather than an error.
    for (const value of ["previous candle high", "previous candle low", "100.5"]) {
      expect(compileOne(bars, "Price", "breaks", value).test(0)).toBe(false);
    }
  });
});
