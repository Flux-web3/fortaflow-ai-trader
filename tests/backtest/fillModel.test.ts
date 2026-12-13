/**
 * FFB-011 — every rule of fill model fm-1, asserted on crafted bars.
 *
 * Instrument XAUUSD (pip 0.01) with NO_COSTS unless a case adds costs. The strategy goes long
 * when the close crosses above 2000; bar 40 is the signal bar (close 2001). Stop "200 pips"
 * = 2.00 below the entry, target 2R = 4.00 above it. Bars from index 41 are the case's own.
 */
import { describe, expect, test } from "bun:test";

import { runBacktest, type BacktestRunInput } from "../../src/lib/backtest/engine.ts";
import { FILL_MODEL_VERSION, FILL_RULES } from "../../src/lib/backtest/fillModel.ts";
import type { Candle } from "../../src/lib/marketData/types.ts";
import {
  crossBar,
  crossUp,
  flat,
  HOUR_MS,
  longStrategy,
  NO_COSTS,
  runInput,
  START_MS,
  toCandles,
  type BarSpec,
} from "./fixtures.ts";

const bar = (open: number, high: number, low: number, close: number): BarSpec => ({
  open,
  high,
  low,
  close,
});
/** Quiet bars inside the stop/target band, so nothing else happens. */
const inside = (price: number, count: number) =>
  Array.from({ length: count }, () => bar(price, price + 0.3, price - 0.3, price));

function series(after: BarSpec[], minTotal = 60): Candle[] {
  const specs = [...flat(1990, 40), crossBar(), ...after];
  const last = specs[specs.length - 1]!.close;
  while (specs.length < minTotal) specs.push(bar(last, last + 0.3, last - 0.3, last));
  return toCandles(specs);
}

function run(candles: Candle[], overrides: Partial<BacktestRunInput> = {}, risk = {}) {
  const strategy = longStrategy([crossUp(2000)], {
    stopLoss: "200 pips",
    takeProfit: "2R",
    ...risk,
  });
  return runBacktest(runInput(strategy, candles, { costs: NO_COSTS, ...overrides }));
}

describe(`fill model ${FILL_MODEL_VERSION}`, () => {
  test("is recorded on every run, with every rule", () => {
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2)]));
    expect(r.diagnostics.fillModel?.version).toBe("fm-1");
    expect(r.diagnostics.fillModel?.rules.map((x) => x.id)).toEqual(FILL_RULES.map((x) => x.id));
    expect(r.diagnostics.fillModel?.variant).toEqual({
      entryDelayBars: 0,
      skipEveryNthSignal: null,
    });
  });

  test("entry-timing: fills at the NEXT bar's open, never on the signal bar", () => {
    const r = run(series([bar(2001.1, 2001.5, 2000.5, 2001.2)]));
    const t = r.trades[0]!;
    expect(t.entryIndex).toBe(41);
    expect(t.entry).toBe(2001.1);
    expect(t.entryTime).toBe(new Date(START_MS + 41 * HOUR_MS).toISOString());
  });

  test("spread-slippage: each fill moves against the trade by spread/2 + slippage", () => {
    // per side = 0.4/2 + 0.1 = 0.3: entry 2001 + 0.3; target level 2001.3 + 4 = 2005.3; exit 2005.3 - 0.3.
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2001.2, 2006, 2001, 2005.8)]), {
      costs: { ...NO_COSTS, spread: 0.4, slippage: 0.1 },
    });
    const t = r.trades[0]!;
    expect(t.entry).toBeCloseTo(2001.3, 9);
    expect(t.exit).toBeCloseTo(2005, 9);
  });

  test("stop-target: a target touched by the range fills at the level", () => {
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2002, 2005.5, 2001.5, 2005)]));
    expect(r.trades[0]!.exit).toBe(2005);
    expect(r.trades[0]!.rMultiple).toBe(2);
  });

  test("gaps: a bar opening through the stop fills at its open, not at the stop", () => {
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(1995, 1996, 1994, 1995.5)]));
    expect(r.trades[0]!.exit).toBe(1995);
    expect(r.trades[0]!.rMultiple).toBe(-3);
  });

  test("gaps: a bar opening through the target fills at its open (the better price is taken)", () => {
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2008, 2009, 2007.5, 2008.5)]));
    expect(r.trades[0]!.exit).toBe(2008);
  });

  test("same-bar-ambiguity: stop and target in one bar -> the stop", () => {
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2001.2, 2006, 1998, 2003)]));
    expect(r.trades[0]!.exit).toBe(1999);
    expect(r.trades[0]!.rMultiple).toBe(-1);
  });

  test("entry-bar: the entry bar's range is tested (not its open) and can stop the trade out", () => {
    const r = run(series([bar(2001, 2001.5, 1998, 2000.5)]));
    const t = r.trades[0]!;
    expect([t.entryIndex, t.exitIndex, t.exit]).toEqual([41, 41, 1999]);
  });

  test("close-exits: a time exit fills at the close of the bar that reaches it", () => {
    const r = run(
      series([bar(2001, 2001.5, 2000.5, 2001.2), ...inside(2001.5, 5)]),
      {},
      { maxBarsInTrade: 2 },
    );
    const t = r.trades[0]!;
    expect(t.exitIndex).toBe(43);
    expect(t.exit).toBe(2001.5);
  });

  test("end-of-data: a position open on the last bar closes at its close", () => {
    const candles = series([bar(2001, 2001.5, 2000.5, 2001.2), ...inside(2001.7, 30)]);
    const r = run(candles);
    const t = r.trades[0]!;
    expect(t.exitIndex).toBe(candles.length - 1);
    expect(t.exit).toBe(2001.7);
  });

  test("missing-data: a missing bar is not invented; the fill is the next bar that exists", () => {
    const candles = series([bar(2001, 2001.5, 2000.5, 2001.2), ...inside(2001.4, 3)]).map(
      (c, i): Candle => (i >= 41 ? [c[0] + HOUR_MS, c[1], c[2], c[3], c[4], c[5]] : c),
    );
    const r = run(candles);
    expect(r.trades[0]!.entryTime).toBe(new Date(START_MS + 42 * HOUR_MS).toISOString());
    expect(r.diagnostics.dataQuality?.unexplainedGaps).toBe(1);
    expect(r.diagnostics.dataQuality?.status).toBe("advisory");
  });

  test("minimum-stop: a stop inside 4x the per-side cost is declined and counted", () => {
    // per side 0.5 -> minimum stop 2.0; a 100-pip (1.00) stop is inside it.
    const strategy = longStrategy([crossUp(2000)], { stopLoss: "100 pips", takeProfit: "2R" });
    const r = runBacktest(
      runInput(strategy, series([bar(2001, 2001.5, 2000.5, 2001.2)]), {
        costs: { ...NO_COSTS, spread: 1, slippage: 0 },
      }),
    );
    expect(r.trades.length).toBe(0);
    expect(r.diagnostics.signalsSkippedForCost).toBe(1);
  });

  test("fees: commission = rate x units x (entry + exit), and can turn a winner into a loser", () => {
    // units = 1% of 100,000 / 2.00 = 500; gross = 4 x 500 = 2,000;
    // commission = 0.001 x 500 x (2001 + 2005) = 2,003; P&L = -3.
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2002, 2005.5, 2001.5, 2005)]), {
      costs: { ...NO_COSTS, commissionRate: 0.001 },
    });
    expect(r.trades[0]!.pnl).toBeCloseTo(-3, 6);
    expect(r.trades[0]!.rMultiple).toBe(2);
  });

  test("one-position: a second signal while a trade is open is ignored", () => {
    const r = run(
      series([
        bar(2001, 2001.5, 2000.5, 2001.2),
        bar(2001.2, 2001.4, 1999.5, 1999.6), // closes back below 2000
        bar(1999.6, 2001.4, 1999.5, 2001.3), // crosses again while long
        ...inside(2001.3, 4),
      ]),
    );
    expect(r.trades.length).toBe(1);
  });

  test("no lookahead: bars after the fill bar's open cannot change the entry", () => {
    const a = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2002, 2005.5, 2001.5, 2005)]));
    const b = run(series([bar(2001, 2003, 1999.5, 2002.9), bar(1995, 1996, 1994, 1995.5)]));
    expect(a.trades[0]!.entryIndex).toBe(b.trades[0]!.entryIndex);
    expect(a.trades[0]!.entry).toBe(b.trades[0]!.entry);
  });

  test("variant: entry delayed one bar fills at the open two bars after the signal", () => {
    const r = run(
      series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2001.6, 2001.9, 2001.1, 2001.5)]),
      {
        execution: { entryDelayBars: 1 },
      },
    );
    expect(r.trades[0]!.entryIndex).toBe(42);
    expect(r.trades[0]!.entry).toBe(2001.6);
    expect(r.diagnostics.fillModel?.variant.entryDelayBars).toBe(1);
  });

  test("variant: every 2nd signal not filled", () => {
    const twoSignals = series([
      bar(2001, 2001.5, 2000.5, 2001.2),
      bar(2002, 2005.5, 2001.5, 2005), // target -> flat
      ...inside(1995, 3).map((b) => ({ ...b, open: 1995 })),
      bar(1995, 2001.5, 1994.5, 2001), // second cross
      bar(2001, 2001.5, 2000.5, 2001.2),
      bar(2002, 2005.5, 2001.5, 2005),
    ]);
    const normal = run(twoSignals);
    const skipped = run(twoSignals, { execution: { skipEveryNthSignal: 2 } });
    expect(normal.trades.length).toBe(2);
    expect(skipped.trades.length).toBe(1);
    expect(skipped.diagnostics.signalsSkippedByVariant).toBe(1);
  });

  test("variants are bounded", () => {
    const c = series([bar(2001, 2001.5, 2000.5, 2001.2)]);
    expect(() => run(c, { execution: { entryDelayBars: 4 } })).toThrow("between 0 and 3");
    expect(() => run(c, { execution: { skipEveryNthSignal: 1 } })).toThrow("at least 2");
  });

  test("determinism: the same input gives the same result and the same input fingerprint", () => {
    const c = series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2002, 2005.5, 2001.5, 2005)]);
    const a = run(c);
    const b = run(c);
    expect(JSON.stringify(a)).toBe(JSON.stringify(b));
    const changed = c.map((x, i): Candle =>
      i === 10 ? [x[0], x[1], x[2], x[3], x[4] + 0.01, x[5]] : x,
    );
    expect(run(changed).diagnostics.input?.hex).not.toBe(a.diagnostics.input?.hex);
  });

  test("negative or non-finite costs are refused", () => {
    const c = series([bar(2001, 2001.5, 2000.5, 2001.2)]);
    expect(() => run(c, { costs: { ...NO_COSTS, spread: -1 } })).toThrow("non-negative");
    expect(() => run(c, { costs: { ...NO_COSTS, commissionRate: Number.NaN } })).toThrow(
      "non-negative",
    );
  });
});

describe("trade-level output (AC-009.5)", () => {
  const reasonOf = (r: ReturnType<typeof run>) => r.diagnostics.tradeDetails?.[0]?.exitReason;
  test("each exit path records its reason", () => {
    const entry = bar(2001, 2001.5, 2000.5, 2001.2);
    expect(reasonOf(run(series([entry, bar(2002, 2005.5, 2001.5, 2005)])))).toBe("target");
    expect(reasonOf(run(series([entry, bar(2001.2, 2001.4, 1998, 1998.5)])))).toBe("stop");
    expect(reasonOf(run(series([entry, bar(2001.2, 2006, 1998, 2003)])))).toBe(
      "stop-same-bar-as-target",
    );
    expect(reasonOf(run(series([entry, bar(1995, 1996, 1994, 1995.5)])))).toBe("gap-through-stop");
    expect(reasonOf(run(series([entry, bar(2008, 2009, 2007.5, 2008.5)])))).toBe(
      "gap-through-target",
    );
    expect(reasonOf(run(series([entry, ...inside(2001.5, 5)]), {}, { maxBarsInTrade: 2 }))).toBe(
      "time-exit",
    );
    expect(reasonOf(run(series([entry, ...inside(2001.7, 30)])))).toBe("end-of-data");
  });

  test("records size and costs in account money", () => {
    // units 500 (see the fees case); spread 0.4 + slippage 0.1 -> 0.3 per side -> 0.6 x 500 = 300.
    const r = run(series([bar(2001, 2001.5, 2000.5, 2001.2), bar(2001.2, 2006, 2001, 2005.8)]), {
      costs: { ...NO_COSTS, spread: 0.4, slippage: 0.1, commissionRate: 0.0001 },
    });
    const d = r.diagnostics.tradeDetails![0]!;
    expect(d.id).toBe(r.trades[0]!.id);
    expect(d.baseUnits).toBeCloseTo(500, 9);
    expect(d.spreadAndSlippage).toBeCloseTo(300, 2);
    // 0.0001 x 500 x (2001.3 + 2005) = 200.315
    expect(d.commission).toBeCloseTo(200.32, 2);
    expect(d.quantity).toBeNull(); // XAUUSD has no registry contract: risk-normalised
  });
});

describe("no silent cost preset for an unrecognised instrument (AC-007.7)", () => {
  test("refused unless the trader states spread and slippage", () => {
    const c = series([bar(2001, 2001.5, 2000.5, 2001.2)]);
    expect(() => run(c, { instrument: "WIDGET-9", costs: { commissionRate: 0 } })).toThrow(
      "not an instrument FortaFlow has cost defaults for",
    );
    const ok = run(c, { instrument: "WIDGET-9", costs: { ...NO_COSTS, spread: 0.1, slippage: 0 } });
    expect(ok.diagnostics.costModel?.items[0]?.value).toBe(0.1);
  });
});
