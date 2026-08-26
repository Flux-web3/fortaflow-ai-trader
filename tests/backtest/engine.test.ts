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
  ENGINE_VERSION,
  runBacktest,
  type BacktestRunResult,
} from "../../src/lib/backtest/engine.ts";
import { atr } from "../../src/lib/backtest/indicators.ts";
import type { InstrumentSpec } from "../../src/lib/backtest/instrument.ts";
import { CLOSE, HIGH, LOW, OPEN, OPEN_TIME, type Candle } from "../../src/lib/marketData/types.ts";
import type { BacktestBar, BacktestTrade } from "../../src/lib/types/index.ts";
import {
  BASE,
  barIndicesFromId,
  columns,
  crossBar,
  crossUp,
  CROSS_INDEX,
  FILL_INDEX,
  flat,
  HOUR_MS,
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

function closeAt(candles: Candle[], index: number): number {
  const candle = candles[index];
  if (candle === undefined) throw new Error(`No candle at index ${index}`);
  return candle[CLOSE];
}

/** A candle's open time as the ISO string the engine records on a trade. */
function timeIsoAt(candles: Candle[], index: number): string {
  const candle = candles[index];
  if (candle === undefined) throw new Error(`No candle at index ${index}`);
  return new Date(candle[OPEN_TIME]).toISOString();
}

function barAt(result: BacktestRunResult, index: number): BacktestBar {
  const bar = result.bars[index];
  if (bar === undefined) throw new Error(`No bar at index ${index}`);
  return bar;
}

/**
 * The chart fields, asserted present and narrowed to non-optional in one place.
 *
 * They are optional on `BacktestTrade` because it is a persisted row and trades written
 * before they existed do not have them — but a trade this engine produces always does,
 * so a missing one is a bug rather than a case to tolerate. Throwing here means every
 * test below both proves the field is populated and gets a definite type, instead of
 * quietly comparing `undefined` against `undefined` and passing.
 */
function chartFields(trade: BacktestTrade): {
  entryTime: string;
  exitTime: string;
  entryIndex: number;
  exitIndex: number;
  stopPrice: number;
  targetPrice: number;
  units: number;
} {
  const { entryTime, exitTime, entryIndex, exitIndex, stopPrice, targetPrice, units } = trade;
  if (
    entryTime === undefined ||
    exitTime === undefined ||
    entryIndex === undefined ||
    exitIndex === undefined ||
    stopPrice === undefined ||
    targetPrice === undefined ||
    units === undefined
  ) {
    throw new Error(`Trade ${trade.id} is missing chart fields: ${JSON.stringify(trade)}`);
  }
  return { entryTime, exitTime, entryIndex, exitIndex, stopPrice, targetPrice, units };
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

/**
 * The chart series and the per-trade timing added for the result page.
 *
 * WHAT THESE ARE GUARDING
 * Everything below used to be computed inside the replay loop and discarded at the
 * return statement, so the result page could say a strategy took 84 trades and show
 * none of them. Now that the numbers escape, the way they can be wrong changes: not a
 * crash and not a worse metric, but a marker drawn on the wrong bar. A chart is a very
 * convincing place to be wrong, so the alignment is asserted against the candle array
 * the engine was handed rather than against the engine's own bookkeeping.
 *
 * THE ONE THAT MATTERS MOST
 * "entry timestamp is the open time of the bar after the signal bar". An off-by-one
 * here draws every entry marker one bar early and implies a fill at a price that was
 * not knowable yet — the chart equivalent of the look-ahead bug the first block guards.
 * It is checked three ways: against the fill bar's timestamp, against the signal bar's
 * timestamp as a negative, and by the gap between them being exactly one bar interval.
 */
describe("runBacktest — the bars the chart draws", () => {
  const candles = build([crossBar()], TRIGGER + 1);

  test("returns one row per input candle, index-aligned and value-identical", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));

    expect(result.bars).toHaveLength(candles.length);
    for (let i = 0; i < candles.length; i += 1) {
      const candle = candles[i]!;
      expect(barAt(result, i)).toEqual({
        time: candle[OPEN_TIME],
        open: candle[OPEN],
        high: candle[HIGH],
        low: candle[LOW],
        close: candle[CLOSE],
      });
    }
  });

  test("carries exactly the five fields a candlestick series needs, and no volume", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));

    // Pinned rather than sampled: the shape is the contract with the chart, and an
    // accidental extra key on ten thousand objects is a payload regression nothing
    // else would fail on.
    expect(Object.keys(barAt(result, 0)).sort()).toEqual(["close", "high", "low", "open", "time"]);
    expect("volume" in barAt(result, 0)).toBe(false);
  });

  test("bars are a copy, so mutating them cannot corrupt the input or a re-run", () => {
    const first = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const originalClose = closeAt(candles, 0);

    barAt(first, 0).close = -1;

    expect(closeAt(candles, 0)).toBe(originalClose);
    const second = runBacktest(runInput(longStrategy([crossUp()]), candles));
    expect(barAt(second, 0).close).toBe(originalClose);
  });

  test("the bars agree with the window diagnostics already reported", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));

    // Two independent descriptions of the same series. If they ever disagree, one of
    // them is describing bars the run did not replay.
    expect(result.bars).toHaveLength(result.diagnostics.barsTested);
    expect(new Date(barAt(result, 0).time).toISOString()).toBe(result.diagnostics.firstBar);
    expect(new Date(barAt(result, result.bars.length - 1).time).toISOString()).toBe(
      result.diagnostics.lastBar,
    );
  });
});

describe("runBacktest — trade timestamps land on the fill bar, not the signal bar", () => {
  const candles = build([crossBar()], TRIGGER + 1);

  test("entry timestamp is the open time of the bar AFTER the one the signal fired on", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);
    const fields = chartFields(trade);

    expect(fields.entryTime).toBe(timeIsoAt(candles, FILL_INDEX));
    // The bar the signal closed on, which is where a naive implementation would put
    // the marker. Asserted as a negative because the two are adjacent and an
    // off-by-one still produces a plausible-looking timestamp.
    expect(fields.entryTime).not.toBe(timeIsoAt(candles, CROSS_INDEX));
    expect(Date.parse(fields.entryTime) - candles[CROSS_INDEX]![OPEN_TIME]).toBe(HOUR_MS);

    // And the timestamp is tied to the price: the fill price is that same bar's open,
    // so the marker's x and y come from one bar rather than from two.
    expect(fields.entryIndex).toBe(FILL_INDEX);
    expect(trade.entry).toBe(openAt(candles, FILL_INDEX));
    expect(barAt(result, fields.entryIndex).time).toBe(Date.parse(fields.entryTime));
    expect(barAt(result, fields.entryIndex).open).toBe(trade.entry);
  });

  test("entryTime and the persisted date field are the same instant", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);

    // Both are assigned from one variable in the engine. This is the regression test
    // for someone later recomputing one of them from a different index.
    expect(chartFields(trade).entryTime).toBe(trade.date);
  });

  test("exit timestamp and index land on the bar the exit filled on", () => {
    // The both-levels series from the pessimism block: the stop is touched on the bar
    // after the fill, so the exit bar is a named index rather than a search result.
    const reference = build([crossBar()], TRIGGER + 1);
    const entry = openAt(reference, FILL_INDEX);
    const stopDist = atrAt(reference, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    const bothLevels: BarSpec = {
      open: entry,
      high: entry + TARGET_R * stopDist + 2,
      low: entry - stopDist - 2,
      close: entry - 3,
    };
    const series = build([crossBar(), flat(TRIGGER + 1)[0]!, bothLevels], entry - 3);

    const result = runBacktest(runInput(longStrategy([crossUp()]), series));
    const trade = onlyTrade(result);
    const fields = chartFields(trade);
    // The quiet bar the trade fills on is FILL_INDEX; the bar holding both levels is
    // the one after it, so the exit bar is a named index rather than a search result.
    const exitBar = FILL_INDEX + 1;

    expect(fields.exitIndex).toBe(exitBar);
    expect(fields.exitTime).toBe(timeIsoAt(series, exitBar));
    // Not the bar it entered on, which is where an exit index that forgot to advance
    // would land.
    expect(fields.exitTime).not.toBe(timeIsoAt(series, FILL_INDEX));
    expect(Date.parse(fields.exitTime) - Date.parse(fields.entryTime)).toBe(HOUR_MS);
    expect(barAt(result, fields.exitIndex).time).toBe(Date.parse(fields.exitTime));

    // The recorded exit price is a price that bar actually traded at. With zero costs
    // this is exact; it is the check that catches an index pointing at the wrong bar
    // even when the timestamp happens to look reasonable.
    expect(trade.exit).toBeLessThanOrEqual(barAt(result, fields.exitIndex).high);
    expect(trade.exit).toBeGreaterThanOrEqual(barAt(result, fields.exitIndex).low);

    // The id encodes the same pair, and is derived separately in `closePosition`.
    expect(barIndicesFromId(trade.id)).toEqual({
      entryIndex: fields.entryIndex,
      exitIndex: fields.exitIndex,
    });
  });

  test("a trade still open when the data runs out exits on the last bar", () => {
    // A 10R target nothing reaches, so the only exit left is the end of the window.
    const result = runBacktest(runInput(longStrategy([crossUp()], { takeProfit: "10R" }), candles));
    const trade = onlyTrade(result);
    const fields = chartFields(trade);
    const last = candles.length - 1;

    expect(fields.exitIndex).toBe(last);
    expect(fields.exitTime).toBe(timeIsoAt(candles, last));
    expect(trade.exit).toBe(closeAt(candles, last));
  });

  test("across several series, every trade's indices and timestamps agree with the bars", () => {
    const twoTrades = build(
      [
        crossBar(),
        { open: TRIGGER + 1, high: TRIGGER + 1.5, low: BASE, close: TRIGGER - 5 },
        { open: TRIGGER - 5, high: TRIGGER + 1.5, low: TRIGGER - 5.5, close: TRIGGER + 1 },
      ],
      TRIGGER + 1,
    );
    const runs = [
      runBacktest(runInput(longStrategy([crossUp()]), twoTrades)),
      runBacktest(runInput(longStrategy([crossUp()], { takeProfit: "10R" }), twoTrades)),
      runBacktest(runInput(longStrategy([crossUp()]), candles)),
    ];

    let seen = 0;
    for (const result of runs) {
      expect(result.trades.length).toBeGreaterThan(0);
      for (const trade of result.trades) {
        const fields = chartFields(trade);
        seen += 1;

        expect(barAt(result, fields.entryIndex).time).toBe(Date.parse(fields.entryTime));
        expect(barAt(result, fields.exitIndex).time).toBe(Date.parse(fields.exitTime));
        expect(barAt(result, fields.entryIndex).open).toBeCloseTo(trade.entry, 8);
        // No fill on bar 0 — it has nothing behind it to have signalled — and no exit
        // before the entry it belongs to.
        expect(fields.entryIndex).toBeGreaterThanOrEqual(FILL_INDEX);
        expect(fields.exitIndex).toBeGreaterThanOrEqual(fields.entryIndex);
        expect(fields.exitIndex).toBeLessThan(result.bars.length);
      }
    }
    // Guards the loop itself: three runs that produced nothing would pass every
    // assertion above by never reaching one.
    expect(seen).toBeGreaterThanOrEqual(4);
  });
});

describe("runBacktest — the levels and the size behind each trade", () => {
  const candles = build([crossBar()], TRIGGER + 1);

  test("stop and target are the levels the engine sized and aimed at", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);
    const fields = chartFields(trade);
    const stopDist = atrAt(candles, CROSS_INDEX) * STOP_ATR_MULTIPLE;

    expect(fields.stopPrice).toBeCloseTo(trade.entry - stopDist, 8);
    expect(fields.targetPrice).toBeCloseTo(trade.entry + TARGET_R * stopDist, 8);
    // A long's stop sits below its entry and its target above it. Trivial to state and
    // the first thing a sign error breaks.
    expect(fields.stopPrice).toBeLessThan(trade.entry);
    expect(fields.targetPrice).toBeGreaterThan(trade.entry);
  });

  test("the reported stop comes from the signal bar's ATR, not the fill bar's", () => {
    // The wide-fill series from the first block, where the two readings differ by more
    // than 2x — so this is the look-ahead guard restated through the new field. A stop
    // level that is honest in the arithmetic but drawn from the wrong bar is a line the
    // trader would use to size the next real trade.
    const wide = build(
      [crossBar(), { open: TRIGGER + 1, high: TRIGGER + 30, low: TRIGGER - 2, close: 2005 }],
      2005,
    );
    const result = runBacktest(runInput(longStrategy([crossUp()], { takeProfit: "10R" }), wide));
    const fields = chartFields(onlyTrade(result));
    const entry = openAt(wide, FILL_INDEX);

    const fromSignalBar = entry - atrAt(wide, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    const fromFillBar = entry - atrAt(wide, FILL_INDEX) * STOP_ATR_MULTIPLE;

    expect(fields.stopPrice).toBeCloseTo(fromSignalBar, 8);
    expect(entry - fromFillBar).toBeGreaterThan(2 * (entry - fromSignalBar));
    expect(fields.stopPrice).not.toBeCloseTo(fromFillBar, 2);
  });

  test("units is the risk budget divided by the stop distance, and the P&L follows", () => {
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));
    const trade = onlyTrade(result);
    const fields = chartFields(trade);
    const stopDist = atrAt(candles, CROSS_INDEX) * STOP_ATR_MULTIPLE;

    expect(fields.units).toBeCloseTo(RISK_AMOUNT / stopDist, 8);
    // Recovered the other way round, from the two fields alone: risking 1% over the
    // distance from entry to the reported stop has to give back the reported size.
    expect(RISK_AMOUNT / (trade.entry - fields.stopPrice)).toBeCloseTo(fields.units, 8);
    // Commission is zero under NO_COSTS, so the P&L identity is exact.
    expect((trade.exit - trade.entry) * fields.units).toBeCloseTo(trade.pnl, 2);
    // And R is measured against exactly the distance `stopPrice` describes.
    expect((trade.exit - trade.entry) / (trade.entry - fields.stopPrice)).toBeCloseTo(
      trade.rMultiple,
      2,
    );
  });

  test("stopPrice stays the entry stop when a trailing rule moves the working stop", () => {
    // A quiet fill bar lets the 1x ATR trail ratchet the working stop up above the
    // original, then the next bar dips through the trailed level but NOT through the
    // original. So the trade exits at a price the entry stop never saw, which is the
    // only arrangement that can tell the two levels apart.
    const fill: BarSpec = {
      open: TRIGGER + 1,
      high: TRIGGER + 1.5,
      low: TRIGGER + 0.5,
      close: TRIGGER + 1,
    };
    const dip: BarSpec = { open: TRIGGER + 1, high: TRIGGER + 1.5, low: TRIGGER - 2, close: 1999 };
    const series = build([crossBar(), fill, dip], BASE);
    const strategy = longStrategy([crossUp()], { stopLoss: "2 x ATR(14), then trail 1 x ATR" });

    const result = runBacktest(runInput(strategy, series));
    // The fixture guard this test lives or dies by: if the risk text stopped parsing as
    // a trailing rule, everything below would still pass while testing nothing.
    expect(result.diagnostics.exitSummary).toContain("trailing 1x ATR");

    const trade = onlyTrade(result);
    const fields = chartFields(trade);
    const entry = openAt(series, FILL_INDEX);
    const entryStop = entry - atrAt(series, CROSS_INDEX) * STOP_ATR_MULTIPLE;
    const trailedStop = closeAt(series, FILL_INDEX) - atrAt(series, FILL_INDEX);

    // The series only works if the dip lands between the two levels.
    expect(dip.low).toBeGreaterThan(entryStop);
    expect(dip.low).toBeLessThanOrEqual(trailedStop);

    expect(fields.stopPrice).toBeCloseTo(entryStop, 8);
    expect(trade.exit).toBeCloseTo(trailedStop, 8);
    expect(trade.exit).toBeGreaterThan(fields.stopPrice);
    // A trailed stop-out is a partial loss, not the full -1R a fixed stop would give.
    expect(trade.rMultiple).toBeGreaterThan(-1);
    expect(trade.rMultiple).toBeLessThan(0);
    // R is still anchored to the original distance, so `stopPrice` and `rMultiple`
    // remain consistent with each other even though neither describes the exit.
    expect((trade.exit - trade.entry) / (trade.entry - fields.stopPrice)).toBeCloseTo(
      trade.rMultiple,
      2,
    );
  });
});

/**
 * Two risk-per-trade numbers exist and only one of them sizes anything.
 *
 * `input.riskPerTradePct` is what the run form sent and what `units` is computed from.
 * `strategy.risk.riskPerTradePct` is what the strategy page and the AI coach quote back as
 * the strategy's risk. They can differ, and when they do every P&L figure in the result
 * belongs to the first number while every description of the strategy belongs to the second.
 * The engine does not resolve that — the trader picked the run's number for this run — so it
 * says so, and these tests pin both the note and the claims the note makes.
 */
describe("declared risk versus the run's risk", () => {
  /** One long that stops out, so P&L is exactly the risk amount and R is exactly -1. */
  const stopOut: BarSpec = {
    open: TRIGGER + 1,
    high: TRIGGER + 1.5,
    low: BASE,
    close: TRIGGER - 5,
  };
  const candles = build([crossBar(), stopOut], TRIGGER - 5);

  const notesFrom = (declared: number, run: number): string =>
    runBacktest(
      runInput(longStrategy([crossUp()], { riskPerTradePct: declared }), candles, {
        riskPerTradePct: run,
      }),
    ).diagnostics.notes.join(" ");

  test("an override is named, with the size ratio it works out to", () => {
    const notes = notesFrom(0.5, 1);

    expect(notes).toContain("1% of equity, not the 0.5% this strategy declares");
    expect(notes).toContain("2.00x the size");
  });

  test("control: strategy and run agreeing produces no such note", () => {
    // The same assertion the test above depends on, so a note that started firing
    // unconditionally could not pass both.
    expect(notesFrom(1, 1)).not.toContain("this strategy declares");
  });

  test("a strategy declaring no risk at all is not reported as an override", () => {
    // 0 is the shape a strategy saved before the field meant anything arrives in. There is
    // nothing to disagree with, so the note would be noise on every one of those runs.
    expect(notesFrom(0, 1)).not.toContain("this strategy declares");
  });

  test("the note's arithmetic holds: size scales with risk, R does not move", () => {
    const at = (pct: number) =>
      onlyTrade(
        runBacktest(
          runInput(longStrategy([crossUp()], { riskPerTradePct: pct }), candles, {
            riskPerTradePct: pct,
          }),
        ),
      );

    const half = at(0.5);
    const whole = at(1);

    // Stopped out at the entry stop both times, so P&L is the risk amount exactly.
    expect(half.pnl).toBeCloseTo(-INITIAL_CAPITAL * 0.005, 6);
    expect(whole.pnl).toBeCloseTo(-INITIAL_CAPITAL * 0.01, 6);
    expect(whole.pnl / half.pnl).toBeCloseTo(2, 6);

    // The claim the note makes about what does not change. Exits are decided by price
    // alone, so doubling the size cannot move the R multiple or which trade happened.
    expect(half.rMultiple).toBe(whole.rMultiple);
    expect(half.rMultiple).toBeCloseTo(-1, 2);
    expect(half.entry).toBe(whole.entry);
    expect(half.exit).toBe(whole.exit);
    expect(chartFields(whole).units / chartFields(half).units).toBeCloseTo(2, 6);
  });

  test("the ATR trail arms with no profit gate, which is a decision and not an omission", () => {
    // exits.ts documents this: the trail is the Chandelier form, tightening from the first
    // bar rather than the MT4 form that waits for open profit to reach the trail distance.
    // A future change to the retail convention has to fail here and read the reason.
    const fill: BarSpec = {
      open: TRIGGER + 1,
      high: TRIGGER + 1.5,
      low: TRIGGER + 0.5,
      close: TRIGGER + 1,
    };
    const dip: BarSpec = { open: TRIGGER + 1, high: TRIGGER + 1.5, low: TRIGGER - 2, close: 1999 };
    const series = build([crossBar(), fill, dip], BASE);
    const strategy = longStrategy([crossUp()], { stopLoss: "2 x ATR(14), then trail 1 x ATR" });

    const result = runBacktest(runInput(strategy, series));
    expect(result.diagnostics.exitSummary).toContain("trailing 1x ATR");
    const trade = onlyTrade(result);

    // The precondition that makes this a statement about the gate rather than about the
    // fixture: on the close the trail armed on, the trade was not in profit. Entry is the
    // fill bar's open, because `runInput` runs with NO_COSTS.
    expect(closeAt(series, FILL_INDEX)).toBeLessThanOrEqual(openAt(series, FILL_INDEX));

    // And the stop moved anyway — the exit is inside the entry stop, so it was the trailed
    // level that got hit. A profit-gated trail leaves the entry stop standing and returns
    // exactly -1R on these bars.
    expect(trade.rMultiple).toBeGreaterThan(-1);
    expect(trade.rMultiple).toBeLessThan(0);
  });
});

describe("runBacktest — engine version", () => {
  test("stamps the engine version into the run's provenance", () => {
    const candles = build([crossBar()], TRIGGER + 1);
    const result = runBacktest(runInput(longStrategy([crossUp()]), candles));

    expect(result.diagnostics.engineVersion).toBe(ENGINE_VERSION);
    // Semver-shaped, because the field's whole job is to be comparable between a
    // stored run and the engine reading it back.
    expect(ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("stamps it on a run that produced no trades at all", () => {
    // The case a stored-provenance field is most likely to be missed on: nothing
    // happened, so nothing downstream looks at the result closely.
    const candles = build([], BASE);
    const result = runBacktest(runInput(longStrategy([crossUp(TRIGGER * 2)]), candles));

    expect(result.trades).toHaveLength(0);
    expect(result.diagnostics.engineVersion).toBe(ENGINE_VERSION);
    expect(result.bars).toHaveLength(candles.length);
  });
});
