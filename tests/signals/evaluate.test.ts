/**
 * Live signal evaluation (src/lib/signals). The properties that matter for alerts:
 *   1. it agrees with the backtest about where an entry rule fires;
 *   2. no look-ahead: a signal decided on bar i never changes when later bars arrive;
 *   3. a forming bar is never evaluated when the caller trims with closedBarsOnly;
 *   4. untestable rules are reported, never guessed.
 */
import { describe, expect, test } from "bun:test";
import { runBacktest } from "../../src/lib/backtest/engine";
import type { Candle } from "../../src/lib/marketData/types";
import { closedBarsOnly, evaluateSignals, SignalError } from "../../src/lib/signals/evaluate";
import { compileSpec, emptySpec, type StrategySpec } from "../../src/lib/strategy/spec";
import {
  crossUp,
  flat,
  longStrategy,
  NO_COSTS,
  padTo,
  crossBar,
  toCandles,
  untestable,
  WARMUP,
  CROSS_INDEX,
  BASE,
  TRIGGER,
  HOUR_MS,
} from "../backtest/fixtures";

const H = 3_600_000;

function hourly(startMs: number, hours: number, price: (i: number) => number): Candle[] {
  const out: Candle[] = [];
  for (let i = 0; i < hours; i += 1) {
    const c = price(i);
    const o = i === 0 ? c : price(i - 1);
    out.push([startMs + i * H, o, Math.max(o, c) + 0.3, Math.min(o, c) - 0.3, c, 10]);
  }
  return out;
}

/** D1 context: H1 price above the completed daily SMA(9). */
function mtfSpec(): StrategySpec {
  const s = emptySpec("visual", "H1");
  s.name = "D1 trend, H1 execution";
  s.instruments = ["BTCUSDT"];
  s.direction = "long";
  s.contexts.push({
    id: "d",
    timeframe: "D1",
    role: "confirmation",
    policy: { mode: "confirmed", offset: 0 },
    source: "aggregate-from-execution",
  });
  s.entry = {
    kind: "rule",
    id: "r",
    selection: {
      indicatorId: "price",
      params: {},
      operator: "above",
      valueId: "sma",
      valueParams: { period: 9 },
    },
    context: "d",
  };
  s.risk.stop = { kind: "pips", pips: 50 };
  s.risk.target = { kind: "r", multiple: 2 };
  s.risk.riskPerTradePct = 1;
  return s;
}

/** 20 flat days around 100, day 20 climbs to 112 by its close, then a wave. */
function fixture(): Candle[] {
  const day20 = 20 * 24;
  return hourly(Date.UTC(2025, 0, 1), 40 * 24, (i) =>
    i < day20
      ? 100 + ((i % 2) - 0.5) * 0.2
      : i < day20 + 24
        ? 100 + ((i - day20 + 1) / 24) * 12
        : 112 + 6 * Math.sin(i / 17),
  );
}

const TF = { executionMs: H, calendar: "crypto-utc" as const };

describe("signals agree with the backtest", () => {
  test("every backtest entry is decided on a bar the evaluator reports as a signal", () => {
    const def = compileSpec(mtfSpec()).definition!;
    const candles = fixture();
    const bt = runBacktest({
      strategy: def,
      candles,
      instrument: "BTCUSDT",
      initialCapital: 10_000,
      riskPerTradePct: 1,
      periodStart: new Date(candles[0]![0]).toISOString(),
      periodEnd: new Date(candles[candles.length - 1]![0] + H).toISOString(),
      costs: { spread: 0, slippage: 0, commissionRate: 0, pipSize: 0.01 },
      timeframes: TF,
    });
    const sig = evaluateSignals({
      strategy: def,
      candles,
      instrument: "BTCUSDT",
      timeframes: TF,
      pipSize: 0.01,
    });
    expect(bt.trades.length).toBeGreaterThan(0);
    const signalBars = new Set(sig.signals.map((s) => s.index));
    for (const trade of bt.trades) {
      // Engine fills at the open of the bar after the decision bar.
      const entryIndex = candles.findIndex((c) => c[0] === Date.parse(trade.entryTime!));
      expect(signalBars.has(entryIndex - 1)).toBe(true);
    }
    // The first daily-confirmed signal is at day 20's last hour, never earlier.
    expect(sig.signals[0]!.decidedAt).toBe(Date.UTC(2025, 0, 22));
    expect(sig.signals.every((s) => s.direction === "long")).toBe(true);
    expect(sig.engineVersion).toBe("1.5.0");
  });

  test("flat rules: fires exactly on the fixture's cross bar", () => {
    const candles = toCandles(padTo([...flat(BASE, WARMUP), crossBar()], WARMUP + 20, BASE + 20));
    const strategy = longStrategy([crossUp()]);
    const sig = evaluateSignals({
      strategy,
      candles,
      instrument: "EUR/USD",
      timeframes: { executionMs: HOUR_MS, calendar: "crypto-utc" },
      pipSize: NO_COSTS.pipSize,
    });
    expect(sig.signals.map((s) => s.index)).toContain(CROSS_INDEX);
    expect(sig.signals[0]!.rules.length).toBe(1);
    expect(TRIGGER).toBeGreaterThan(BASE);
  });
});

describe("no look-ahead", () => {
  test("signals on bars before i are identical whether or not later bars exist", () => {
    const def = compileSpec(mtfSpec()).definition!;
    const candles = fixture();
    const full = evaluateSignals({
      strategy: def,
      candles,
      instrument: "BTCUSDT",
      timeframes: TF,
      pipSize: 0.01,
    });
    for (const cut of [21 * 24, 21 * 24 + 7, 25 * 24 + 13, 33 * 24 + 1]) {
      const part = evaluateSignals({
        strategy: def,
        candles: candles.slice(0, cut),
        instrument: "BTCUSDT",
        timeframes: TF,
        pipSize: 0.01,
      });
      const fullBefore = full.signals.filter((s) => s.index < cut).map((s) => s.index);
      expect(part.signals.map((s) => s.index)).toEqual(fullBefore);
    }
  });

  test("reportFrom limits what is reported, not what is evaluated", () => {
    const def = compileSpec(mtfSpec()).definition!;
    const candles = fixture();
    const full = evaluateSignals({
      strategy: def,
      candles,
      instrument: "BTCUSDT",
      timeframes: TF,
      pipSize: 0.01,
    });
    const from = candles[30 * 24]![0];
    const late = evaluateSignals({
      strategy: def,
      candles,
      instrument: "BTCUSDT",
      timeframes: TF,
      pipSize: 0.01,
      reportFrom: from,
    });
    expect(late.signals).toEqual(full.signals.filter((s) => s.barOpenTime >= from));
  });
});

describe("closed bars only", () => {
  test("drops the forming bar and keeps closed ones", () => {
    const candles = fixture();
    const last = candles[candles.length - 1]![0];
    expect(closedBarsOnly(candles, H, last + H).length).toBe(candles.length);
    expect(closedBarsOnly(candles, H, last + H - 1).length).toBe(candles.length - 1);
    expect(closedBarsOnly(candles, H, last - 1).length).toBe(candles.length - 2);
  });
});

describe("refusals", () => {
  test("a strategy whose only entry rule is untestable never fires and says so", () => {
    const candles = toCandles(padTo(flat(BASE, WARMUP), WARMUP + 20, BASE));
    expect(() =>
      evaluateSignals({
        strategy: longStrategy([untestable("IF")]),
        candles,
        instrument: "EUR/USD",
        timeframes: { executionMs: HOUR_MS, calendar: "crypto-utc" },
      }),
    ).toThrow(SignalError);
  });
  test("an unsupported bar length is refused", () => {
    expect(() =>
      evaluateSignals({
        strategy: longStrategy([crossUp()]),
        candles: fixture(),
        instrument: "BTCUSDT",
        timeframes: { executionMs: 7 * 60_000, calendar: "crypto-utc" },
      }),
    ).toThrow(SignalError);
  });
});
