/**
 * FFB-013 — stress suite st-1: bounded, deterministic engine re-runs, one assumption each,
 * no composite score, unavailable when the data cannot support a scenario.
 */
import { describe, expect, test } from "bun:test";

import { replayRules, type ReplayInput } from "../../src/lib/backtest/replay.ts";
import type { Candle } from "../../src/lib/marketData/types.ts";
import { MIN_BARS_PER_HALF, runStressSuite, SCENARIOS } from "../../src/lib/stress/scenarios.ts";
import { crossUp, longStrategy } from "../backtest/fixtures.ts";

const HOUR = 3_600_000;
const T0 = Date.UTC(2024, 0, 1);

/** A deterministic oscillation around 2000 that crosses the level many times. */
function wave(n: number): Candle[] {
  return Array.from({ length: n }, (_, i): Candle => {
    const mid = 2000 + 6 * Math.sin(i / 7) + 2 * Math.sin(i / 2.3);
    const open = mid - 0.4 * Math.cos(i);
    const close = mid + 0.4 * Math.cos(i);
    return [
      T0 + i * HOUR,
      open,
      Math.max(open, close) + 0.8,
      Math.min(open, close) - 0.8,
      close,
      100,
    ];
  });
}

function base(candles: Candle[]): ReplayInput {
  return {
    rules: longStrategy([crossUp(2000)], { stopLoss: "300 pips", takeProfit: "2R" }),
    executionMs: HOUR,
    candles,
    instrument: "XAUUSD",
    initialCapital: 100_000,
    riskPerTradePct: 1,
    periodStart: new Date(candles[0]![0]).toISOString(),
    periodEnd: new Date(candles[candles.length - 1]![0] + HOUR).toISOString(),
    costs: { spread: 0.3, slippage: 0.05, commissionRate: 0, precision: 10 },
  };
}

describe("stress suite st-1", () => {
  const input = base(wave(1200));
  const stored = replayRules(input).metrics;
  const suite = runStressSuite(input, stored);

  test("every scenario states assumption, why, how, unchanged, compared and limitations", () => {
    for (const s of SCENARIOS) {
      for (const k of [
        "assumption",
        "why",
        "how",
        "unchanged",
        "compared",
        "limitations",
      ] as const) {
        expect(s[k].length).toBeGreaterThan(20);
      }
    }
    expect(SCENARIOS.map((s) => s.id)).toEqual([
      "spread-x2",
      "slippage-x2",
      "entry-delay-1",
      "missed-signals-10",
      "first-half",
      "second-half",
    ]);
  });

  test("the baseline re-run reproduces the stored result", () => {
    expect(suite.baselineMatchesStored).toBe(true);
    expect(suite.version).toBe("st-1");
    expect(suite.engineVersion).toBe("1.5.0");
    expect(suite.baseline.trades).toBeGreaterThan(20);
  });

  test("there is no composite score, band or verdict anywhere in the result", () => {
    const text = JSON.stringify(suite);
    expect(text).not.toMatch(/score|band|verdict|robust|pass|fail/i);
    expect(Object.keys(suite).sort()).toEqual(
      [
        "baseline",
        "baselineMatchesStored",
        "engineVersion",
        "lowSample",
        "outcomes",
        "version",
      ].sort(),
    );
  });

  test("deterministic: the same input gives the same suite", () => {
    expect(JSON.stringify(runStressSuite(input, stored))).toBe(JSON.stringify(suite));
  });

  const ran = (id: string) => {
    const o = suite.outcomes.find((x) => x.id === id);
    if (!o || o.status !== "ran") throw new Error(`${id} did not run`);
    return o;
  };

  test("spread-x2 and slippage-x2 each change one cost: same or fewer trades, lower net return", () => {
    for (const id of ["spread-x2", "slippage-x2"]) {
      const o = ran(id);
      expect(o.metrics.trades).toBeLessThanOrEqual(suite.baseline.trades);
      expect(o.metrics.netReturnPct).toBeLessThan(suite.baseline.netReturnPct);
      expect(o.delta.netReturnPct).toBeCloseTo(
        o.metrics.netReturnPct - suite.baseline.netReturnPct,
        1,
      );
    }
    // Spread x2 is exactly the engine run with only the spread doubled.
    const direct = replayRules({ ...input, costs: { ...input.costs, spread: 0.6 } });
    expect(ran("spread-x2").metrics.netReturnPct).toBe(direct.metrics.netReturnPct);
  });

  test("a cost the run did not charge cannot be shocked", () => {
    const s = runStressSuite({ ...input, costs: { ...input.costs, slippage: 0 } });
    expect(s.outcomes.find((o) => o.id === "slippage-x2")?.status).toBe("unavailable");
  });

  test("low samples are flagged", () => {
    expect(suite.lowSample).toBe(suite.baseline.trades < 30);
    // A run cut to its first 250 bars has few trades: the flag must say so.
    const few = runStressSuite(base(wave(250)));
    expect(few.baseline.trades).toBeLessThan(30);
    expect(few.lowSample).toBe(true);
  });

  test("entry-delay-1 re-runs with the fill model variant", () => {
    const r = replayRules({ ...input, execution: { entryDelayBars: 1 } });
    expect(ran("entry-delay-1").metrics.trades).toBe(r.metrics.totalTrades);
    expect(r.diagnostics.fillModel?.variant.entryDelayBars).toBe(1);
  });

  test("missed-signals-10 takes fewer trades than the baseline", () => {
    expect(ran("missed-signals-10").metrics.trades).toBeLessThan(suite.baseline.trades);
  });

  test("the halves cover disjoint windows that together are the run", () => {
    const a = ran("first-half");
    const b = ran("second-half");
    expect(a.metrics.trades + b.metrics.trades).toBeLessThanOrEqual(suite.baseline.trades + 1);
    expect(a.metrics.trades).toBeGreaterThan(0);
    expect(b.metrics.trades).toBeGreaterThan(0);
  });

  test("unavailable when the data cannot support a scenario", () => {
    const short = base(wave(MIN_BARS_PER_HALF * 2 - 2));
    const s = runStressSuite(short);
    const half = s.outcomes.filter((o) => o.id.endsWith("-half"));
    expect(half.every((o) => o.status === "unavailable")).toBe(true);
    expect(s.baselineMatchesStored).toBeNull();
  });

  test("missed-signals is unavailable with fewer than 10 baseline trades", () => {
    const few = base(wave(1200).map((c): Candle => [c[0], 1990, 1990.5, 1989.5, 1990, 1]));
    const s = runStressSuite(few);
    expect(s.outcomes.find((o) => o.id === "missed-signals-10")?.status).toBe("unavailable");
  });

  test("a baseline that does not reproduce the stored metrics is flagged", () => {
    expect(
      runStressSuite(input, { ...stored, netReturnPct: stored.netReturnPct + 1 })
        .baselineMatchesStored,
    ).toBe(false);
  });
});
