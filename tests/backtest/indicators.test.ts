/**
 * MACD and Bollinger Bands — the two §18 indicators, tested where they are easy to
 * get subtly wrong.
 *
 * Neither is checked against a pasted constant. MACD is defined in terms of `ema`,
 * which the suite imports and runs alongside; Bollinger is checked against the
 * textbook formula recomputed in the test from the same window. A wrong indicator
 * that happens to match a wrong expectation is the failure mode a hardcoded number
 * invites, so every expectation here is derived from the definition rather than from
 * a prior run's output.
 *
 * THE TWO BUGS THESE GUARD
 *   1. MACD's signal line is an EMA of a series that starts with NaNs. Seed the EMA
 *      from those NaNs and every bar to the end of history is NaN — the strategy
 *      silently never fires. The signal must warm up cleanly and align to the right
 *      bar.
 *   2. Bollinger variance is a difference of two large near-equal sums. On a flat
 *      window floating error makes it slightly negative, and Math.sqrt of that is
 *      NaN — a band that should be a flat line becomes undefined. The width must be
 *      exactly zero on constant input.
 */

import { describe, expect, test } from "bun:test";

import { bollinger, ema, macd, sma } from "../../src/lib/backtest/indicators.ts";
import { compileRules, SeriesCache } from "../../src/lib/backtest/rules.ts";
import type { Bars } from "../../src/lib/backtest/rules.ts";
import type { StrategyCondition } from "../../src/lib/types/index.ts";

/** A rising-then-falling ramp long enough to warm every default period. */
function ramp(n: number): number[] {
  const out = new Array<number>(n);
  for (let i = 0; i < n; i += 1) {
    // A smooth arc: up for the first half, down for the second. Enough curvature
    // that the fast and slow EMAs genuinely diverge, so MACD is not trivially zero.
    const t = i / (n - 1);
    out[i] = 100 + 40 * Math.sin(t * Math.PI);
  }
  return out;
}

/**
 * A multi-cycle wave, for the behavioural tests that need actual events.
 *
 * A single arc never turns over sharply enough for the MACD line to cross its signal
 * or for a close to clear a 2σ band — the smoothness that makes `ramp` good for
 * checking the maths makes it useless for checking that a crossover fires. Two full
 * sine cycles over 200 bars give crossovers in both directions and breakouts on both
 * sides of the band.
 */
function wave(n: number, cycles = 2, amplitude = 20): number[] {
  return Array.from(
    { length: n },
    (_, i) => 100 + amplitude * Math.sin((i / (n - 1)) * cycles * 2 * Math.PI),
  );
}

/** Bars carrying `close` as the only meaningful column, for SeriesCache wiring tests. */
function barsFromClose(close: number[]): Bars {
  return {
    time: close.map((_, i) => i * 3_600_000),
    open: [...close],
    high: [...close],
    low: [...close],
    close,
    volume: close.map(() => 1000),
  };
}

const isNaNAt = (arr: number[], i: number) => Number.isNaN(arr[i]!);

describe("macd", () => {
  test("the line is the fast EMA minus the slow EMA, bar for bar", () => {
    const values = ramp(120);
    const { macd: line } = macd(values, 12, 26, 9);
    const fast = ema(values, 12);
    const slow = ema(values, 26);

    for (let i = 0; i < values.length; i += 1) {
      if (Number.isNaN(fast[i]!) || Number.isNaN(slow[i]!)) {
        expect(isNaNAt(line, i)).toBe(true);
      } else {
        expect(line[i]!).toBeCloseTo(fast[i]! - slow[i]!, 10);
      }
    }
  });

  test("the line warms up with the slow EMA, not before", () => {
    const values = ramp(120);
    const { macd: line } = macd(values, 12, 26, 9);
    // The slow EMA is defined from bar 25 (index period-1). The line cannot exist
    // before both EMAs do, so bar 24 is NaN and bar 25 is the first real value.
    expect(isNaNAt(line, 24)).toBe(true);
    expect(Number.isFinite(line[25]!)).toBe(true);
  });

  test("the signal line is a clean EMA of the MACD line, offset correctly", () => {
    const values = ramp(120);
    const { macd: line, signal } = macd(values, 12, 26, 9);

    // Recompute the reference the way the implementation must: EMA over the valid
    // stretch of the MACD line alone, then shifted back to its true offset.
    const firstValid = line.findIndex((v) => Number.isFinite(v));
    const ref = ema(line.slice(firstValid), 9);

    for (let i = 0; i < signal.length; i += 1) {
      const refIndex = i - firstValid;
      const expected = refIndex >= 0 ? ref[refIndex]! : NaN;
      if (Number.isNaN(expected)) {
        expect(isNaNAt(signal, i)).toBe(true);
      } else {
        expect(signal[i]!).toBeCloseTo(expected, 10);
      }
    }
  });

  test("the signal line is not poisoned to all-NaN by the line's warm-up", () => {
    // The bug this whole feature guards against: seeding the signal EMA from the
    // MACD line's leading NaNs makes every bar NaN. At least the tail must be finite.
    const { signal } = macd(ramp(120), 12, 26, 9);
    const finiteCount = signal.filter((v) => Number.isFinite(v)).length;
    expect(finiteCount).toBeGreaterThan(50);
    expect(Number.isFinite(signal.at(-1)!)).toBe(true);
  });

  test("histogram is exactly line minus signal wherever both exist", () => {
    const { macd: line, signal, histogram } = macd(ramp(120), 12, 26, 9);
    for (let i = 0; i < histogram.length; i += 1) {
      if (Number.isFinite(line[i]!) && Number.isFinite(signal[i]!)) {
        expect(histogram[i]!).toBeCloseTo(line[i]! - signal[i]!, 10);
      } else {
        expect(isNaNAt(histogram, i)).toBe(true);
      }
    }
  });

  test("a history too short for the slow period yields all NaN, no throw", () => {
    const { macd: line, signal, histogram } = macd(ramp(20), 12, 26, 9);
    expect(line.every((v) => Number.isNaN(v))).toBe(true);
    expect(signal.every((v) => Number.isNaN(v))).toBe(true);
    expect(histogram.every((v) => Number.isNaN(v))).toBe(true);
  });
});

describe("bollinger", () => {
  test("the middle band is the plain SMA", () => {
    const values = ramp(80);
    const { middle } = bollinger(values, 20, 2);
    const reference = sma(values, 20);
    for (let i = 0; i < values.length; i += 1) {
      if (Number.isNaN(reference[i]!)) expect(isNaNAt(middle, i)).toBe(true);
      else expect(middle[i]!).toBeCloseTo(reference[i]!, 10);
    }
  });

  test("upper and lower are the middle plus/minus population sigma", () => {
    const values = ramp(80);
    const period = 20;
    const { middle, upper, lower } = bollinger(values, period, 2);

    for (let i = period - 1; i < values.length; i += 1) {
      const window = values.slice(i - period + 1, i + 1);
      const mean = window.reduce((a, b) => a + b, 0) / period;
      // Population variance — denominator N, matching what charts draw.
      const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
      const sigma = Math.sqrt(variance);
      expect(upper[i]!).toBeCloseTo(mean + 2 * sigma, 8);
      expect(lower[i]!).toBeCloseTo(mean - 2 * sigma, 8);
      // Symmetry about the basis, always.
      expect(upper[i]! - middle[i]!).toBeCloseTo(middle[i]! - lower[i]!, 10);
    }
  });

  test("a flat window has zero width and never a NaN from negative variance", () => {
    // 60 identical closes. Variance is a difference of equal sums; without the clamp
    // it goes slightly negative and Math.sqrt returns NaN.
    const flat = new Array<number>(60).fill(1.2345);
    const { middle, upper, lower } = bollinger(flat, 20, 2);
    for (let i = 19; i < flat.length; i += 1) {
      expect(middle[i]!).toBeCloseTo(1.2345, 10);
      expect(upper[i]!).toBeCloseTo(1.2345, 10);
      expect(lower[i]!).toBeCloseTo(1.2345, 10);
      expect(Number.isNaN(upper[i]!)).toBe(false);
    }
  });

  test("the multiplier scales the envelope linearly", () => {
    const values = ramp(80);
    const one = bollinger(values, 20, 1);
    const two = bollinger(values, 20, 2);
    const i = 60;
    const width1 = one.upper[i]! - one.middle[i]!;
    const width2 = two.upper[i]! - two.middle[i]!;
    expect(width2).toBeCloseTo(2 * width1, 8);
  });
});

describe("SeriesCache resolver wiring", () => {
  const cache = new SeriesCache(barsFromClose(ramp(120)));

  test("MACD subject strings all resolve to the same three memoized series", () => {
    const direct = cache.macd();
    // The cache must hand back the identical arrays for repeated lookups, or the
    // per-reference recompute this class exists to prevent would be back.
    expect(cache.macd().macd).toBe(direct.macd);
    expect(cache.macd(12, 26, 9).signal).toBe(direct.signal);
  });

  test("Bollinger accessor memoizes per (period, multiplier)", () => {
    const a = cache.bollinger(20, 2);
    expect(cache.bollinger(20, 2)).toBe(a);
    expect(cache.bollinger(20, 3)).not.toBe(a);
  });
});

/**
 * The part that actually decides whether a trader's rule works: the subject strings.
 *
 * An indicator that exists but that no phrasing resolves to is invisible — the rule
 * lands in `skipped` with "not a value this engine can measure", the backtest runs
 * looser than the strategy, and the maths above is never reached. So each spelling is
 * compiled for real and asserted to produce a testable condition rather than a skip.
 */
describe("MACD and Bollinger condition compilation", () => {
  const bars = barsFromClose(wave(200));

  const condition = (subject: string, operator: string, value: string): StrategyCondition => ({
    id: `${subject}-${operator}-${value}`,
    category: "indicator",
    subject,
    operator: operator as StrategyCondition["operator"],
    value,
    join: "IF",
  });

  const compileOne = (subject: string, operator: string, value: string) =>
    compileRules([condition(subject, operator, value)], new SeriesCache(bars));

  test.each([
    ["MACD", "crosses_above", "signal"],
    ["MACD", "crosses_above", "signal line"],
    ["MACD line", "above", "MACD signal"],
    ["MACD histogram", "above", "0"],
    ["MACD(12,26,9)", "below", "0"],
    ["macd hist", "below", "0"],
  ])("compiles %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(skipped).toEqual([]);
    expect(groups[0]?.length).toBe(1);
  });

  test.each([
    ["Price", "above", "BB upper"],
    ["Price", "above", "upper band"],
    ["Price", "above", "upper bollinger band"],
    ["Price", "below", "bollinger lower"],
    ["Price", "crosses_above", "bb middle"],
    ["Price", "below", "bollinger(20,2) lower"],
    ["Price", "above", "bollinger basis"],
  ])("compiles %s %s %s", (subject, operator, value) => {
    const { groups, skipped } = compileOne(subject, operator, value);
    expect(skipped).toEqual([]);
    expect(groups[0]?.length).toBe(1);
  });

  test("the restated label names the resolved series and its parameters", () => {
    const { groups } = compileOne("MACD", "crosses_above", "signal");
    expect(groups[0]![0]!.label).toBe("MACD crosses above MACD signal");

    const band = compileOne("Price", "above", "BB upper");
    expect(band.groups[0]![0]!.label).toBe("Close above Bollinger upper (20, 2σ)");
  });

  test("a MACD crossover actually fires, in both directions", () => {
    // Compilation succeeding proves the dispatch resolved a series; it does not prove
    // the series holds numbers. An all-NaN signal line compares false on every bar and
    // would leave a strategy that silently never trades, so the events are counted.
    for (const operator of ["crosses_above", "crosses_below"]) {
      const { groups } = compileOne("MACD", operator, "signal");
      const compiled = groups[0]![0]!;
      const fired = bars.close.filter((_, i) => compiled.test(i)).length;
      expect(fired).toBeGreaterThan(0);
    }
  });

  test("price closes outside both bands somewhere on an oscillating series", () => {
    for (const [operator, band] of [
      ["above", "BB upper"],
      ["below", "BB lower"],
    ]) {
      const { groups } = compileOne("Price", operator!, band!);
      const compiled = groups[0]![0]!;
      const fired = bars.close.filter((_, i) => compiled.test(i)).length;
      expect(fired).toBeGreaterThan(0);
    }
  });

  test("warm-up bars never fire, because NaN compares false", () => {
    const { groups } = compileOne("MACD", "crosses_above", "signal");
    const compiled = groups[0]![0]!;
    // Nothing can fire before the slow EMA plus the signal EMA have both warmed up.
    for (let i = 0; i < 26 + 9 - 2; i += 1) expect(compiled.test(i)).toBe(false);
  });
});
