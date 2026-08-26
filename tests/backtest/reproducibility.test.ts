/**
 * A backtest run has to be the same run twice — spec §42.
 *
 * WHY THIS FILE EXISTS
 * Nothing asserted it. `engine.test.ts` is thorough about *what* the engine decides — which
 * bar a signal fires on, where the stop sits, what a fill costs — and says nothing about
 * whether asking twice gives one answer. That is a separate property, and it is the one the
 * product is built on: a saved backtest is a row of stored numbers that a trader compares
 * against a later version of the same strategy. If the engine can drift, every comparison
 * screen is showing engine noise as a strategy change, and there is no way to tell which.
 *
 * The engine reads no clock and no random source — a grep for `Date.now`, `new Date()`,
 * `Math.random` and `performance.now` across `src/lib/backtest/` matches exactly one line,
 * and it is a comment recording that a `Math.random()` call was removed. So determinism is
 * currently a property of the code. These tests are what stop it quietly becoming untrue:
 * a memoised indicator cache, a `Set` iterated for an id, a `Date` used to stamp a run, or
 * an in-place sort of the caller's candles would each break one assertion below.
 *
 * The four things tested, in the order they would bite:
 *   1. Two runs of one input agree — the baseline.
 *   2. The run does not modify what it was given, so "run it again" is possible at all.
 *   3. A run rebuilt from *persisted* input agrees, including when Postgres has reordered
 *      the strategy's jsonb keys. That reordering already caused one real defect.
 *   4. The derived views the run stores are consistent with the trades it stores next to
 *      them, so a re-read row cannot contradict itself.
 */

import { describe, expect, test } from "bun:test";
import {
  ENGINE_VERSION,
  runBacktest,
  type BacktestRunInput,
  type BacktestRunResult,
} from "../../src/lib/backtest/engine.ts";
import {
  buildEquityCurve,
  buildRDistribution,
  buildSessionBreakdown,
  computeMetrics,
} from "../../src/lib/backtest/metrics.ts";
import { OPEN_TIME, type Candle } from "../../src/lib/marketData/types.ts";
import {
  BASE,
  INITIAL_CAPITAL,
  TRIGGER,
  WARMUP,
  WICK,
  type BarSpec,
  crossBar,
  crossUp,
  flat,
  longStrategy,
  padTo,
  runInput,
  toCandles,
} from "./fixtures.ts";

/**
 * Bars stepping linearly from `from` to `to`, one per bar, close-to-open continuous.
 *
 * The shared fixtures build flat regions and single spikes, which is what a
 * one-trade-and-assert-the-fill test needs. This file needs the opposite: a series that
 * trades several times and produces a metric set with nothing zero in it, because an
 * equality assertion over two empty results passes for the wrong reason. A ramp is the
 * cheapest way to get a target hit cleanly rather than gapped through.
 */
function ramp(from: number, to: number, count: number): BarSpec[] {
  const step = (to - from) / count;
  return Array.from({ length: count }, (_, i) => {
    const open = from + i * step;
    const close = from + (i + 1) * step;
    return {
      open,
      high: Math.max(open, close) + WICK,
      low: Math.min(open, close) - WICK,
      close,
    };
  });
}

/** Clears the trigger, runs 20 points up over six bars, then unwinds to `BASE`. */
const WIN_CYCLE = [
  crossBar(),
  ...ramp(TRIGGER + 1, TRIGGER + 20, 6),
  ...ramp(TRIGGER + 20, BASE, 6),
];

/** Clears the trigger, stalls, then slides below it — a clean stop-out. */
const LOSS_CYCLE = [crossBar(), ...flat(TRIGGER + 1, 2), ...ramp(TRIGGER + 1, BASE - 4, 4)];

const CANDLES: Candle[] = toCandles(
  padTo(
    [...flat(BASE, WARMUP), ...WIN_CYCLE, ...LOSS_CYCLE, ...WIN_CYCLE, ...LOSS_CYCLE],
    100,
    BASE,
  ),
);

/** Trades this series produces, pinned so a fixture edit that guts it fails loudly. */
const EXPECTED_TRADES = 4;

const baseInput = (): BacktestRunInput => runInput(longStrategy([crossUp()]), CANDLES);

/**
 * Postgres' jsonb key order, applied recursively: shortest key first, then bytewise.
 *
 * Not a hypothetical. A `jsonb` column does not store the key order it was given, and
 * comparing a strategy read back from one against a freshly built one with
 * `JSON.stringify` is how the edit screen came to report an undone rule change as an
 * unsaved change. `src/lib/strategy/conditionEquality.ts` exists because of it. The engine
 * reads the same rules out of the same column, so it has to be indifferent to the order
 * too — and unlike a comparison, an order-sensitive engine would not announce itself. It
 * would just return a different backtest.
 */
function jsonbKeyOrder<T>(value: T): T {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node === null || typeof node !== "object") return node;
    const entries = Object.entries(node as Record<string, unknown>);
    entries.sort(([a], [b]) => (a.length === b.length ? (a < b ? -1 : 1) : a.length - b.length));
    return Object.fromEntries(entries.map(([key, child]) => [key, walk(child)]));
  };
  return walk(value) as T;
}

/** What a round trip through the database does to an input, minus the database. */
const persisted = (input: BacktestRunInput): BacktestRunInput =>
  jsonbKeyOrder(JSON.parse(JSON.stringify(input)) as BacktestRunInput);

describe("the fixture is worth asserting equality over", () => {
  const result = runBacktest(baseInput());

  test("it trades, wins and loses, so no metric is zero by default", () => {
    // Guards every equality in this file. Two identical empty results are equal, and a
    // result whose win rate and profit factor are both 0 tests half the arithmetic.
    expect(result.trades).toHaveLength(EXPECTED_TRADES);
    expect(result.metrics.winRate).toBeGreaterThan(0);
    expect(result.metrics.winRate).toBeLessThan(100);
    expect(result.metrics.profitFactor).toBeGreaterThan(0);
    expect(result.metrics.avgWin).toBeGreaterThan(0);
    expect(result.metrics.avgLoss).toBeGreaterThan(0);
    expect(result.metrics.sharpe).not.toBe(0);
    expect(result.rDistribution.length).toBeGreaterThan(1);
    expect(result.sessionBreakdown.length).toBeGreaterThan(1);
  });

  test("and the run reports no rule it could not test", () => {
    // A strategy the engine silently skipped would produce a deterministic no-op, which
    // is reproducible and worthless. This asserts the rules above are actually compiled.
    expect(result.diagnostics.skippedConditions).toEqual([]);
    expect(result.diagnostics.rulesTested.length).toBeGreaterThan(0);
  });
});

describe("two runs of the same input", () => {
  test("agree on everything, not just the headline metrics", () => {
    // Deliberately the whole result rather than a field list: trades, metrics, equity
    // curve, R distribution, session breakdown, diagnostics and the returned bars. A
    // field list would keep passing as the result type grows.
    expect(runBacktest(baseInput())).toEqual(runBacktest(baseInput()));
  });

  test("agree when handed the very same input object twice", () => {
    // Distinct from the test above, which builds a fresh input each time. If the engine
    // mutated its input — sorting the candles in place, defaulting a risk field onto the
    // strategy — the first run would change what the second one is asked.
    const input = baseInput();
    expect(runBacktest(input)).toEqual(runBacktest(input));
  });

  test("and leave the input exactly as it was found", () => {
    // The mechanism behind the test above, asserted directly so a failure says which of
    // the two things broke. `bars` in the result is documented as a copy for this reason;
    // this is the other half of that promise.
    const input = baseInput();
    const before = JSON.stringify(input);
    runBacktest(input);
    expect(JSON.stringify(input)).toBe(before);
  });

  test("do not pick up state from a run in between", () => {
    // The realistic way determinism dies: an indicator or series cache promoted to module
    // scope. A second run over different bars would then poison the third.
    const first = runBacktest(baseInput());
    runBacktest(runInput(longStrategy([crossUp(TRIGGER + 10)]), CANDLES));
    expect(runBacktest(baseInput())).toEqual(first);
  });
});

describe("a run rebuilt from what the database stored", () => {
  test("reproduces the original, key order and all", () => {
    expect(runBacktest(persisted(baseInput()))).toEqual(runBacktest(baseInput()));
  });

  test("and the key reordering is real, or the test above proves nothing", () => {
    // Non-vacuity. If `jsonbKeyOrder` happened to leave the input's key order alone —
    // because the fixtures already emit it in Postgres' order — the assertion above
    // would be comparing a run against itself.
    const input = baseInput();
    expect(JSON.stringify(persisted(input))).not.toBe(JSON.stringify(input));
    expect(persisted(input)).toEqual(input);
  });

  test("is stamped with the engine version that produced it", () => {
    // Reproducibility across time needs the stamp as much as the determinism: 1.1.0 and
    // 1.2.0 disagree about `breaks` and `sweeps` by design, so a stored run without a
    // version is a number nobody can re-derive.
    expect(runBacktest(baseInput()).diagnostics.engineVersion).toBe(ENGINE_VERSION);
    expect(ENGINE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
  });

  test("reports its window in UTC rather than the machine's timezone", () => {
    // Literals, not a restatement of `new Date(candles[0]).toISOString()` — that would
    // pass under any formatter. These are what makes a run stored in one timezone
    // comparable with one stored in another.
    const { diagnostics } = runBacktest(baseInput());
    expect(diagnostics.firstBar).toBe("2024-01-01T00:00:00.000Z");
    expect(diagnostics.lastBar).toBe(new Date(CANDLES[99]?.[OPEN_TIME] ?? 0).toISOString());
    expect(diagnostics.lastBar).toBe("2024-01-05T03:00:00.000Z");
  });
});

describe("what a run stores is consistent with the trades stored beside it", () => {
  const result: BacktestRunResult = runBacktest(baseInput());
  const input = baseInput();

  /*
   * `backtestService.start` writes metrics, equityCurve, rDistribution and
   * sessionBreakdown into jsonb columns AND writes the trades into `backtest_trades`.
   * Both halves are read back and rendered on the same screen — the curve above the trade
   * list. So these are not merely re-derivable in principle; if they can disagree, a
   * stored run contradicts itself and the screen shows both versions at once.
   */

  test("the metrics are a function of the reported trades and nothing else", () => {
    expect(
      computeMetrics(result.trades, INITIAL_CAPITAL, input.periodStart, input.periodEnd),
    ).toEqual(result.metrics);
  });

  test("so is the equity curve", () => {
    expect(buildEquityCurve(result.trades, INITIAL_CAPITAL)).toEqual(result.equityCurve);
  });

  test("so is the R distribution", () => {
    expect(buildRDistribution(result.trades)).toEqual(result.rDistribution);
  });

  test("so is the session breakdown", () => {
    expect(buildSessionBreakdown(result.trades)).toEqual(result.sessionBreakdown);
  });

  test("and the trade count the metrics report is the trade count that was saved", () => {
    // The cheap version of all four, kept separate because it is the one a reader checks
    // first when a result page looks wrong.
    expect(result.metrics.totalTrades).toBe(result.trades.length);
  });
});
