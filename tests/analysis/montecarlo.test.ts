/*
 * Regression baseline for the Monte Carlo page (`src/lib/analysis/montecarlo.ts`).
 *
 * WHY THIS FILE EXISTS
 * Monte Carlo shipped in the 13 December release with no test of its own: the only test
 * that named it checked React Query cache keys. These tests pin the properties the module's
 * own comments promise — reproducibility from the backtest id, compounding that matches the
 * engine's sizing, ruin read from each path's trough, an equity floor at zero, honest
 * reliability labels — so a later change cannot silently break them.
 *
 * Every input is a hand-built synthetic backtest (see ./fixtures.ts). Where a case has a
 * closed-form answer (every trade the same R, so every path is identical) the test states
 * the number; elsewhere it asserts invariants rather than snapshotting simulated figures.
 */

import { describe, expect, spyOn, test } from "bun:test";
import {
  blockLengthFor,
  mulberry32,
  reliabilityFor,
  runMonteCarlo,
  seedFromId,
} from "../../src/lib/analysis/montecarlo.ts";
import type {
  MonteCarloPercentiles,
  MonteCarloResult,
  MonteCarloRuinLevel,
} from "../../src/lib/types/index.ts";
import { backtest } from "./fixtures.ts";

const PATHS = 10_000;

const ordered = (p: MonteCarloPercentiles) =>
  p.p5 <= p.p25 && p.p25 <= p.p50 && p.p50 <= p.p75 && p.p75 <= p.p95;

/** A mixed sample with clustered losses, long enough to be "usable" (60 trades). */
function mixedRs(): number[] {
  const rs: number[] = [];
  for (let i = 0; i < 60; i += 1) {
    // Runs of three losers every ten trades, winners of 1.5R and 2R otherwise.
    rs.push(i % 10 < 3 ? -1 : i % 2 === 0 ? 1.5 : 2);
  }
  return rs;
}

describe("seeded randomness", () => {
  test("seedFromId is 32-bit FNV-1a", () => {
    expect(seedFromId("")).toBe(0x811c9dc5);
    expect(seedFromId("a")).toBe(0xe40c292c);
    expect(seedFromId("foobar")).toBe(0xbf9cf968);
  });

  test("mulberry32 is reproducible and stays in [0, 1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    for (let i = 0; i < 1_000; i += 1) {
      const x = a();
      expect(x).toBe(b());
      expect(x).toBeGreaterThanOrEqual(0);
      expect(x).toBeLessThan(1);
    }
  });
});

describe("blockLengthFor", () => {
  test("is the rounded cube root, clamped to 2..20", () => {
    expect(blockLengthFor(1)).toBe(2);
    expect(blockLengthFor(8)).toBe(2);
    expect(blockLengthFor(27)).toBe(3);
    expect(blockLengthFor(1_000)).toBe(10);
    expect(blockLengthFor(1_000_000)).toBe(20);
  });
});

describe("reliabilityFor", () => {
  test.each([
    [1, "insufficient"],
    [19, "insufficient"],
    [20, "indicative"],
    [49, "indicative"],
    [50, "usable"],
    [149, "usable"],
    [150, "solid"],
    [5_000, "solid"],
  ] as const)("%i trades → %s", (n, level) => {
    expect(reliabilityFor(n).level).toBe(level);
  });

  test("uses the singular for one trade", () => {
    expect(reliabilityFor(1).headline).toContain("just 1 trade");
    expect(reliabilityFor(1).headline).not.toContain("1 trades");
  });
});

describe("runMonteCarlo — empty states", () => {
  test("no trades → undefined, not a page of zeroes", () => {
    expect(runMonteCarlo(backtest({ trades: [] }))).toBeUndefined();
  });

  test("no starting balance → undefined", () => {
    expect(runMonteCarlo(backtest({ trades: [{ r: 1 }], initialCapital: 0 }))).toBeUndefined();
  });

  test("no risk per trade → undefined", () => {
    expect(runMonteCarlo(backtest({ trades: [{ r: 1 }], riskPerTradePct: 0 }))).toBeUndefined();
  });
});

describe("runMonteCarlo — reproducibility", () => {
  const run = backtest({ id: "bt-repro", trades: mixedRs().map((r) => ({ r })) });

  test("the same backtest gives an identical simulation", () => {
    expect(runMonteCarlo(run)).toEqual(runMonteCarlo(run)!);
  });

  test("the seed comes from the backtest id and nothing else", () => {
    const sim = runMonteCarlo(run)!;
    expect(sim.seed).toBe(seedFromId("bt-repro"));
    expect(sim.runAt).toBe(run.runAt);
  });

  test("never calls Math.random", () => {
    const spy = spyOn(Math, "random").mockImplementation(() => {
      throw new Error("Math.random must not be used by the Monte Carlo simulation");
    });
    try {
      expect(() => runMonteCarlo(run)).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("runMonteCarlo — closed-form cases", () => {
  test("every trade +1R at 1% risk: every path compounds to start × 1.01^n", () => {
    const n = 30;
    const sim = runMonteCarlo(
      backtest({ trades: Array.from({ length: n }, () => ({ r: 1 })), riskPerTradePct: 1 }),
    )!;
    const expected = Number((10_000 * 1.01 ** n).toFixed(2));

    for (const result of [sim.iid, sim.block]) {
      expect(result.finalEquity.p5).toBe(expected);
      expect(result.finalEquity.p95).toBe(expected);
      expect(result.maxDrawdownPct.p95).toBe(0);
      expect(result.probabilityOfLossPct).toBe(0);
      expect(result.probabilityOfRuinPct).toBe(0);
    }
  });

  test("every trade −1R at 2% risk: every path finishes down by 1 − 0.98^n", () => {
    const n = 25;
    const sim = runMonteCarlo(
      backtest({ trades: Array.from({ length: n }, () => ({ r: -1 })), riskPerTradePct: 2 }),
    )!;
    const expectedReturn = Number(((0.98 ** n - 1) * 100).toFixed(1));

    expect(sim.block.finalReturnPct.p50).toBe(expectedReturn);
    expect(sim.block.probabilityOfLossPct).toBe(100);
    // 0.98^25 ≈ 0.603: a 40% fall, so the 10–40% rungs are certain and 50% / 75% are not reached.
    const ladder = Object.fromEntries(
      sim.block.ruinLadder.map((l: MonteCarloRuinLevel) => [l.lossPct, l.probabilityPct]),
    );
    expect(ladder[10]).toBe(100);
    expect(ladder[30]).toBe(100);
    expect(ladder[50]).toBe(0);
    expect(ladder[75]).toBe(0);
  });

  test("equity is floored at zero: a catastrophic R cannot drive an account negative", () => {
    // −200R at 1% risk is a −200% step.
    const sim = runMonteCarlo(
      backtest({ trades: [{ r: -200 }, { r: 1 }, { r: 1 }], riskPerTradePct: 1 }),
    )!;
    for (const result of [sim.iid, sim.block]) {
      expect(result.finalEquity.p5).toBeGreaterThanOrEqual(0);
      for (const band of result.bands) expect(band.p5).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("runMonteCarlo — invariants on a mixed sample", () => {
  const rs = mixedRs();
  const sim = runMonteCarlo(
    backtest({
      trades: rs.map((r) => ({ r })),
      metrics: { netReturnPct: 12.3, maxDrawdownPct: 4.5 },
      finalEquity: 11_230,
    }),
  )!;
  const results: MonteCarloResult[] = [sim.iid, sim.block];

  test("both methods, labelled, with the right block lengths", () => {
    expect(sim.iid.method).toBe("iid");
    expect(sim.iid.blockLength).toBe(1);
    expect(sim.block.method).toBe("block");
    expect(sim.block.blockLength).toBe(blockLengthFor(rs.length));
    expect(sim.sampleTrades).toBe(rs.length);
    expect(sim.reliability.level).toBe("usable");
  });

  test("observed figures come from the run, not the simulation", () => {
    expect(sim.observed.netReturnPct).toBe(12.3);
    expect(sim.observed.maxDrawdownPct).toBe(4.5);
    expect(sim.observed.finalEquity).toBe(11_230);
    const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
    expect(sim.observed.expectancyR).toBe(Number(mean.toFixed(3)));
    expect(sim.observed.winRatePct).toBe(70);
  });

  test.each(["iid", "block"] as const)("%s: percentiles are ordered", (method) => {
    const result = method === "iid" ? sim.iid : sim.block;
    expect(ordered(result.finalEquity)).toBe(true);
    expect(ordered(result.finalReturnPct)).toBe(true);
    expect(ordered(result.maxDrawdownPct)).toBe(true);
    for (const band of result.bands) expect(ordered(band)).toBe(true);
  });

  test("fan chart starts at the starting balance and ends at the last trade", () => {
    for (const result of results) {
      expect(result.paths).toBe(PATHS);
      expect(result.bands[0]).toEqual({
        trade: 0,
        p5: 10_000,
        p25: 10_000,
        p50: 10_000,
        p75: 10_000,
        p95: 10_000,
      });
      expect(result.bands.at(-1)!.trade).toBe(rs.length);
      expect(result.bands.length).toBeLessThanOrEqual(41);
      const trades = result.bands.map((b) => b.trade);
      expect(trades).toEqual([...trades].sort((a, b) => a - b));
    }
  });

  test("the ruin ladder is monotone and its 50% rung is the headline ruin figure", () => {
    for (const result of results) {
      const probabilities = result.ruinLadder.map((l) => l.probabilityPct);
      for (let i = 1; i < probabilities.length; i += 1) {
        expect(probabilities[i]!).toBeLessThanOrEqual(probabilities[i - 1]!);
      }
      expect(result.ruinLadder.find((l) => l.lossPct === 50)!.probabilityPct).toBe(
        result.probabilityOfRuinPct,
      );
    }
  });

  test("histograms account for every path", () => {
    for (const result of results) {
      const returns = result.returnHistogram.reduce((total, bucket) => total + bucket.paths, 0);
      const drawdowns = result.drawdownHistogram.reduce((total, bucket) => total + bucket.paths, 0);
      expect(returns).toBe(PATHS);
      expect(drawdowns).toBe(PATHS);
    }
  });

  test("percentile ranks and probabilities are percentages", () => {
    for (const result of results) {
      for (const value of [
        result.probabilityOfLossPct,
        result.probabilityOfRuinPct,
        result.observedReturnPercentile,
        result.observedDrawdownPercentile,
      ]) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
  });

  test("the summary describes the block variant and disclaims forecasting", () => {
    expect(sim.summary).toContain(`${rs.length} R-multiples`);
    expect(sim.summary).toContain("None of this is a forecast");
    expect(sim.disclaimer).toContain("not a prediction");
  });
});
