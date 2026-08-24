/**
 * The backtest engine, tested against series whose every interesting bar is named.
 *
 * WHY THIS SUITE EXISTS
 * `engine.ts` states two rules in its header — no look-ahead, and pessimism where the
 * data is silent — and both are the kind of rule that fails silently. A backtest with
 * look-ahead does not crash; it returns a better number. So the first block below is a
 * regression test for a real bug: `stopDistanceAt` used to size the position from
 * `atrSeries[fillIndex]`, and ATR is inclusive of its own bar, so the position was
 * sized from the range of the very bar it was about to trade through. The fix reads
 * `atrSeries[fillIndex - 1]` — the signal bar, the last one whose range was genuinely
 * known when the signal fired.
 *
 * HOW THE STOP DISTANCE IS MADE OBSERVABLE
 * `stopDist` is internal to the engine and never reported. Three separate identities
 * recover it from what a trade does report, and the tests use whichever is exact for
 * the exit in question:
 *
 *   (a) rMultiple = dir * (exit - entry) / stopDist, so stopDist = dir * (exit - entry)
 *       / rMultiple. Exact only when the exit price was not itself set by the stop —
 *       a stop-out gives rMultiple = -1 whatever the distance was, which says nothing.
 *   (b) pnl = dir * (exit - entry) * units and units = riskAmount / stopDist, so
 *       stopDist = dir * (exit - entry) * riskAmount / pnl. Same caveat, but `pnl` is
 *       rounded to 2dp against `rMultiple`'s 2 significant figures after the point, so
 *       on a P&L in the hundreds it is three orders of magnitude tighter.
 *   (c) When the trade is stopped out, the recorded exit *is* the stop, so
 *       stopDist = dir * (entry - exit) exactly. Degenerate for (a) and (b) and the
 *       sharpest of the three where it applies.
 *
 * Every expectation is derived by importing `atr` and running it over the same bars
 * the engine saw, never by pasting a number in. A hardcoded 3.5714285714 would keep
 * passing if `atr` itself broke.
 */

import { describe, expect, test } from "bun:test";

import {
  BacktestError,
  runBacktest,
  type BacktestRunResult,
} from "../../src/lib/backtest/engine.ts";
import { atr } from "../../src/lib/backtest/indicators.ts";
import type { InstrumentSpec } from "../../src/lib/backtest/instrument.ts";
import { OPEN, type Candle } from "../../src/lib/marketData/types.ts";
import type { BacktestTrade } from "../../src/lib/types/index.ts";
import {
  BASE,
  barIndicesFromId,
  columns,
  crossBar,
  crossUp,
  CROSS_INDEX,
  FILL_INDEX,
  flat,
  INITIAL_CAPITAL,
  longStrategy,
  padTo,
  runInput,
  STOP_ATR_MULTIPLE,
  TARGET_R,
  toCandles,
  TRIGGER,
  untestable,
  WARMUP,
  type BarSpec,
} from "./fixtures.ts";

/** Enough bars to clear MIN_BARS with room for a post-trade tail. */
const TOTAL_BARS = 60;

/** The ATR period `riskRules()`'s "2 x ATR(14)" stop resolves to. */
const ATR_PERIOD = 14;

/** What one trade risks: 1% of 100,000. The engine's `units` divides this by the stop. */
const RISK_AMOUNT = (INITIAL_CAPITAL * 1) / 100;

/**
 * The flat warm-up, then the bars a test cares about, then flat bars at `tailPrice`.
 *
 * The tail matters as much as the interesting bars: it has to sit on one side of
 * `TRIGGER` so `crosses_above` cannot fire a second time, or a test asserting on
 * `trades[0]` is quietly asserting on one of several.
 */
function build(tail: BarSpec[], tailPrice: number, total = TOTAL_BARS): Candle[] {
  return toCandles(padTo([...flat(BASE, WARMUP), ...tail], total, tailPrice));
}

/** ATR over the same bars the engine built its own series from. */
function atrAt(candles: Candle[], index: number, period = ATR_PERIOD): number {
  const bars = columns(candles);
  const value = atr(bars.high, bars.low, bars.close, period)[index];
  if (value === undefined || !Number.isFinite(value)) {
    throw new Error(`ATR(${period}) is undefined at index ${index}`);
  }
  return value;
}

function openAt(candles: Candle[], index: number): number {
  const candle = candles[index];
  if (candle === undefined) throw new Error(`No candle at index ${index}`);
  return candle[OPEN];
}

/** The single trade a series was built to produce, with the count asserted on the way. */
function onlyTrade(result: BacktestRunResult): BacktestTrade {
  expect(result.trades).toHaveLength(1);
  const trade = result.trades[0];
  if (trade === undefined) throw new Error("Expected exactly one trade");
  return trade;
}

describe("runBacktest — no look-ahead in position sizing", () => {
  /**
   * A fill bar with a range of 32 points, against 12 for the signal bar and 1.0 for
   * every warm-up bar. Wide enough that reading ATR at the wrong index more than
   * doubles the stop, and contained enough that the trade survives it under either
   * reading — so the two hypotheses differ in the size of the position and in nothing
   * else. It needs the 10R target to have that much room above it.
   */
  const wideFill: BarSpec = {
    open: TRIGGER + 1,
    high: TRIGGER + 30,
    low: TRIGGER - 2,
    close: 2005,
  };
  const wideFillCandles = build([crossBar(), wideFill], 2005);
  const wideFillStrategy = longStrategy([crossUp()], { takeProfit: "10R" });

  test("sizes the position from the signal bar's ATR, not the fill bar's", () => {
    const result = runBacktest(runInput(wideFillStrategy, wideFillCandles));
    const trade = onlyTrade(result);

    // The trade runs to the end of the data and is closed at the last bar's close, so
    // the exit price is a plain number the stop had no hand in setting. That is what
    // makes identities (a) and (b) usable here.
    expect(barIndicesFromId(trade.id)).toEqual({
      entryIndex: FILL_INDEX,
      exitIndex: wideFillCandles.length - 1,
    });
    expect(trade.entry).toBe(openAt(wideFillCandles, FILL_INDEX));
    expect(trade.exit).toBeGreaterThan(trade.entry);

    const signalBarStop = atrAt(wideFillCandles, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    const fillBarStop = atrAt(wideFillCandles, FILL_INDEX) * STOP_ATR_MULTIPLE;

    // (b) stopDist = (exit - entry) * riskAmount / pnl, for a long.
    const fromPnl = ((trade.exit - trade.entry) * RISK_AMOUNT) / trade.pnl;
    // (a) stopDist = (exit - entry) / rMultiple. Coarser: rMultiple is rounded to 2dp.
    const fromR = (trade.exit - trade.entry) / trade.rMultiple;

    expect(fromPnl).toBeCloseTo(signalBarStop, 8);
    expect(fromR).toBeCloseTo(signalBarStop, 6);

    // Before the fix this returned the fill bar's ATR instead: 7.887755102040817
    // against the correct 3.5714285714285716 — a stop 2.21x too wide, so 126.8 units
    // instead of 280 and a 1.12R winner reported as 0.51R. Both numbers are real
    // outputs of this exact series, which is why the gap is asserted rather than
    // described.
    expect(fillBarStop / signalBarStop).toBeGreaterThan(2);
    expect(fromPnl).not.toBeCloseTo(fillBarStop, 2);
  });

  test("places the stop exactly one signal-bar ATR multiple from the entry fill", () => {
    // Same idea, read off the stop price itself via identity (c). The fill bar here is
    // a 200-point outside bar — wider than every bar before it by a factor of 16 — so
    // it runs through both the stop and the target on the entry bar, and the recorded
    // exit is the stop to ten decimal places.
    const outsideBar: BarSpec = {
      open: TRIGGER + 1,
      high: TRIGGER + 101,
      low: TRIGGER - 99,
      close: TRIGGER + 1,
    };
    const candles = build([crossBar(), outsideBar], TRIGGER + 1);
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);

    const signalBarStop = atrAt(candles, CROSS_INDEX) * STOP_ATR_MULTIPLE;

    expect(barIndicesFromId(trade.id)).toEqual({
      entryIndex: FILL_INDEX,
      exitIndex: FILL_INDEX,
    });
    expect(trade.rMultiple).toBe(-1);
    expect(trade.entry - trade.exit).toBeCloseTo(signalBarStop, 8);

    // Pre-fix the stop would have sat 2 x ATR(fill bar) = 31.887755102040817 away
    // rather than 3.5714285714285716 — nearly nine times as far.
    expect(atrAt(candles, FILL_INDEX) * STOP_ATR_MULTIPLE).toBeGreaterThan(signalBarStop * 5);

    // A full stop-out loses exactly the risk budget, whatever the stop distance was.
    // Worth asserting alongside: it is the cross-check that `units` was derived from
    // the same `stopDist` the stop price was.
    expect(trade.pnl).toBeCloseTo(-RISK_AMOUNT, 6);
  });

  test("negative control: widening the signal bar does widen the stop", () => {
    // The same 200-point bar, moved one index earlier so it is the signal bar rather
    // than the fill bar. If the engine were ignoring ATR, or the strategy were never
    // firing, or the assertion above were self-fulfilling, this would come back with
    // the flat warm-up's stop distance. It does not: sizing responds to the signal
    // bar's range and only to the signal bar's range.
    const wideSignal = crossBar({ high: TRIGGER + 101, low: TRIGGER - 99 });
    const fillThroughStop: BarSpec = {
      open: TRIGGER + 1,
      high: TRIGGER + 2,
      low: TRIGGER - 31,
      close: TRIGGER - 30,
    };
    const candles = build([wideSignal, fillThroughStop], TRIGGER - 30);
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);

    const signalBarStop = atrAt(candles, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    const observed = trade.entry - trade.exit;

    expect(trade.rMultiple).toBe(-1);
    expect(observed).toBeCloseTo(signalBarStop, 8);

    // And it is a different number from the flat-warm-up case, by a wide margin —
    // 30.43 against 3.57.
    const flatWarmupStop = atrAt(wideFillCandles, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    expect(observed).toBeGreaterThan(flatWarmupStop * 5);
  });
});

describe("runBacktest — fills happen at the next bar's open", () => {
  const candles = build([crossBar()], TRIGGER + 1);

  test("a signal on one bar's close fills at the following bar's open", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);

    // Not the close of the bar that produced the signal, which is the fill price a
    // look-ahead bug would hand out, and not this bar's close either.
    expect(trade.entry).toBe(openAt(candles, FILL_INDEX));
    expect(barIndicesFromId(trade.id).entryIndex).toBe(FILL_INDEX);
    expect(trade.direction).toBe("long");
    expect(result.diagnostics.direction).toBe("long");
  });

  test("costs move the fill against the trade by half the spread plus slippage", () => {
    // Round numbers and ten decimal places so the arithmetic is checkable; the real
    // gold spec quotes to 2dp, which would round the answer before it could be read.
    const costs: Partial<InstrumentSpec> = {
      spread: 0.4,
      slippage: 0.1,
      commissionRate: 0,
      precision: 10,
    };
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles, { costs }));
    const trade = onlyTrade(result);

    const perSide = costs.spread! / 2 + costs.slippage!;
    expect(perSide).toBeCloseTo(0.3, 10);
    expect(trade.entry).toBeCloseTo(openAt(candles, FILL_INDEX) + perSide, 8);
    // Adverse, not favourable: a long pays up for its fill.
    expect(trade.entry).toBeGreaterThan(openAt(candles, FILL_INDEX));
  });
});

describe("runBacktest — pessimism where the data is silent", () => {
  test("takes the stop when one bar's range contains both the stop and the target", () => {
    const reference = build([crossBar()], TRIGGER + 1);
    const entry = openAt(reference, FILL_INDEX);
    const stopDist = atrAt(reference, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    const stop = entry - stopDist;
    const target = entry + TARGET_R * stopDist;

    // A quiet fill bar, then one bar that trades through both levels. The order the
    // two were touched in is unknowable from OHLC, so the engine has to assume the
    // worse of the two.
    const bothLevels: BarSpec = {
      open: entry,
      high: target + 2,
      low: stop - 2,
      close: entry - 3,
    };
    const candles = build([crossBar(), flat(TRIGGER + 1)[0]!, bothLevels], entry - 3);
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);

    expect(trade.exit).toBeCloseTo(stop, 8);
    expect(trade.exit).toBeLessThan(trade.entry);
    expect(trade.pnl).toBeLessThan(0);
    expect(trade.rMultiple).toBe(-1);
    // The bar it happened on is the one that held both levels, not the quiet one.
    expect(barIndicesFromId(trade.id).exitIndex).toBe(FILL_INDEX + 1);
  });
});

describe("runBacktest — guardrails", () => {
  test("refuses a run with fewer than 50 bars", () => {
    const candles = toCandles(flat(BASE, 49));
    const input = runInput(longStrategy([crossUp()]), candles);

    expect(() => runBacktest(input)).toThrow(BacktestError);
    expect(() => runBacktest(input)).toThrow(/49 price bars/);
  });

  test("records an unmeasurable rule in diagnostics rather than dropping it", () => {
    const candles = build([crossBar()], TRIGGER + 1);
    const result = runBacktest(runInput(longStrategy([crossUp(), untestable()]), candles));

    expect(result.diagnostics.skippedConditions.map((skipped) => skipped.id)).toEqual([
      "cond-order-block",
    ]);
    const [skipped] = result.diagnostics.skippedConditions;
    expect(skipped?.reason.length ?? 0).toBeGreaterThan(0);
    expect(skipped?.label).toContain("Order block");

    // And the measurable half of the AND group still ran, so the rule was skipped
    // rather than treated as false — which would have produced no trades at all, and
    // rather than treated as true silently, which is the failure this reports.
    expect(result.trades).toHaveLength(1);
    expect(result.diagnostics.rulesTested).toHaveLength(1);
  });

  test("declines a signal whose stop is inside the cost floor, and counts it", () => {
    // 2.0 per side against a 3.57 stop: the round trip is more than half the risk, so
    // the engine refuses the fill rather than sizing a position off it.
    const candles = build([crossBar()], TRIGGER + 1);
    const result = runBacktest(
      runInput(longStrategy([crossUp()]), candles, {
        costs: { spread: 4, slippage: 0, commissionRate: 0, precision: 10 },
      }),
    );

    expect(result.trades).toHaveLength(0);
    expect(result.diagnostics.signalsSkippedForCost).toBe(1);
    // The rule was measurable — this is a declined fill, not an uncompiled rule.
    expect(result.diagnostics.skippedConditions).toHaveLength(0);
  });

  describe("maxDailyLossPct", () => {
    /**
     * One stop-out at 1% of capital, then a second crossing five hours later on the
     * same UTC day. Bars are hourly from midnight, so index 41 and index 42 both sit
     * in the 24..47 window — the block and the second signal are inside one day,
     * which is the whole point.
     */
    const stopOutFill: BarSpec = {
      open: TRIGGER + 1,
      high: TRIGGER + 1.5,
      low: BASE,
      close: TRIGGER - 5,
    };
    const secondCross: BarSpec = {
      open: TRIGGER - 5,
      high: TRIGGER + 1.5,
      low: TRIGGER - 5.5,
      close: TRIGGER + 1,
    };
    const candles = build([crossBar(), stopOutFill, secondCross], TRIGGER + 1);

    test("blocks further entries for the rest of the day once breached", () => {
      const result = runBacktest(
        runInput(longStrategy([crossUp()], { maxDailyLossPct: 0.5 }), candles),
      );
      const trade = onlyTrade(result);

      // The loss that triggered the block: 1% of capital against a 0.5% limit.
      expect(trade.pnl).toBeCloseTo(-RISK_AMOUNT, 6);
      expect((-trade.pnl / INITIAL_CAPITAL) * 100).toBeGreaterThan(0.5);
    });

    test("control: the same day's second signal does fill when the limit is off", () => {
      const result = runBacktest(
        runInput(longStrategy([crossUp()], { maxDailyLossPct: 0 }), candles),
      );

      // Two trades on identical bars proves the block above suppressed a signal that
      // was there, rather than the series only ever producing one.
      expect(result.trades).toHaveLength(2);
      expect(result.trades.map((trade) => barIndicesFromId(trade.id).entryIndex)).toEqual([
        FILL_INDEX,
        FILL_INDEX + 2,
      ]);
    });
  });
});

describe("runBacktest — invariants", () => {
  const twoTradeCandles = build(
    [
      crossBar(),
      { open: TRIGGER + 1, high: TRIGGER + 1.5, low: BASE, close: TRIGGER - 5 },
      { open: TRIGGER - 5, high: TRIGGER + 1.5, low: TRIGGER - 5.5, close: TRIGGER + 1 },
    ],
    TRIGGER + 1,
  );

  function results(): BacktestRunResult[] {
    return [
      runBacktest(runInput(longStrategy([crossUp()]), twoTradeCandles)),
      runBacktest(runInput(longStrategy([crossUp()], { takeProfit: "10R" }), twoTradeCandles)),
      runBacktest(runInput(longStrategy([crossUp()]), build([crossBar()], TRIGGER + 1))),
    ];
  }

  test("final equity is the starting capital plus every trade's P&L", () => {
    for (const result of results()) {
      const expected =
        INITIAL_CAPITAL + result.trades.reduce((total, trade) => total + trade.pnl, 0);
      const last = result.equityCurve[result.equityCurve.length - 1];

      expect(last).toBeDefined();
      expect(last!.equity).toBeCloseTo(expected, 6);
      // One point for the opening balance, one per closed trade — nothing dropped.
      expect(result.equityCurve).toHaveLength(result.trades.length + 1);
      expect(result.equityCurve[0]!.equity).toBe(INITIAL_CAPITAL);
      // The headline percentage agrees, to the 1dp it is rounded to.
      expect(result.metrics.netReturnPct).toBeCloseTo(
        ((expected - INITIAL_CAPITAL) / INITIAL_CAPITAL) * 100,
        1,
      );
      expect(result.metrics.totalTrades).toBe(result.trades.length);
    }
  });

  test("no trade exits on a bar before the one it entered on", () => {
    for (const result of results()) {
      expect(result.trades.length).toBeGreaterThan(0);
      for (const trade of result.trades) {
        const { entryIndex, exitIndex } = barIndicesFromId(trade.id);
        expect(exitIndex).toBeGreaterThanOrEqual(entryIndex);
        // And no entry before the first fillable bar, since bar 0 has nothing behind it.
        expect(entryIndex).toBeGreaterThanOrEqual(FILL_INDEX);
        expect(exitIndex).toBeLessThan(twoTradeCandles.length);
      }
    }
  });

  test("a strategy whose rules never fire yields no trades and does not throw", () => {
    const candles = build([], BASE);
    const result = runBacktest(runInput(longStrategy([crossUp(TRIGGER * 2)]), candles));

    expect(result.trades).toHaveLength(0);
    expect(result.metrics.totalTrades).toBe(0);
    expect(result.metrics.profitFactor).toBe(0);
    expect(result.equityCurve).toHaveLength(1);
    expect(result.rDistribution.every((bucket) => bucket.count === 0)).toBe(true);
    expect(result.sessionBreakdown).toHaveLength(0);
    // The run still reports what it looked at, which is what makes an empty result
    // readable rather than just blank.
    expect(result.diagnostics.barsTested).toBe(candles.length);
    expect(result.diagnostics.rulesTested).toHaveLength(1);
  });
});
