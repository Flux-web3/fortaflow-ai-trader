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

import {
  adx,
  atr,
  bollinger,
  ema,
  macd,
  sma,
  stochastic,
  vwap,
} from "../../src/lib/backtest/indicators.ts";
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

/* ---------------------------------------------------------------------------
 * §18 continued: ADX, the stochastic oscillator, session VWAP, and the two
 * Bollinger derivatives (bandwidth and %B).
 *
 * Same discipline as the two suites above, restated because it is the whole
 * value of this half of the file: no expectation below came out of a prior run
 * of the implementation. Every number is either recomputed inside the test from
 * the textbook definition, or worked through by hand in the comment above it
 * with the arithmetic shown so a reader can check it without executing
 * anything. Each indicator gets both kinds, because a recompute can share a
 * misreading of the definition with the code it is checking and a hand-worked
 * number cannot.
 * ------------------------------------------------------------------------- */

/**
 * Deterministic OHLC with both a drift and a swing, so DX is never degenerate.
 *
 * No `Math.random` and no `Date.now` anywhere — `tests/backtest/reproducibility.test.ts`
 * forbids them, and an indicator suite that cannot be replayed bar for bar is
 * worthless when one assertion starts failing.
 */
function ohlc(n: number): { high: number[]; low: number[]; close: number[] } {
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  for (let i = 0; i < n; i += 1) {
    const mid = 100 + 0.35 * i + 10 * Math.sin(i / 7);
    // The half-range breathes on a different cycle from the mid, so inside bars
    // and outside bars both occur and both directional-movement branches run.
    const half = 0.6 + 0.4 * Math.abs(Math.cos(i / 3));
    high.push(mid + half);
    low.push(mid - half);
    // |sin| <= 1 keeps the close inside its own bar. Every true-range definition
    // assumes that, and a generator that breaks it produces a series no feed
    // could ever emit — so the test would be guarding a case that cannot happen.
    close.push(mid + half * Math.sin(i / 2));
  }
  return { high, low, close };
}

/** A motionless instrument: high === low === close on every bar. */
function flatOhlc(n: number, price: number): { high: number[]; low: number[]; close: number[] } {
  const column = new Array<number>(n).fill(price);
  return { high: [...column], low: [...column], close: [...column] };
}

/** A naive O(n*period) simple moving average, for checking the running-sum one. */
function smaByHand(values: number[], period: number): number[] {
  return values.map((_, i) => {
    if (i < period - 1) return NaN;
    let total = 0;
    for (let j = i - period + 1; j <= i; j += 1) total += values[j]!;
    return total / period;
  });
}

/**
 * Wilder's ADX written out longhand from the definition, sharing no code with the
 * implementation: TR and the two directional movements per bar, a plain mean for
 * the seed, `(prev * (period - 1) + x) / period` forward from there, then a
 * second smoothing of DX on top of the first.
 */
function adxByHand(
  high: number[],
  low: number[],
  close: number[],
  period: number,
): { adx: number[]; plusDi: number[]; minusDi: number[] } {
  const n = close.length;
  const nanSeries = () => new Array<number>(n).fill(NaN);
  const result = { adx: nanSeries(), plusDi: nanSeries(), minusDi: nanSeries() };
  if (period < 1 || n <= period) return result;

  const trueRange = new Array<number>(n).fill(0);
  const plusDm = new Array<number>(n).fill(0);
  const minusDm = new Array<number>(n).fill(0);
  for (let i = 1; i < n; i += 1) {
    const prevClose = close[i - 1]!;
    trueRange[i] = Math.max(
      high[i]! - low[i]!,
      Math.abs(high[i]! - prevClose),
      Math.abs(low[i]! - prevClose),
    );
    const up = high[i]! - high[i - 1]!;
    const down = low[i - 1]! - low[i]!;
    plusDm[i] = up > down && up > 0 ? up : 0;
    minusDm[i] = down > up && down > 0 ? down : 0;
  }

  const meanOver = (series: number[], from: number, toExclusive: number) => {
    let total = 0;
    for (let i = from; i < toExclusive; i += 1) total += series[i]!;
    return total / (toExclusive - from);
  };

  let smoothTr = meanOver(trueRange, 1, period + 1);
  let smoothPlus = meanOver(plusDm, 1, period + 1);
  let smoothMinus = meanOver(minusDm, 1, period + 1);
  const dx = nanSeries();
  for (let i = period; i < n; i += 1) {
    if (i > period) {
      smoothTr = (smoothTr * (period - 1) + trueRange[i]!) / period;
      smoothPlus = (smoothPlus * (period - 1) + plusDm[i]!) / period;
      smoothMinus = (smoothMinus * (period - 1) + minusDm[i]!) / period;
    }
    const plus = smoothTr === 0 ? 0 : (100 * smoothPlus) / smoothTr;
    const minus = smoothTr === 0 ? 0 : (100 * smoothMinus) / smoothTr;
    result.plusDi[i] = plus;
    result.minusDi[i] = minus;
    dx[i] = plus + minus === 0 ? 0 : (100 * Math.abs(plus - minus)) / (plus + minus);
  }

  if (n < 2 * period) return result;
  let smoothDx = meanOver(dx, period, 2 * period);
  result.adx[2 * period - 1] = smoothDx;
  for (let i = 2 * period; i < n; i += 1) {
    smoothDx = (smoothDx * (period - 1) + dx[i]!) / period;
    result.adx[i] = smoothDx;
  }
  return result;
}

/**
 * The stochastic written out longhand. The window is seeded from bar `i` itself
 * and then widened backwards, which is the inclusive convention spelled out as
 * prose rather than inherited from a helper.
 */
function stochasticByHand(
  high: number[],
  low: number[],
  close: number[],
  kPeriod: number,
  kSmoothing: number,
  dPeriod: number,
): { raw: number[]; k: number[]; d: number[] } {
  const n = close.length;
  const raw = new Array<number>(n).fill(NaN);
  for (let i = kPeriod - 1; i < n; i += 1) {
    let highest = high[i]!;
    let lowest = low[i]!;
    for (let j = i - kPeriod + 1; j < i; j += 1) {
      if (high[j]! > highest) highest = high[j]!;
      if (low[j]! < lowest) lowest = low[j]!;
    }
    raw[i] = highest === lowest ? 50 : (100 * (close[i]! - lowest)) / (highest - lowest);
  }

  const shiftBack = (series: number[], offset: number) => {
    const out = new Array<number>(n).fill(NaN);
    for (let i = 0; i < series.length; i += 1) {
      if (!Number.isNaN(series[i]!)) out[offset + i] = series[i]!;
    }
    return out;
  };

  const rawFirst = kPeriod - 1;
  const k = shiftBack(smaByHand(raw.slice(rawFirst), kSmoothing), rawFirst);
  const kFirst = rawFirst + kSmoothing - 1;
  const d = shiftBack(smaByHand(k.slice(kFirst), dPeriod), kFirst);
  return { raw, k, d };
}

/**
 * Deterministic bars whose mid rises on every bar, for the direction tests.
 *
 * Every number here is a dyadic fraction (quarters and halves), so reflecting the
 * series about a constant is exact in binary floating point and the mirror test
 * compares like with like rather than comparing two different rounding paths.
 */
function risingOhlc(n: number): { high: number[]; low: number[]; close: number[] } {
  const steps = [0.5, 0.25, 0.75, 1];
  const halves = [0.5, 1, 0.75, 0.25];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  let mid = 100;
  for (let i = 0; i < n; i += 1) {
    if (i > 0) mid += steps[i % steps.length]!;
    const half = halves[i % halves.length]!;
    high.push(mid + half);
    low.push(mid - half);
    close.push(mid);
  }
  return { high, low, close };
}

/** Reflect a bar series about a price level: highs become lows and the trend inverts. */
function mirrorOhlc(
  bars: { high: number[]; low: number[]; close: number[] },
  about: number,
): { high: number[]; low: number[]; close: number[] } {
  // Reflecting about `about` maps x to 2 * about - x. The high and low columns have to
  // swap as well as invert, or the mirrored bars would have high below low. Under this
  // map every true range is preserved — H-L is unchanged and the other two terms,
  // |H - Cprev| and |L - Cprev|, trade places — while `up` and `down` swap, which is
  // exactly the property the mirror test is built on.
  const reflect = (v: number) => 2 * about - v;
  return {
    high: bars.low.map(reflect),
    low: bars.high.map(reflect),
    close: bars.close.map(reflect),
  };
}

/**
 * ADX: Wilder's directional movement index, and the two DI lines under it.
 *
 * THE BUGS THESE GUARD
 *   1. One warm-up instead of two. DI arrives at bar `period`, ADX only at
 *      `2 * period - 1`, because ADX is a second smoothing whose own seed window is
 *      `period` DX values long. Writing ADX at bar 14 publishes a trend-strength
 *      reading built from a single bar of DX — high and unstable, exactly where every
 *      backtest starts, so an "ADX above 25" filter waves the first month through.
 *   2. A NaN DX. ADX is a recursion, so one NaN anywhere makes every later bar NaN and
 *      silently disables the filter for the rest of the run. A motionless market is
 *      0/0 for the DI pair and 0/0 again for DX, and must still read a finite zero.
 *   3. A smoothed true range that disagrees with `atr`. The two are used in the same
 *      breath ("ADX above 25, stop at 2xATR"), and if they measure different
 *      fortnights the strategy contradicts itself with no visible symptom.
 */
describe("adx", () => {
  test("hand-computed on six bars with period 2: +DI, -DI and ADX all pinned", () => {
    // Bars, chosen so every intermediate stays in halves and quarters:
    //   i  H     L     C
    //   0  10    8     9
    //   1  12    9     11
    //   2  13    11    12
    //   3  12    10    10.5
    //   4  11    9     9.5
    //   5  14    10    13
    //
    // TR = max(H-L, |H - C[i-1]|, |L - C[i-1]|); up = H[i]-H[i-1]; down = L[i-1]-L[i]:
    //   i=1: max(3, |12-9|=3, |9-9|=0)          = 3    up=+2 down=-1  +DM=2 -DM=0
    //   i=2: max(2, |13-11|=2, |11-11|=0)       = 2    up=+1 down=-2  +DM=1 -DM=0
    //   i=3: max(2, |12-12|=0, |10-12|=2)       = 2    up=-1 down=+1  +DM=0 -DM=1
    //   i=4: max(2, |11-10.5|=0.5, |9-10.5|=1.5)= 2    up=-1 down=+1  +DM=0 -DM=1
    //   i=5: max(4, |14-9.5|=4.5, |10-9.5|=0.5) = 4.5  up=+3 down=-1  +DM=3 -DM=0
    //
    // Seed at i = period = 2 is the mean over bars 1..2; bar 0 contributes nothing:
    //   smoothTR = (3+2)/2 = 2.5   smooth+DM = (2+1)/2 = 1.5   smooth-DM = (0+0)/2 = 0
    //   +DI = 100*1.5/2.5 = 60     -DI = 0      DX = 100*|60-0|/60 = 100
    // Then Wilder forward, which at period 2 is (prev*(2-1) + x)/2 = (prev + x)/2:
    //   i=3: TR=(2.5+2)/2=2.25    +DM=(1.5+0)/2=0.75   -DM=(0+1)/2=0.5
    //        +DI = 75/2.25  = 100/3 = 33.333..   -DI = 50/2.25  = 200/9 = 22.222..
    //        DX  = 100*|300/9 - 200/9| / (500/9) = 100*100/500 = 20
    //   i=4: TR=(2.25+2)/2=2.125  +DM=(0.75+0)/2=0.375 -DM=(0.5+1)/2=0.75
    //        +DI = 37.5/2.125 = 300/17 = 17.647..  -DI = 75/2.125 = 600/17 = 35.294..
    //        DX  = 100*(300/17)/(900/17) = 100/3 = 33.333..
    //   i=5: TR=(2.125+4.5)/2=3.3125  +DM=(0.375+3)/2=1.6875  -DM=(0.75+0)/2=0.375
    //        +DI = 168.75/3.3125 = 2700/53 = 50.943..  -DI = 37.5/3.3125 = 600/53 = 11.320..
    //        DX  = 100*2100/3300 = 700/11 = 63.636..
    //
    // ADX seeds at 2*period - 1 = 3 with the mean of DX[2..3], then smooths:
    //   adx[3] = (100 + 20)/2       = 60
    //   adx[4] = (60 + 100/3)/2     = (280/3)/2   = 140/3  = 46.666..
    //   adx[5] = (140/3 + 700/11)/2 = (3640/33)/2 = 1820/33 = 55.151..
    const high = [10, 12, 13, 12, 11, 14];
    const low = [8, 9, 11, 10, 9, 10];
    const close = [9, 11, 12, 10.5, 9.5, 13];
    const { adx: strength, plusDi, minusDi } = adx(high, low, close, 2);

    expect(plusDi[2]!).toBeCloseTo(60, 10);
    expect(minusDi[2]!).toBe(0);
    expect(plusDi[3]!).toBeCloseTo(100 / 3, 10);
    expect(minusDi[3]!).toBeCloseTo(200 / 9, 10);
    expect(plusDi[4]!).toBeCloseTo(300 / 17, 10);
    expect(minusDi[4]!).toBeCloseTo(600 / 17, 10);
    expect(plusDi[5]!).toBeCloseTo(2700 / 53, 10);
    expect(minusDi[5]!).toBeCloseTo(600 / 53, 10);

    expect(strength[3]!).toBeCloseTo(60, 10);
    expect(strength[4]!).toBeCloseTo(140 / 3, 10);
    expect(strength[5]!).toBeCloseTo(1820 / 33, 10);
  });

  test("the two-stage warm-up: DI from bar `period`, ADX only from 2*period - 1", () => {
    const { high, low, close } = ohlc(60);
    const { adx: strength, plusDi, minusDi } = adx(high, low, close, 14);

    // DI needs one seed window of TR and DM, so bar 13 is still blank and bar 14 is
    // its first reading — the same bar `atr` starts on.
    for (let i = 0; i < 14; i += 1) {
      expect(isNaNAt(plusDi, i)).toBe(true);
      expect(isNaNAt(minusDi, i)).toBe(true);
    }
    for (let i = 14; i < 60; i += 1) {
      expect(Number.isFinite(plusDi[i]!)).toBe(true);
      expect(Number.isFinite(minusDi[i]!)).toBe(true);
    }

    // ADX is a second smoothing, of a DX series that itself only starts at 14, so its
    // seed window ends at 27: bar 26 blank, bar 27 the first value. This is the
    // assertion that fails the moment someone collapses the warm-up into one stage.
    for (let i = 0; i < 27; i += 1) expect(isNaNAt(strength, i)).toBe(true);
    for (let i = 27; i < 60; i += 1) expect(Number.isFinite(strength[i]!)).toBe(true);
  });

  test("matches a longhand Wilder recursion bar for bar, on all three series", () => {
    const { high, low, close } = ohlc(90);
    for (const period of [2, 5, 14]) {
      const actual = adx(high, low, close, period);
      const expected = adxByHand(high, low, close, period);
      for (let i = 0; i < close.length; i += 1) {
        for (const key of ["adx", "plusDi", "minusDi"] as const) {
          if (Number.isNaN(expected[key][i]!)) {
            expect(isNaNAt(actual[key], i)).toBe(true);
          } else {
            expect(actual[key][i]!).toBeCloseTo(expected[key][i]!, 8);
          }
        }
      }
    }
  });

  test("the smoothed true range inside it is `atr`, bar for bar", () => {
    // +DI is 100 * smooth(+DM) / smooth(TR), so `plusDi * atr / 100` reconstructs
    // smooth(+DM) if and only if the smoothed range inside `adx` is the published ATR.
    // Checking that against an independent Wilder recursion over +DM alone pins both
    // halves at once, and it is the only way to see a series the function never
    // returns. A failure here means an ADX filter and an ATR stop written into the same
    // rule disagree about how volatile the last `period` bars were.
    const { high, low, close } = ohlc(90);
    const period = 14;
    const { plusDi } = adx(high, low, close, period);
    const trueRange = atr(high, low, close, period);

    const plusDm = new Array<number>(high.length).fill(0);
    for (let i = 1; i < high.length; i += 1) {
      const up = high[i]! - high[i - 1]!;
      const down = low[i - 1]! - low[i]!;
      plusDm[i] = up > down && up > 0 ? up : 0;
    }
    let expected = 0;
    for (let i = 1; i <= period; i += 1) expected += plusDm[i]!;
    expected /= period;

    for (let i = period; i < high.length; i += 1) {
      if (i > period) expected = (expected * (period - 1) + plusDm[i]!) / period;
      expect((plusDi[i]! * trueRange[i]!) / 100).toBeCloseTo(expected, 8);
    }
  });

  test("a flat market reads a finite zero, never a NaN that poisons the recursion", () => {
    // High === low === close, so TR is 0 on every bar and both DMs are 0: 0/0 for the
    // DI pair and 0/0 again for DX. A single NaN DX would make every bar after it NaN,
    // which here is the whole series, and the ADX filter would be off for the entire
    // backtest with nothing in the results to say so.
    const { high, low, close } = flatOhlc(60, 1.2345);
    const { adx: strength, plusDi, minusDi } = adx(high, low, close, 14);

    for (let i = 14; i < 60; i += 1) {
      expect(plusDi[i]!).toBe(0);
      expect(minusDi[i]!).toBe(0);
    }
    for (let i = 27; i < 60; i += 1) expect(strength[i]!).toBe(0);
    // Stated separately because it is the property that actually matters: not one NaN
    // survives anywhere in the published stretch.
    expect(strength.slice(27).every((v) => Number.isFinite(v))).toBe(true);
  });

  test("has no direction in it: a mirrored series gives the same ADX with DI swapped", () => {
    // Reflecting the bars about a price level preserves every true range and swaps `up`
    // with `down`, so +DM and -DM trade places. ADX is built from |+DI - -DI| over
    // their sum and must come out identical; the DI lines must be exchanged. A sign
    // error in the DM comparison, or an ADX that leaks direction, shows up here.
    const rising = ohlc(90);
    const falling = mirrorOhlc(rising, 400);
    const up = adx(rising.high, rising.low, rising.close, 14);
    const down = adx(falling.high, falling.low, falling.close, 14);

    for (let i = 14; i < 90; i += 1) {
      expect(down.plusDi[i]!).toBeCloseTo(up.minusDi[i]!, 8);
      expect(down.minusDi[i]!).toBeCloseTo(up.plusDi[i]!, 8);
    }
    for (let i = 27; i < 90; i += 1) expect(down.adx[i]!).toBeCloseTo(up.adx[i]!, 8);
  });

  test("a market whose mid never falls reads maximum trend strength, both ways up", () => {
    // On bars whose midpoint rises every time, up - down is exactly twice the mid's
    // step and therefore always positive, so -DM is 0 on every bar. Then -DI is 0 and
    // DX = 100 * |+DI - 0| / (+DI + 0) = 100 however small +DI is, so the Wilder
    // average of DX is 100 from its seed onward. The mirrored series is strictly
    // falling and must read the same 100 with the DI roles exchanged.
    const rising = risingOhlc(60);
    const falling = mirrorOhlc(rising, 200);
    const up = adx(rising.high, rising.low, rising.close, 14);
    const down = adx(falling.high, falling.low, falling.close, 14);

    expect(falling.close[59]!).toBeLessThan(falling.close[0]!);
    for (let i = 14; i < 60; i += 1) {
      expect(up.minusDi[i]!).toBe(0);
      expect(down.plusDi[i]!).toBe(0);
      expect(up.plusDi[i]!).toBeGreaterThan(0);
      expect(down.minusDi[i]!).toBeCloseTo(up.plusDi[i]!, 10);
    }
    for (let i = 27; i < 60; i += 1) {
      expect(up.adx[i]!).toBeCloseTo(100, 10);
      expect(down.adx[i]!).toBeCloseTo(100, 10);
    }
  });

  test("short histories give DI without a fabricated ADX, and never throw", () => {
    const { high, low, close } = ohlc(20);
    // 20 bars is more than the one 14-bar seed window DI needs and fewer than the two
    // ADX needs, so DI is publishable and ADX is not. Inventing an ADX here — from two
    // or three DX values instead of fourteen — is the shortcut that makes the opening
    // bars of every backtest look strongly trending.
    const short = adx(high, low, close, 14);
    expect(short.adx.every((v) => Number.isNaN(v))).toBe(true);
    expect(Number.isFinite(short.plusDi[14]!)).toBe(true);
    expect(Number.isFinite(short.minusDi[19]!)).toBe(true);

    // Not even one seed window: every series blank.
    const tooShort = ohlc(14);
    const none = adx(tooShort.high, tooShort.low, tooShort.close, 14);
    expect(none.adx.every((v) => Number.isNaN(v))).toBe(true);
    expect(none.plusDi.every((v) => Number.isNaN(v))).toBe(true);
    expect(none.minusDi.every((v) => Number.isNaN(v))).toBe(true);

    // A single bar has no previous close, so directional movement is undefined.
    const one = adx([10], [8], [9], 14);
    expect(one.adx.length).toBe(1);
    expect(isNaNAt(one.adx, 0)).toBe(true);
    expect(isNaNAt(one.plusDi, 0)).toBe(true);

    // A nonsensical period returns blanks rather than dividing by zero.
    const zero = adx(high, low, close, 0);
    expect(zero.adx.every((v) => Number.isNaN(v))).toBe(true);
    expect(zero.plusDi.every((v) => Number.isNaN(v))).toBe(true);
  });
});

/**
 * The stochastic oscillator: where the close sits inside the recent high-low range.
 *
 * THE BUGS THESE GUARD
 *   1. An exclusive window. `rollingHigh` and `rollingLow` in the same module
 *      deliberately exclude the current bar, because a breakout rule must not be
 *      satisfied by the bar's own high. Reusing them here is the single most likely
 *      way to break this function, and it is almost invisible: the series still looks
 *      like a stochastic, it just reads above 100 or below 0 on every bar that makes a
 *      new extreme, so the 80 and 20 levels stop meaning anything.
 *   2. A NaN on a zero-width range. 0/0 must read 50 — the close is at neither
 *      extreme. NaN would enter the %K and then the %D running sum and never leave,
 *      so one motionless hour on an illiquid pair would disable the oscillator for the
 *      rest of the run.
 *   3. A collapsed warm-up. Three averages stack here, so the first %D is
 *      kPeriod - 1 + (kSmoothing - 1) + (dPeriod - 1) bars in. Publishing either line
 *      early means crossovers measured against a partial average.
 */
describe("stochastic", () => {
  test("hand-computed raw %K on six bars with kPeriod 3 and no smoothing", () => {
    // Bars:
    //   i  H   L   C
    //   0  12  10  11
    //   1  13  11  12
    //   2  14  10  13
    //   3  15  12  12.5
    //   4  16  14  15
    //   5  15  13  14
    //
    // %K = 100 * (C - lowest low) / (highest high - lowest low) over the last 3 bars
    // INCLUDING bar i, so the first reading is at i = 2:
    //   i=2: window 0..2  high max(12,13,14)=14  low min(10,11,10)=10  span 4
    //        100*(13-10)/4 = 300/4 = 75
    //   i=3: window 1..3  high max(13,14,15)=15  low min(11,10,12)=10  span 5
    //        100*(12.5-10)/5 = 250/5 = 50
    //   i=4: window 2..4  high max(14,15,16)=16  low min(10,12,14)=10  span 6
    //        100*(15-10)/6 = 500/6 = 250/3 = 83.333..
    //   i=5: window 3..5  high max(15,16,15)=16  low min(12,14,13)=12  span 4
    //        100*(14-12)/4 = 200/4 = 50
    //
    // With kSmoothing = 1 the %K line IS that raw series, and with dPeriod = 3 the %D
    // line is its 3-bar mean, first available at 2 + 2 = 4:
    //   d[4] = (75 + 50 + 250/3)/3 = (625/3)/3 = 625/9 = 69.444..
    //   d[5] = (50 + 250/3 + 50)/3 = (550/3)/3 = 550/9 = 61.111..
    const high = [12, 13, 14, 15, 16, 15];
    const low = [10, 11, 10, 12, 14, 13];
    const close = [11, 12, 13, 12.5, 15, 14];
    const { k, d } = stochastic(high, low, close, 3, 1, 3);

    expect(isNaNAt(k, 0)).toBe(true);
    expect(isNaNAt(k, 1)).toBe(true);
    // Compared to a tolerance rather than exactly, even though the arithmetic above is
    // exact in binary: `sma` carries a running sum, so at kSmoothing = 1 it adds each
    // raw value and subtracts the one before it, and 250/3 passing through that leaves
    // about 1e-14 of residue on the bars after it. That is the smoothing's rounding,
    // not the window's, and asserting bit-equality here would make the test brittle
    // about something it is not checking.
    expect(k[2]!).toBe(75);
    expect(k[3]!).toBeCloseTo(50, 10);
    expect(k[4]!).toBeCloseTo(250 / 3, 10);
    expect(k[5]!).toBeCloseTo(50, 10);

    for (let i = 0; i < 4; i += 1) expect(isNaNAt(d, i)).toBe(true);
    expect(d[4]!).toBeCloseTo(625 / 9, 10);
    expect(d[5]!).toBeCloseTo(550 / 9, 10);
  });

  test("hand-computed slowing: kSmoothing 3 averages the same three raw readings", () => {
    // Same bars as above. Slowing by 3 makes %K the 3-bar mean of raw %K, so its first
    // value lands at (kPeriod - 1) + (kSmoothing - 1) = 2 + 2 = 4:
    //   k[4] = (75 + 50 + 250/3)/3 = 625/9 = 69.444..
    //   k[5] = (50 + 250/3 + 50)/3 = 550/9 = 61.111..
    // %D would then need three of those, first at 4 + 2 = 6 — one bar past the end of
    // a six-bar history, so the whole %D line is blank. A shortcut that starts %D as
    // soon as one %K exists would publish a signal line here.
    const high = [12, 13, 14, 15, 16, 15];
    const low = [10, 11, 10, 12, 14, 13];
    const close = [11, 12, 13, 12.5, 15, 14];
    const { k, d } = stochastic(high, low, close, 3, 3, 3);

    for (let i = 0; i < 4; i += 1) expect(isNaNAt(k, i)).toBe(true);
    expect(k[4]!).toBeCloseTo(625 / 9, 10);
    expect(k[5]!).toBeCloseTo(550 / 9, 10);
    expect(d.every((v) => Number.isNaN(v))).toBe(true);
  });

  test("the window includes the current bar, so a close at a new high reads exactly 100", () => {
    // Bar 3 makes a new high of 20 and closes there. Inclusive window over bars 1..3:
    //   high max(11,12,20) = 20, low min(9,10,11) = 9, span 11
    //   100 * (20 - 9) / 11 = 100 exactly.
    // An exclusive window — bars 0..2, as `rollingHigh`/`rollingLow` would give —
    // would use high 12 and low 8 and report 100 * (20 - 8) / 4 = 300. That is the
    // reading a copy of those helpers produces, and it is why they are not reused.
    const highs = [10, 11, 12, 20];
    const lows = [8, 9, 10, 11];
    const closes = [9, 10, 11, 20];
    const { k } = stochastic(highs, lows, closes, 3, 1, 1);
    expect(k[3]!).toBe(100);
    // Bar 2, for the same reason, is the ordinary interior case: window 0..2, high 12,
    // low 8, span 4, close 11 gives 100 * 3 / 4 = 75.
    expect(k[2]!).toBe(75);
  });

  test("a close at a new low reads exactly 0, for the same inclusive-window reason", () => {
    // Bar 3 drops to a low of 2 and closes there. Window 1..3: high max(11,12,11)=12,
    // low min(9,10,2)=2, span 10, so 100 * (2 - 2) / 10 = 0. An exclusive window would
    // take low 9 from bars 0..2 and report 100 * (2 - 9) / 3 = -233.3, a value no
    // oversold threshold is written against.
    const highs = [12, 11, 12, 11];
    const lows = [10, 9, 10, 2];
    const closes = [11, 10, 11, 2];
    const { k } = stochastic(highs, lows, closes, 3, 1, 1);
    expect(k[3]!).toBe(0);
  });

  test("never leaves 0-100 on a real series, which an exclusive window would", () => {
    // The general form of the two tests above. Every bar that sets a new extreme is a
    // chance to escape the range, and `ohlc` sets plenty of them.
    const { high, low, close } = ohlc(120);
    const { k, d } = stochastic(high, low, close, 14, 1, 3);
    for (const series of [k, d]) {
      for (const value of series) {
        if (Number.isNaN(value)) continue;
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });

  test("a zero-width range reads exactly 50, and both averages of it stay 50", () => {
    // A motionless instrument: high === low, so the position of the close in the range
    // is 0/0 on every bar. 50 is the limit and the only answer that leaves both
    // "%K above 80" and "%K below 20" false. Because it is finite it also survives the
    // two moving averages stacked on top, which a NaN would not.
    const { high, low, close } = flatOhlc(30, 1.5);
    const { k, d } = stochastic(high, low, close, 14, 3, 3);

    // Raw %K starts at 13, %K at 13 + 2 = 15, %D at 15 + 2 = 17.
    for (let i = 0; i < 15; i += 1) expect(isNaNAt(k, i)).toBe(true);
    for (let i = 15; i < 30; i += 1) expect(k[i]!).toBe(50);
    for (let i = 0; i < 17; i += 1) expect(isNaNAt(d, i)).toBe(true);
    for (let i = 17; i < 30; i += 1) expect(d[i]!).toBe(50);
  });

  test("the default (14, 3, 3) warm-up is cumulative across all three averages", () => {
    const { high, low, close } = ohlc(60);
    const { k, d } = stochastic(high, low, close);

    // Raw %K needs 14 bars, so it starts at 13. The 3-bar slowing pushes %K to 15, and
    // the 3-bar %D average pushes the signal line to 17. Each stage costs its own
    // period - 1 bars; treating the smoothing as free is the off-by-two here.
    for (let i = 0; i < 15; i += 1) expect(isNaNAt(k, i)).toBe(true);
    for (let i = 15; i < 60; i += 1) expect(Number.isFinite(k[i]!)).toBe(true);
    for (let i = 0; i < 17; i += 1) expect(isNaNAt(d, i)).toBe(true);
    for (let i = 17; i < 60; i += 1) expect(Number.isFinite(d[i]!)).toBe(true);
  });

  test("the defaults are the slow stochastic, not the fast one", () => {
    // MT4 and MT5 ship a slowing factor of 3, and rules arrive here already written
    // against that line. If the defaults were the fast form, %K would equal raw %K and
    // start two bars earlier — and would touch 80 and 20 far more often than the chart
    // the trader read.
    const { high, low, close } = ohlc(60);
    const slow = stochastic(high, low, close);
    const fast = stochastic(high, low, close, 14, 1, 3);
    expect(isNaNAt(slow.k, 13)).toBe(true);
    expect(Number.isFinite(fast.k[13]!)).toBe(true);
    expect(slow.k[40]!).not.toBeCloseTo(fast.k[40]!, 6);
  });

  test("matches a longhand recomputation for several parameter triples", () => {
    const { high, low, close } = ohlc(120);
    const triples: [number, number, number][] = [
      [14, 3, 3],
      [14, 1, 3],
      [5, 3, 5],
      [3, 1, 1],
      [21, 5, 2],
    ];
    for (const [kPeriod, kSmoothing, dPeriod] of triples) {
      const actual = stochastic(high, low, close, kPeriod, kSmoothing, dPeriod);
      const expected = stochasticByHand(high, low, close, kPeriod, kSmoothing, dPeriod);
      for (let i = 0; i < close.length; i += 1) {
        for (const key of ["k", "d"] as const) {
          if (Number.isNaN(expected[key][i]!)) {
            expect(isNaNAt(actual[key], i)).toBe(true);
          } else {
            expect(actual[key][i]!).toBeCloseTo(expected[key][i]!, 8);
          }
        }
      }
      // kSmoothing 1 is the fast form: %K is the raw series untouched.
      if (kSmoothing === 1) {
        for (let i = kPeriod - 1; i < close.length; i += 1) {
          expect(actual.k[i]!).toBeCloseTo(expected.raw[i]!, 10);
        }
      }
    }
  });

  test("boundaries: a period longer than the history, a single bar, a zero period", () => {
    const { high, low, close } = ohlc(10);
    const tooShort = stochastic(high, low, close, 14, 3, 3);
    expect(tooShort.k.every((v) => Number.isNaN(v))).toBe(true);
    expect(tooShort.d.every((v) => Number.isNaN(v))).toBe(true);

    // One bar with every period at 1: the window is the bar itself, so %K is where the
    // close sits between that bar's own low and high — 100 * (9 - 8) / (10 - 8) = 50 —
    // and %D, a one-bar average, equals it.
    const single = stochastic([10], [8], [9], 1, 1, 1);
    expect(single.k[0]!).toBe(50);
    expect(single.d[0]!).toBe(50);

    for (const bad of [
      stochastic(high, low, close, 0, 3, 3),
      stochastic(high, low, close, 3, 0, 3),
      stochastic(high, low, close, 3, 3, 0),
    ]) {
      expect(bad.k.every((v) => Number.isNaN(v))).toBe(true);
      expect(bad.d.every((v) => Number.isNaN(v))).toBe(true);
    }
  });
});

/** A deterministic multi-day hourly feed, hours 0-23 of consecutive UTC days. */
function sessionBars(
  days: number,
  barsPerDay: number,
): { times: number[]; high: number[]; low: number[]; close: number[]; volume: number[] } {
  const times: number[] = [];
  const high: number[] = [];
  const low: number[] = [];
  const close: number[] = [];
  const volume: number[] = [];
  // A fixed epoch, not `Date.now()`: `tests/backtest/reproducibility.test.ts` bans the
  // clock, and a VWAP suite that anchors to the real day would pass or fail depending
  // on the hour it ran.
  const start = Date.UTC(2024, 0, 1);
  for (let d = 0; d < days; d += 1) {
    for (let b = 0; b < barsPerDay; b += 1) {
      const i = d * barsPerDay + b;
      times.push(start + d * 86_400_000 + b * 3_600_000);
      const mid = 1.1 + 0.002 * Math.sin(i / 5) + 0.0005 * b;
      high.push(mid + 0.0008);
      low.push(mid - 0.0008);
      close.push(mid + 0.0004 * Math.cos(i / 3));
      // Uneven volume, so a weighted mean and an unweighted one cannot coincide.
      volume.push(500 + 100 * ((i % 7) + 1));
    }
  }
  return { times, high, low, close, volume };
}

/** Session VWAP written out longhand from the definition. */
function vwapByHand(
  times: number[],
  high: number[],
  low: number[],
  close: number[],
  volume: number[],
): number[] {
  const out: number[] = [];
  let day = Number.NaN;
  let notional = 0;
  let traded = 0;
  for (let i = 0; i < times.length; i += 1) {
    const bucket = Math.floor(times[i]! / 86_400_000);
    if (bucket !== day) {
      day = bucket;
      notional = 0;
      traded = 0;
    }
    const typical = (high[i]! + low[i]! + close[i]!) / 3;
    const size = volume[i] ?? 0;
    notional += typical * size;
    traded += size;
    out.push(traded === 0 ? Number.NaN : notional / traded);
  }
  return out;
}

/**
 * Session VWAP: the volume-weighted average price since UTC midnight.
 *
 * THE BUGS THESE GUARD
 *   1. A rolling window instead of a cumulative one. A 20-bar volume-weighted mean is
 *      a different indicator wearing VWAP's name, and it loses the one property VWAP
 *      is used for — that the morning's volume still weighs on the afternoon's line.
 *   2. A missing session reset. Carry Friday's notional into Monday and the line sits
 *      wherever last week left it, on the wrong side of price, for hours.
 *   3. An unweighted fallback when volume is zero. Spot FX feeds report zero volume
 *      routinely, and quietly substituting the plain mean of typical prices means the
 *      trader is comparing price against a rule the engine invented. NaN compares false
 *      against everything, so the rule visibly never fires instead.
 */
describe("vwap", () => {
  test("hand-computed across a UTC midnight, five bars", () => {
    // Bars, three at the end of 1 Jan 2024 and two at the start of 2 Jan:
    //   i  hour        H   L   C   V     typical = (H+L+C)/3
    //   0  Jan 1 21:00 11  9   10  100   30/3 = 10
    //   1  Jan 1 22:00 13  11  12  300   36/3 = 12
    //   2  Jan 1 23:00 16  14  15  200   45/3 = 15
    //   3  Jan 2 00:00 20  16  18  50    54/3 = 18
    //   4  Jan 2 01:00 22  20  21  150   63/3 = 21
    //
    // Day 1 accumulates:
    //   i=0: 10*100 = 1000 over 100          -> 10
    //   i=1: (1000 + 12*300) = 4600 over 400 -> 11.5
    //   i=2: (4600 + 15*200) = 7600 over 600 -> 38/3 = 12.666..
    // Bar 3 crosses UTC midnight, so the sums restart from nothing:
    //   i=3: 18*50 = 900 over 50             -> 18, the bar's own typical price
    //   i=4: (900 + 21*150) = 4050 over 200  -> 20.25
    // Without the reset bar 3 would read (7600 + 900)/650 = 13.077, five points below
    // a session whose every trade printed near 18 — which is how a missing reset looks
    // on a chart: a line stuck under price for the first hours of the day.
    const day1 = Date.UTC(2024, 0, 1);
    const day2 = Date.UTC(2024, 0, 2);
    const times = [
      day1 + 21 * 3_600_000,
      day1 + 22 * 3_600_000,
      day1 + 23 * 3_600_000,
      day2,
      day2 + 3_600_000,
    ];
    const series = vwap(
      times,
      [11, 13, 16, 20, 22],
      [9, 11, 14, 16, 20],
      [10, 12, 15, 18, 21],
      [100, 300, 200, 50, 150],
    );

    expect(series[0]!).toBe(10);
    expect(series[1]!).toBe(11.5);
    expect(series[2]!).toBeCloseTo(38 / 3, 10);
    // The headline assertion: the first bar of a session is its own typical price, with
    // none of the previous day's volume in it.
    expect(series[3]!).toBe(18);
    expect(series[4]!).toBe(20.25);
  });

  test("the first bar of every session equals that bar's typical price exactly", () => {
    const { times, high, low, close, volume } = sessionBars(5, 24);
    const series = vwap(times, high, low, close, volume);
    for (let i = 0; i < times.length; i += 1) {
      const isSessionOpen =
        i === 0 || Math.floor(times[i]! / 86_400_000) !== Math.floor(times[i - 1]! / 86_400_000);
      if (!isSessionOpen) continue;
      // One bar of volume, whatever its size, cancels out of the quotient entirely.
      expect(series[i]!).toBeCloseTo((high[i]! + low[i]! + close[i]!) / 3, 12);
    }
  });

  test("a weekend gap resets too: a three-day jump carries nothing across", () => {
    // Friday's last bar and Monday's first. Any change of day bucket resets, so the
    // size of the gap is irrelevant — what matters is that Monday does not open
    // anchored to Friday's volume.
    const friday = Date.UTC(2024, 0, 5) + 23 * 3_600_000;
    const monday = Date.UTC(2024, 0, 8);
    const series = vwap([friday, monday], [11, 31], [9, 29], [10, 30], [1_000_000, 1]);
    expect(series[0]!).toBe(10);
    // A single unit of Monday volume outweighs a million units of Friday's, because
    // Friday's is not there at all.
    expect(series[1]!).toBe(30);
  });

  test("no volume means NaN, never the unweighted mean of typical prices", () => {
    // Three bars in one session with typical prices 10, 20 and 30. The first two trade
    // nothing, so the session's cumulative volume is 0 and the quotient is 0/0.
    const day = Date.UTC(2024, 0, 1);
    const times = [day, day + 3_600_000, day + 2 * 3_600_000];
    const series = vwap(times, [11, 21, 31], [9, 19, 29], [10, 20, 30], [0, 0, 500]);

    expect(isNaNAt(series, 0)).toBe(true);
    expect(isNaNAt(series, 1)).toBe(true);
    // Bar 2 is the first with volume, so it is the only bar in the weighted average:
    // 30*500 / 500 = 30. The tempting fallback — the plain mean of the three typical
    // prices — would read (10+20+30)/3 = 20, ten points away, and would be a different
    // indicator wearing VWAP's label.
    expect(series[2]!).toBe(30);
    expect(series[2]!).not.toBe(20);
  });

  test("an all-zero-volume feed gives an all-NaN series, and does not throw", () => {
    const { times, high, low, close } = sessionBars(3, 24);
    const series = vwap(times, high, low, close, new Array<number>(times.length).fill(0));
    expect(series.length).toBe(times.length);
    expect(series.every((v) => Number.isNaN(v))).toBe(true);
  });

  test("matches a longhand cumulative recomputation, and stays inside the session range", () => {
    const { times, high, low, close, volume } = sessionBars(4, 24);
    const series = vwap(times, high, low, close, volume);
    const expected = vwapByHand(times, high, low, close, volume);

    let sessionMin = Infinity;
    let sessionMax = -Infinity;
    for (let i = 0; i < times.length; i += 1) {
      expect(series[i]!).toBeCloseTo(expected[i]!, 12);
      // A weighted mean of the session's typical prices cannot leave their range. This
      // catches a reset that fires on the wrong bar even when the arithmetic is right,
      // because a stale numerator over a fresh denominator escapes the range at once.
      const isSessionOpen =
        i === 0 || Math.floor(times[i]! / 86_400_000) !== Math.floor(times[i - 1]! / 86_400_000);
      if (isSessionOpen) {
        sessionMin = Infinity;
        sessionMax = -Infinity;
      }
      const typical = (high[i]! + low[i]! + close[i]!) / 3;
      sessionMin = Math.min(sessionMin, typical);
      sessionMax = Math.max(sessionMax, typical);
      expect(series[i]!).toBeGreaterThanOrEqual(sessionMin - 1e-12);
      expect(series[i]!).toBeLessThanOrEqual(sessionMax + 1e-12);
    }
  });

  test("boundaries: one bar, an empty feed, and a short volume column", () => {
    const day = Date.UTC(2024, 0, 1);
    // A single bar is its own session, so VWAP is its typical price: (11+9+10)/3 = 10.
    expect(vwap([day], [11], [9], [10], [100])[0]!).toBe(10);
    expect(vwap([], [], [], [], [])).toEqual([]);

    // A feed that hands over a truncated volume column is treated as zero volume on the
    // missing bars rather than crashing — the honest result is the no-volume NaN, and
    // here bars 1 and 2 simply add nothing to a session that already has 100 units.
    const times = [day, day + 3_600_000, day + 2 * 3_600_000];
    const short = vwap(times, [11, 21, 31], [9, 19, 29], [10, 20, 30], [100]);
    expect(short[0]!).toBe(10);
    expect(short[1]!).toBe(10);
    expect(short[2]!).toBe(10);
  });
});

/**
 * Bollinger bandwidth and %B — the two derived readings, and the two scales they use.
 *
 * THE BUGS THESE GUARD
 *   1. The wrong scale. `bandwidth` is a percentage of the basis, so a 20-period FX
 *      band reads about 4, not 0.04. Return the raw ratio and every "bandwidth below 4"
 *      squeeze filter in circulation becomes true on every bar — a filter that never
 *      filters, which is the hardest kind of wrong to notice. `percentB` is the
 *      opposite: it must stay on the 0-1 scale, because its entire content is the
 *      landmarks 0, 0.5 and 1, and traders state the rule as "%B above 1".
 *   2. A NaN or a divide-by-zero on a flat window. The bands collapse onto the basis,
 *      %B is 0/0, and 0.5 is the exact limit.
 *   3. Derived readings computed from a different window than the published bands, so
 *      the number shown and the number tested disagree.
 */
describe("bollinger bandwidth and %B", () => {
  test("hand-computed on the textbook sigma set, period 8", () => {
    // The standard-deviation teaching set {2, 4, 4, 4, 5, 5, 7, 9}: mean 5, population
    // variance 4, sigma exactly 2. Taken as one 8-bar window with multiplier 2:
    //   mean       = (2+4+4+4+5+5+7+9)/8 = 40/8 = 5
    //   deviations = -3, -1, -1, -1, 0, 0, 2, 4
    //   squares    = 9 + 1 + 1 + 1 + 0 + 0 + 4 + 16 = 32, so variance = 32/8 = 4
    //   sigma      = 2, spread = 2 * 2 = 4
    //   upper = 9, middle = 5, lower = 1
    //   bandwidth = 100 * (9 - 1) / 5 = 800/5 = 160     <- percent of the basis
    //   percentB  = (9 - 1) / (9 - 1) = 1               <- the 0-1 scale
    // The last value sits exactly on the upper band, so this doubles as the %B = 1
    // landmark. Note the two magnitudes: 160 and 1, from the same window. A bandwidth
    // returned as the raw ratio would read 1.6 here, which is close enough to a
    // plausible %B to slip through a careless review.
    const values = [2, 4, 4, 4, 5, 5, 7, 9];
    const { middle, upper, lower, bandwidth, percentB } = bollinger(values, 8, 2);

    expect(middle[7]!).toBe(5);
    expect(upper[7]!).toBe(9);
    expect(lower[7]!).toBe(1);
    expect(bandwidth[7]!).toBe(160);
    expect(percentB[7]!).toBe(1);
  });

  test("hand-computed on a four-bar window, with %B strictly inside the band", () => {
    // values = [10, 10, 14, 14], one 4-bar window, multiplier 2:
    //   mean       = 48/4 = 12
    //   deviations = -2, -2, 2, 2 -> squares 4+4+4+4 = 16, variance = 16/4 = 4
    //   sigma      = 2, spread = 4, upper = 16, lower = 8
    //   bandwidth  = 100 * (16 - 8) / 12 = 800/12 = 200/3 = 66.666..
    //   percentB   = (14 - 8) / (16 - 8) = 6/8 = 0.75
    // 66.7 rather than 0.667 is the whole point of the bandwidth assertion, and 0.75
    // rather than 75 is the whole point of the %B one.
    const { bandwidth, percentB } = bollinger([10, 10, 14, 14], 4, 2);
    expect(bandwidth[3]!).toBeCloseTo(200 / 3, 10);
    expect(percentB[3]!).toBe(0.75);
    // Restated as the scale check a reader can see at a glance.
    expect(bandwidth[3]!).toBeGreaterThan(1);
    expect(percentB[3]!).toBeLessThan(1);
  });

  test("%B is exactly 1 at the upper band and exactly 0 at the lower", () => {
    // period 2, multiplier 1, values [10, 14, 10]. Both windows are the pair {10, 14}:
    //   mean = 12, deviations -2 and +2, variance = 8/2 = 4, sigma = 2
    //   spread = 1 * 2 = 2, so upper = 14 and lower = 10 exactly
    //   bar 1 closes at 14 = upper -> percentB = (14 - 10)/(14 - 10) = 1
    //   bar 2 closes at 10 = lower -> percentB = (10 - 10)/(14 - 10) = 0
    // Both landmarks are exact on this window, which is what makes them assertable with
    // `toBe`: a %B on the 0-100 scale would read 100 and 0 and only one of the two
    // assertions would catch it.
    const { upper, lower, percentB } = bollinger([10, 14, 10], 2, 1);
    expect(upper[1]!).toBe(14);
    expect(lower[1]!).toBe(10);
    expect(percentB[1]!).toBe(1);
    expect(upper[2]!).toBe(14);
    expect(lower[2]!).toBe(10);
    expect(percentB[2]!).toBe(0);
  });

  test("%B is exactly 0.5 at the basis, whatever the multiplier", () => {
    // values [11, 9, 13, 15, 12] over one 5-bar window:
    //   mean       = 60/5 = 12, and the last value is 12 as well
    //   deviations = -1, -3, 1, 3, 0 -> squares 1+9+1+9+0 = 20, variance = 20/5 = 4
    //   sigma      = 2, so the spread is 2*multiplier and the band is 12 +/- 2*multiplier
    //   percentB   = (12 - (12 - spread)) / (2 * spread) = spread / (2 * spread) = 0.5
    // Definitionally that 0.5 holds for any non-zero spread, so the multiplier cannot
    // move it — which is what the loop below asserts. The window is chosen so sigma is
    // exactly 2 rather than an irrational: with an irrational sigma the identity is
    // still true but `value - (mean - spread)` rounds a bit off `spread`, and the
    // assertion would then be measuring floating-point noise instead of the definition.
    // A %B that quietly divided by the wrong span would drift off 0.5 as the multiplier
    // changed, and this is the cheapest way to see that.
    for (const multiplier of [1, 2, 3]) {
      const { middle, upper, lower, percentB } = bollinger([11, 9, 13, 15, 12], 5, multiplier);
      expect(middle[4]!).toBe(12);
      expect(upper[4]!).toBe(12 + 2 * multiplier);
      expect(lower[4]!).toBe(12 - 2 * multiplier);
      expect(percentB[4]!).toBe(0.5);
    }
  });

  test("a zero-width band reads bandwidth 0 and %B exactly 0.5", () => {
    // The same flat series the band-width test above uses. Both derived readings have
    // the collapsed band in their denominator, so both are the 0/0 case: bandwidth is
    // 0 because the numerator is genuinely zero, and %B is the 0.5 limit rather than
    // the NaN that would spread into anything averaging it later.
    const flat = new Array<number>(40).fill(1.2345);
    const { bandwidth, percentB } = bollinger(flat, 20, 2);
    for (let i = 19; i < flat.length; i += 1) {
      expect(bandwidth[i]!).toBe(0);
      expect(percentB[i]!).toBe(0.5);
    }
  });

  test("a basis of zero makes bandwidth NaN without touching %B", () => {
    // values [-1, 1] over one 2-bar window: mean = 0, variance = 1, sigma = 1,
    // spread = 2, so upper = 2 and lower = -2. Bandwidth divides the width by the
    // basis, and there is no meaningful percentage of zero, so it is NaN. %B has the
    // band width in its denominator instead and is perfectly well defined:
    //   (1 - (-2)) / (2 - (-2)) = 3/4 = 0.75.
    // A shared guard clause that blanked both on a zero basis would lose that.
    const { middle, bandwidth, percentB } = bollinger([-1, 1], 2, 2);
    expect(middle[1]!).toBe(0);
    expect(isNaNAt(bandwidth, 1)).toBe(true);
    expect(percentB[1]!).toBe(0.75);
  });

  test("%B leaves 0-1 exactly when price closes outside a band", () => {
    // The landmarks are only useful if the series actually crosses them. On a series
    // that breaks out both ways, %B must exceed 1 above the upper band and go below 0
    // beneath the lower one — a %B clamped into 0-1 would make "%B above 1" dead.
    const values = wave(200);
    const { upper, lower, percentB } = bollinger(values, 20, 2);
    let above = 0;
    let below = 0;
    for (let i = 19; i < values.length; i += 1) {
      if (values[i]! > upper[i]!) {
        expect(percentB[i]!).toBeGreaterThan(1);
        above += 1;
      }
      if (values[i]! < lower[i]!) {
        expect(percentB[i]!).toBeLessThan(0);
        below += 1;
      }
    }
    expect(above).toBeGreaterThan(0);
    expect(below).toBeGreaterThan(0);
  });

  test("both derived series are recomputable from the definition, bar for bar", () => {
    for (const values of [ramp(80), wave(200)]) {
      const period = 20;
      const { bandwidth, percentB } = bollinger(values, period, 2);
      for (let i = period - 1; i < values.length; i += 1) {
        const window = values.slice(i - period + 1, i + 1);
        const mean = window.reduce((a, b) => a + b, 0) / period;
        const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / period;
        const sigma = Math.sqrt(variance);
        const top = mean + 2 * sigma;
        const bottom = mean - 2 * sigma;
        expect(bandwidth[i]!).toBeCloseTo((100 * (top - bottom)) / mean, 8);
        expect(percentB[i]!).toBeCloseTo((values[i]! - bottom) / (top - bottom), 8);
      }
    }
  });

  test("both derived series agree with the bands published alongside them", () => {
    // Cheap, and it is the only assertion that would survive someone recomputing the
    // window for bandwidth with a different period than the bands use. The number on
    // the chart and the number the rule tests have to come from one window.
    const values = wave(200);
    const { middle, upper, lower, bandwidth, percentB } = bollinger(values, 20, 2);
    for (let i = 19; i < values.length; i += 1) {
      expect(bandwidth[i]!).toBeCloseTo((100 * (upper[i]! - lower[i]!)) / middle[i]!, 8);
      expect(percentB[i]!).toBeCloseTo((values[i]! - lower[i]!) / (upper[i]! - lower[i]!), 8);
    }
  });

  test("bandwidth and %B warm up with the bands, not before", () => {
    const values = ramp(80);
    const { bandwidth, percentB } = bollinger(values, 20, 2);
    // Both are functions of the window, so they cannot exist before it is full: bar 18
    // blank, bar 19 the first reading. The convention is NaN, matching `atr` and `rsi`.
    for (let i = 0; i < 19; i += 1) {
      expect(isNaNAt(bandwidth, i)).toBe(true);
      expect(isNaNAt(percentB, i)).toBe(true);
    }
    for (let i = 19; i < values.length; i += 1) {
      expect(Number.isFinite(bandwidth[i]!)).toBe(true);
      expect(Number.isFinite(percentB[i]!)).toBe(true);
    }
  });

  test("boundaries: a period longer than the history, a single bar, a zero period", () => {
    const short = bollinger(ramp(5), 20, 2);
    for (const series of [
      short.middle,
      short.upper,
      short.lower,
      short.bandwidth,
      short.percentB,
    ]) {
      expect(series.every((v) => Number.isNaN(v))).toBe(true);
    }

    // A one-bar window has no dispersion, so the bands sit on the value: width 0 and
    // the %B midpoint. This is the zero-width case at its smallest.
    const single = bollinger([5], 1, 2);
    expect(single.middle[0]!).toBe(5);
    expect(single.bandwidth[0]!).toBe(0);
    expect(single.percentB[0]!).toBe(0.5);

    const zero = bollinger(ramp(40), 0, 2);
    expect(zero.bandwidth.every((v) => Number.isNaN(v))).toBe(true);
    expect(zero.percentB.every((v) => Number.isNaN(v))).toBe(true);
  });
});
