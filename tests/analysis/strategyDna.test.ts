/*
 * Regression baseline for Strategy DNA (`buildDNAProfile`, `buildStrategyDNA` in
 * `src/lib/analysis/index.ts`).
 *
 * WHY THIS FILE EXISTS
 * Strategy DNA shipped in the 13 December release with no test of its own. These tests pin
 * what the page reads today from a small hand-built sample, where every expected value can
 * be worked out by hand (see the arithmetic beside each fixture). They pin measured values
 * — pooled R statistics, session/hour/day/month buckets, range terciles, calendar-month
 * consistency, best tested timeframe — not the wording of the narrative.
 *
 * F-1 AND F-2 (corrected 18 Dec 2026; see docs/operations/release-2026-12-13-baseline.md)
 *   - F-1: `risk.recoveryTrades` used to count the opening run-up as a recovery and, failing
 *     that, print an invented max(3, 2 × losing streak). It is now `risk.recovery`, measured
 *     from the deepest trough, with `trades: null` whenever the sample cannot answer.
 *   - F-2: the DNA summary no longer carries the composite robustness score or band that
 *     FFR-011 AC-011.5 withdrew; nothing in the app computes that score any more.
 */

import { describe, expect, test } from "bun:test";
import * as analysis from "../../src/lib/analysis/index.ts";
import {
  buildDNAProfile,
  buildStrategyDNA,
  recoveryFromDeepestTrough,
} from "../../src/lib/analysis/index.ts";
import * as services from "../../src/lib/services/index.ts";
import type { StrategyDNAProfile } from "../../src/lib/types/index.ts";
import { backtest, type TradeSpec } from "./fixtures.ts";

/*
 * Run A — H1, five trades. Losers exit at 99.5 (a 0.5% move); winners move 1–2%.
 *   1  2024-01-02 Tue 08:00  London    +2.0   move 2.0%
 *   2  2024-01-03 Wed 08:00  London    +1.0   move 1.0%
 *   3  2024-02-06 Tue 14:00  New York  −1.0   move 0.5%
 *   4  2024-02-07 Wed 14:00  New York  −1.0   move 0.5%
 *   5  2024-03-05 Tue 08:00  London    +1.5   move 1.5%
 * Run B — M15, two trades.
 *   6  2025-01-07 Tue 02:00  Asia      −1.0   move 0.5%
 *   7  2025-01-08 Wed 02:00  Asia      −0.6   move 0.5%
 *
 * Pooled: net +0.9R over 7 → expectancy 0.129R, win rate 42.9%.
 * Cumulative R: 2, 3, 2, 1, 2.5, 1.5, 0.9 → max drawdown −2.1R (from the 3R peak).
 * Sessions: London +4.5 (3), Asia −1.6 (2), New York −2.0 (2).
 * Year-months: 2024-01 +3, 2024-02 −2, 2024-03 +1.5, 2025-01 −1.6 → 2 of 4 non-negative → 50.
 * Range terciles: lower = 0.5%, upper = 1.0% → "Wide range" = trades 1, 2, 5 (+4.5R),
 *   "Normal range" = the four losers (−3.6R).
 */
const LOSER = { entry: 100, exit: 99.5 };
const runA: TradeSpec[] = [
  { r: 2, date: "2024-01-02T08:00:00.000Z", session: "London", entry: 100, exit: 102 },
  { r: 1, date: "2024-01-03T08:00:00.000Z", session: "London", entry: 100, exit: 101 },
  { r: -1, date: "2024-02-06T14:00:00.000Z", session: "New York", ...LOSER },
  { r: -1, date: "2024-02-07T14:00:00.000Z", session: "New York", ...LOSER },
  { r: 1.5, date: "2024-03-05T08:00:00.000Z", session: "London", entry: 100, exit: 101.5 },
];
const runB: TradeSpec[] = [
  { r: -1, date: "2025-01-07T02:00:00.000Z", session: "Asia", ...LOSER },
  { r: -0.6, date: "2025-01-08T02:00:00.000Z", session: "Asia", ...LOSER },
];

const runs = [
  backtest({ id: "a", timeframe: "H1", trades: runA, metrics: { maxDrawdownPct: 3.2 } }),
  backtest({ id: "b", timeframe: "M15", trades: runB, metrics: { maxDrawdownPct: 9.9 } }),
];

describe("buildDNAProfile", () => {
  const profile = buildDNAProfile("Fixture strategy", "H1", runs);

  test("pooled performance across runs", () => {
    expect(profile.performance.trades).toBe(7);
    expect(profile.performance.winRate).toBe(42.9);
    expect(profile.performance.expectancy).toBe(0.129);
  });

  test("sessions are ranked by net R", () => {
    expect(profile.timing.sessions).toEqual([
      { session: "London", netR: 4.5, winRate: 100, trades: 3 },
      { session: "Asia", netR: -1.6, winRate: 0, trades: 2 },
      { session: "New York", netR: -2, winRate: 0, trades: 2 },
    ]);
    expect(profile.timing.bestSession).toBe("London");
  });

  test("hour, weekday and month are read in UTC from the entry time", () => {
    expect(
      profile.timing.hours.map((h: StrategyDNAProfile["timing"]["hours"][number]) => [
        h.hour,
        h.trades,
      ]),
    ).toEqual([
      [2, 2],
      [8, 3],
      [14, 2],
    ]);
    expect(profile.timing.bestHour).toBe(8);
    expect(profile.timing.bestDay).toBe("Tue");
    expect(profile.timing.bestMonth).toBe("Mar");
  });

  test("range terciles split the sample by the move each trade travelled", () => {
    expect(
      profile.market.map((m: StrategyDNAProfile["market"][number]) => [m.regime, m.trades, m.netR]),
    ).toEqual([
      ["Wide range", 3, 4.5],
      ["Normal range", 4, -3.6],
    ]);
    expect(profile.market[0]!.expectancy).toBe(1.5);
    expect(profile.market[1]!.expectancy).toBe(-0.9);
  });

  test("risk figures: pooled R drawdown, longest losing streak, average loss", () => {
    expect(profile.risk.maxDrawdownR).toBe(-2.1);
    expect(profile.risk.longestLosingStreak).toBe(2);
    expect(profile.risk.avgLossR).toBe(-0.9);
    // Labelled "first run" on the page: it is the first run's own drawdown, not pooled.
    expect(profile.risk.maxDrawdownPct).toBe(3.2);
  });

  test("execution sensitivity lists the three re-priced scenarios", () => {
    expect(profile.execution.map((e: StrategyDNAProfile["execution"][number]) => e.label)).toEqual([
      "Entry one candle late",
      "Slippage doubled",
      "Exit at fixed 1.5R",
    ]);
    for (const item of profile.execution) {
      expect(["low", "medium", "high"]).toContain(item.sensitivity);
    }
  });

  test("is deterministic", () => {
    expect(buildDNAProfile("Fixture strategy", "H1", runs)).toEqual(profile);
  });
});

describe("buildStrategyDNA", () => {
  const strategy = { name: "Fixture strategy", timeframe: "D1" as const };
  const emptyRun = backtest({ id: "c", timeframe: "D1", trades: [] });
  const dna = buildStrategyDNA(strategy, [...runs, emptyRun])!;

  test("no run with a trade → undefined (the page shows its empty state)", () => {
    expect(buildStrategyDNA(strategy, [])).toBeUndefined();
    expect(buildStrategyDNA(strategy, [emptyRun])).toBeUndefined();
  });

  test("best timeframe is chosen among the timeframes actually tested", () => {
    // H1 expectancy +0.5R, M15 −0.8R; the trade-less D1 run is not a measurement.
    expect(dna.bestTimeframe).toBe("H1");
  });

  test("consistency is the share of calendar (year-month) months that finished ≥ 0", () => {
    expect(dna.consistencyScore).toBe(50);
  });

  test("bullets are built from the measured figures", () => {
    expect(dna.bestSession).toBe("London");
    expect(dna.strengths).toContain("Strongest in the London session: +4.50R across 3 trades");
    expect(dna.weaknesses).toContain(
      "Loses more often than it wins (42.9% win rate), so it depends on the size of its winners",
    );
    expect(dna.weaknesses).toContain("Loses money in the New York session: -2.00R across 2 trades");
    expect(dna.weaknesses).toContain("Only 50% of the 4 months in the sample finished positive");
    expect(dna.weaknesses).toContain("Worst drawdown of 2.1R with a 2-trade losing streak");
  });

  test("trade frequency is measured over the span of entries", () => {
    // 2024-01-02 08:00 → 2025-01-08 02:00 is 371.75 days, 53.1 weeks.
    expect(dna.tradeFrequency).toBe("0.1 per week (7 trades over 53 weeks)");
  });

  test("F-2: no composite robustness score or band in the DNA summary", () => {
    expect("robustnessScore" in dna).toBe(false);
    const text = [...dna.strengths, ...dna.weaknesses, ...dna.bestConditions].join("\n");
    expect(text).not.toMatch(/robust|overfit|retains only|keeps \d+% of its expectancy/i);
  });
});

describe("F-2: the withdrawn composite score has no producer left", () => {
  test("analysis and services no longer export it", () => {
    for (const name of ["robustnessScoreFromTrades", "robustnessBand", "buildStressTest"]) {
      expect(name in analysis).toBe(false);
    }
    expect("stressTestService" in services).toBe(false);
  });
});

describe("F-1: recovery from the deepest trough", () => {
  test("the fixture sample never regains its 3R peak → not recovered, no number", () => {
    // Was reported as "2" — the opening run-up counted as a recovery.
    expect(buildDNAProfile("x", "H1", runs).risk.recovery).toEqual({
      status: "not-recovered",
      trades: null,
    });
  });

  test("four straight losses → not recovered (was an invented 8)", () => {
    expect(recoveryFromDeepestTrough([-1, -1, -1, -1])).toEqual({
      status: "not-recovered",
      trades: null,
    });
  });

  test("only winners → no drawdown, no number", () => {
    expect(recoveryFromDeepestTrough([1, 2, 0.5])).toEqual({ status: "no-drawdown", trades: null });
    expect(recoveryFromDeepestTrough([])).toEqual({ status: "no-drawdown", trades: null });
  });

  test("counts trades from the deepest trough until the prior peak is regained", () => {
    // Curve 2, 1, 0, 0.5, 1.5, 2.5: peak 2, deepest trough 0 at index 2, back ≥ 2 at index 5.
    expect(recoveryFromDeepestTrough([2, -1, -1, 0.5, 1, 1])).toEqual({
      status: "recovered",
      trades: 3,
    });
  });

  test("uses the deepest trough, not the first or the latest", () => {
    // Curve 1, 0.5, 1.5, 0, -0.5, 1, 2: shallow dip (−0.5) recovers in 1; the deepest
    // (−2.0 from 1.5, at index 4) regains 1.5 at index 6 → 2 trades.
    expect(recoveryFromDeepestTrough([1, -0.5, 1, -1.5, -0.5, 1.5, 1])).toEqual({
      status: "recovered",
      trades: 2,
    });
  });

  test("returning exactly to the peak counts as recovered", () => {
    expect(recoveryFromDeepestTrough([1, -1, 1])).toEqual({ status: "recovered", trades: 1 });
  });
});
