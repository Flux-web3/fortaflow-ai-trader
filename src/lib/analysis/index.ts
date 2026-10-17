import type {
  AdherenceCategory,
  AdherenceTrendPoint,
  AnalyticsSnapshot,
  Backtest,
  BacktestTrade,
  DashboardSnapshot,
  EquityPoint,
  JournalEntry,
  RobustnessBand,
  Session,
  StressTest,
  StressTestScenario,
  StressTestScenarioResult,
  Strategy,
  StrategyDNA,
  StrategyDNAProfile,
  Timeframe,
  TradeAdherence,
  ViolationSummary,
} from "@/lib/types";
/*
 * `ratio` is imported for the one place this module builds a *display string* containing a
 * profit factor (the strategy-DNA strengths list). Everywhere else this module returns
 * numbers and leaves formatting to the routes. It is needed because profit factor can now
 * be non-finite: a bare `.toFixed(2)` printed the literal "Infinity" into prose, where
 * `ratio()` prints `∞`. lib/format has no imports of its own, so there is no cycle.
 */
import { ratio } from "@/lib/format";

/*
 * Resampling and streak probability live in their own modules and are re-exported here.
 * They are the only analysis in this directory that is not a closed-form read of the
 * trade record — montecarlo.ts needs a seeded generator and probability.ts needs a DP
 * table — and keeping them out of this file keeps the "all deterministic, no randomness"
 * promise below true of everything it actually contains.
 */
export {
  blockLengthFor,
  mulberry32,
  reliabilityFor,
  runMonteCarlo,
  seedFromId,
} from "@/lib/analysis/montecarlo";
export {
  buildStreakAnalysis,
  expectedStreakCount,
  longestLosingRun,
  streakProbability,
} from "@/lib/analysis/probability";

/* ------------------------------------------------------------------ */
/* Shared helpers — all deterministic, no randomness.                  */
/* ------------------------------------------------------------------ */

const MS_PER_DAY = 86_400_000;

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const round = (value: number, digits = 2) => Number(value.toFixed(digits));
const mean = (values: number[]) => (values.length ? sum(values) / values.length : 0);

/** Linear-interpolated quantile of an already-ascending list. */
function quantile(ascending: number[], q: number): number {
  if (!ascending.length) return 0;
  const position = (ascending.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  if (low === high) return ascending[low]!;
  return ascending[low]! + (ascending[high]! - ascending[low]!) * (position - low);
}

export interface RStats {
  trades: number;
  winRate: number;
  expectancy: number;
  profitFactor: number;
  maxDrawdownR: number;
  netR: number;
}

export function statsFromR(rs: number[]): RStats {
  if (!rs.length) {
    return { trades: 0, winRate: 0, expectancy: 0, profitFactor: 0, maxDrawdownR: 0, netR: 0 };
  }
  const wins = rs.filter((r) => r > 0);
  const losses = rs.filter((r) => r < 0);
  const grossWin = sum(wins);
  const grossLoss = Math.abs(sum(losses));
  let equity = 0;
  let peak = 0;
  let maxDd = 0;
  for (const r of rs) {
    equity += r;
    peak = Math.max(peak, equity);
    maxDd = Math.min(maxDd, equity - peak);
  }
  return {
    trades: rs.length,
    winRate: round((wins.length / rs.length) * 100, 1),
    expectancy: round(sum(rs) / rs.length, 3),
    /*
     * Same units error as buildDashboard's copy of this line, and the same fix. Here
     * `grossWin` is a sum of R-multiples rather than of currency, so returning it reported
     * a figure in R through a dimensionless field — a run of 12 winning trades with no
     * losers surfaced as "profit factor 18.4", which is its net R, not its profit factor.
     *
     * This field is only ever formatted and never calculated with, which is what makes a
     * non-finite sentinel safe to return. `statsFromR` feeds the strategy-DNA route, which
     * renders it through `ratio()` (`∞` for infinity, `—` for NaN) and pairs it with
     * `profitFactorTone()`'s explicit `!Number.isFinite` branch reading "no losing trades
     * yet" — and it also populates `StressTest.baseline` and every
     * `StressTestScenarioResult`, where the figure is either rendered the same way or not
     * read at all. There are nine call sites, not two: before adding one that does
     * arithmetic on this field, give it a `Number.isFinite` guard.
     *
     * Nothing derived from statsFromR is persisted (stress-test and Monte Carlo results are
     * computed on read), so no JSON boundary turns this into null —
     * comparisonService.score() clamps with Math.min but reads Backtest.metrics, which
     * comes from metrics.ts and is clamped to MAX_RATIO there instead.
     *
     * The NaN branch is NOT the no-trades case. The empty-array early return above already
     * answers that with 0, so NaN is reachable only for a non-empty sample in which every
     * trade is exactly 0R — no winner and no loser, so the ratio has neither a numerator
     * nor a denominator to report.
     */
    profitFactor:
      grossLoss === 0
        ? grossWin > 0
          ? Number.POSITIVE_INFINITY
          : Number.NaN
        : round(grossWin / grossLoss, 2),
    maxDrawdownR: round(maxDd, 2),
    netR: round(sum(rs), 2),
  };
}

/* ------------------------------------------------------------------ */
/* 1. Stress testing                                                    */
/* ------------------------------------------------------------------ */

export const stressScenarios: StressTestScenario[] = [
  {
    id: "win-rate-down",
    name: "Win rate −5%",
    description: "The weakest 5% of winners are re-classified as full stop-outs.",
    category: "edge",
  },
  {
    id: "spread-x2",
    name: "Spread ×2",
    description: "Double the assumed spread — 0.06R charged to every trade.",
    category: "cost",
  },
  {
    id: "slippage-x2",
    name: "Slippage ×2",
    description: "Double the assumed slippage — 0.10R charged to every trade.",
    category: "cost",
  },
  {
    id: "missed-entries",
    name: "10% missed entries",
    description: "Every tenth signal is never filled.",
    category: "execution",
  },
  {
    id: "late-entry",
    name: "Entry one candle late",
    description: "Winners give back 15%, losers cost 10% more.",
    category: "execution",
  },
  {
    id: "target-1-5r",
    name: "Target 1.5R",
    description: "All winners are capped at a fixed 1.5R target.",
    category: "exit",
  },
  {
    id: "late-exit",
    name: "Exit one candle late",
    description: "Winners give back 20% of their R; losers overshoot the stop by 15%.",
    category: "exit",
  },
  {
    id: "high-vol",
    name: "High-volatility regime",
    description: "Wider ranges: winners +20%, losers −25%.",
    category: "regime",
  },
  {
    id: "low-vol",
    name: "Low-volatility regime",
    description: "Compressed ranges: winners −25%, losers −10%.",
    category: "regime",
  },
  {
    id: "wide-range-only",
    name: "Widest-range third only",
    description:
      "Keeps only the third of this run's own trades whose entry-to-exit move was largest.",
    category: "regime",
  },
];

/**
 * Weight per scenario when rolling up the robustness score.
 *
 * "wide-range-only" is weighted below 1 because it is a measurement over a third of the
 * sample rather than a haircut applied to all of it, so its expectancy is the noisiest
 * number in the set. Weighting it like the others would let the sampling error of ~30
 * trades swing a score that is meant to describe the whole run.
 */
const scenarioWeight: Record<string, number> = {
  "win-rate-down": 1.3,
  "spread-x2": 1,
  "slippage-x2": 1,
  "missed-entries": 0.8,
  "late-entry": 1.1,
  "target-1-5r": 0.9,
  "late-exit": 1.1,
  "high-vol": 1,
  "low-vol": 1.1,
  "wide-range-only": 0.8,
};

function transform(scenarioId: string, trades: BacktestTrade[]): number[] {
  const rs = trades.map((t) => t.rMultiple);
  switch (scenarioId) {
    case "win-rate-down": {
      const winners = rs.map((r, i) => ({ r, i })).filter((x) => x.r > 0);
      const flipCount = Math.max(1, Math.round(rs.length * 0.05));
      const flip = new Set(
        [...winners]
          .sort((a, b) => a.r - b.r)
          .slice(0, flipCount)
          .map((x) => x.i),
      );
      return rs.map((r, i) => (flip.has(i) ? -1 : r));
    }
    case "spread-x2":
      return rs.map((r) => r - 0.06);
    case "slippage-x2":
      return rs.map((r) => r - 0.1);
    case "missed-entries":
      return rs.filter((_, i) => (i + 1) % 10 !== 0);
    case "late-entry":
      return rs.map((r) => (r > 0 ? r * 0.85 : r * 1.1));
    case "target-1-5r":
      return rs.map((r) => (r > 0 ? Math.min(r, 1.5) : r));
    // Held one candle past the exit signal. Distinct from "late-entry" in mechanism, not
    // just in magnitude: a winner retraces off its extreme while a loser is already past
    // its stop, so the extra candle costs the winner some of a move it had and costs the
    // loser slippage on a fill it was owed. Both haircuts are stated in the scenario
    // description, because a trade record holds no bars and this cannot be measured from
    // one — it is an assumption, and it has to read as an assumption.
    case "late-exit":
      return rs.map((r) => (r > 0 ? r * 0.8 : r * 1.15));
    case "high-vol":
      return rs.map((r) => (r > 0 ? r * 1.2 : r * 1.25));
    case "low-vol":
      return rs.map((r) => (r > 0 ? r * 0.75 : r * 0.9));
    /**
     * Only the third of trades whose realised entry-to-exit move was largest.
     *
     * The only scenario in the set that is a measurement rather than an assumption: it
     * re-reads the strategy's own trades under the market conditions the strategy itself
     * experienced, so it answers "does the edge survive if the market only offers me its
     * volatile third" from evidence instead of from a multiplier.
     *
     * Selected by rank rather than by a tercile threshold, so it always returns exactly a
     * third. A threshold split collapses to "keep everything" whenever a third of the
     * trades share the same realised range — a real possibility on instruments with
     * coarse tick sizes — and the row would then be a silent no-op reported as a pass.
     * Ties are broken arbitrarily, which is acceptable because tied trades are
     * equivalent on the only dimension being ranked.
     *
     * Filtered in chronological order on purpose. statsFromR walks the sequence to find
     * the worst drawdown, so the drawdown this yields is the drawdown of a subsequence —
     * the trades that survived, in the order they happened, with the intervening ones
     * removed. It is not the drawdown of a contiguous high-volatility period, and it
     * should not be read as one.
     */
    case "wide-range-only": {
      const ranked = trades
        .map((trade, index) => ({
          index,
          move: trade.entry === 0 ? 0 : Math.abs(trade.exit - trade.entry) / Math.abs(trade.entry),
        }))
        .sort((a, b) => b.move - a.move);
      const keep = new Set(
        ranked.slice(0, Math.max(1, Math.ceil(trades.length / 3))).map((entry) => entry.index),
      );
      return rs.filter((_, index) => keep.has(index));
    }
    default:
      return rs;
  }
}

export function robustnessBand(score: number): RobustnessBand {
  if (score >= 90) return "Robust";
  if (score >= 75) return "Moderately Robust";
  if (score >= 55) return "Fragile";
  if (score >= 40) return "Experimental";
  return "Overfit Risk";
}

/**
 * How much of a trade set's expectancy survives every adverse scenario, 0–100.
 *
 * Shared by the stress-test page and the Strategy DNA summary so the two can
 * never disagree about the same strategy. Each scenario contributes the share of
 * baseline expectancy it retains, capped just above 1 so a scenario that happens
 * to improve results cannot inflate the score, and floored at 0 for any scenario
 * that turns the edge negative.
 */
export function robustnessScoreFromTrades(trades: BacktestTrade[]): number {
  const baseline = statsFromR(trades.map((t) => t.rMultiple));
  let weighted = 0;
  let totalWeight = 0;

  for (const scenario of stressScenarios) {
    const weight = scenarioWeight[scenario.id] ?? 1;
    const stressed = statsFromR(transform(scenario.id, trades));
    const ratio = baseline.expectancy === 0 ? 0 : stressed.expectancy / baseline.expectancy;
    weighted += Math.max(0, Math.min(1.05, stressed.expectancy > 0 ? ratio : 0)) * weight;
    totalWeight += weight;
  }

  return totalWeight === 0
    ? 0
    : Math.max(0, Math.min(100, Math.round((weighted / totalWeight) * 100)));
}

export function buildStressTest(backtest: Backtest): StressTest {
  const baseline = statsFromR(backtest.trades.map((t) => t.rMultiple));
  const scale = backtest.metrics.netReturnPct / (baseline.netR || 1);

  const results: StressTestScenarioResult[] = stressScenarios.map((scenario) => {
    const rs = transform(scenario.id, backtest.trades);
    const stats = statsFromR(rs);
    const ratio = baseline.expectancy === 0 ? 0 : stats.expectancy / baseline.expectancy;
    const status: StressTestScenarioResult["status"] =
      stats.expectancy > 0 && ratio >= 0.7 ? "pass" : ratio >= 0.4 ? "warning" : "fail";
    return {
      scenario,
      trades: stats.trades,
      winRate: stats.winRate,
      expectancy: stats.expectancy,
      profitFactor: stats.profitFactor,
      netReturnPct: round(stats.netR * scale, 1),
      maxDrawdownPct: round(
        (stats.maxDrawdownR / (baseline.maxDrawdownR || -1)) * backtest.metrics.maxDrawdownPct,
        1,
      ),
      deltaExpectancyPct: round((ratio - 1) * 100, 1),
      status,
    };
  });

  const robustnessScore = robustnessScoreFromTrades(backtest.trades);
  const band = robustnessBand(robustnessScore);

  const weakest = [...results]
    .sort((a, b) => a.deltaExpectancyPct - b.deltaExpectancyPct)
    .slice(0, 2);
  const failing = results.filter((r) => r.status === "fail");

  // Counted from the results rather than written as a word. The list grew from eight to
  // ten and this sentence still said "eight" until it was derived — a summary that
  // miscounts the table directly beneath it is worse than one that says less.
  const summary =
    `Across ${results.length} adverse scenarios the edge retains roughly ${robustnessScore}% of its baseline expectancy ` +
    `(${baseline.expectancy.toFixed(2)}R per trade), which places it in the ${band.toLowerCase()} band. ` +
    `The strategy is most sensitive to ${weakest.map((w) => w.scenario.name.toLowerCase()).join(" and ")}` +
    (failing.length
      ? `, and it fails outright under ${failing.map((f) => f.scenario.name.toLowerCase()).join(", ")}. Treat those as live-trading risks, not simulation artefacts.`
      : `, but no scenario breaks it entirely — costs and execution slippage are absorbed rather than fatal.`);

  return {
    backtestId: backtest.id,
    strategyName: backtest.strategyName,
    strategyVersion: backtest.strategyVersion,
    runAt: new Date().toISOString(),
    baseline: {
      trades: baseline.trades,
      winRate: baseline.winRate,
      expectancy: baseline.expectancy,
      profitFactor: baseline.profitFactor,
      netReturnPct: backtest.metrics.netReturnPct,
      maxDrawdownPct: backtest.metrics.maxDrawdownPct,
    },
    results,
    robustnessScore,
    band,
    summary,
    disclaimer: "Historical simulation only. Past performance does not guarantee future results.",
  };
}

/* ------------------------------------------------------------------ */
/* 2. Strategy DNA                                                      */
/* ------------------------------------------------------------------ */

const weekdays = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function groupNetR<T extends string | number>(
  trades: BacktestTrade[],
  key: (t: BacktestTrade) => T,
) {
  const map = new Map<T, { netR: number; trades: number; wins: number }>();
  for (const t of trades) {
    const k = key(t);
    const bucket = map.get(k) ?? { netR: 0, trades: 0, wins: 0 };
    bucket.netR += t.rMultiple;
    bucket.trades += 1;
    if (t.rMultiple > 0) bucket.wins += 1;
    map.set(k, bucket);
  }
  return [...map.entries()].map(([label, v]) => ({
    label,
    netR: round(v.netR, 2),
    trades: v.trades,
    winRate: round((v.wins / v.trades) * 100, 1),
  }));
}

/**
 * Buckets trades by how far price actually travelled between entry and exit,
 * as a fraction of the entry price, split at the sample's own terciles.
 *
 * This replaced a split on `hash01(trade.id)`. That version was deterministic
 * and stable, which is what the old comment claimed for it — but the bucket a
 * trade landed in was decided by the characters in its uuid, so the three rows
 * on the DNA page were a random partition of the sample labelled "High
 * volatility", "Trending" and "Ranging". They described nothing.
 *
 * Realised range is the only volatility signal a trade record actually carries.
 * It is a measure of the move that happened on that trade, not of market
 * conditions at the time — a stop-out in a fast market and a stop-out in a quiet
 * one look the same here. The labels say "range" rather than naming a regime for
 * that reason, and the page keeps its disclaimer.
 *
 * @returns a bucketing function, or a single-bucket one when the sample is too
 *   uniform (or too small) for terciles to separate anything.
 */
function rangeBucketOf(trades: BacktestTrade[]): (trade: BacktestTrade) => string {
  const moveOf = (t: BacktestTrade) =>
    t.entry === 0 ? 0 : Math.abs(t.exit - t.entry) / Math.abs(t.entry);

  const ascending = trades.map(moveOf).sort((a, b) => a - b);
  const lower = quantile(ascending, 1 / 3);
  const upper = quantile(ascending, 2 / 3);

  if (lower === upper) return () => "All trades";
  return (trade) => {
    const move = moveOf(trade);
    return move >= upper ? "Wide range" : move >= lower ? "Normal range" : "Tight range";
  };
}

export function buildDNAProfile(
  strategyName: string,
  timeframe: string,
  backtests: Backtest[],
): StrategyDNAProfile {
  const trades = backtests.flatMap((b) => b.trades);
  const stats = statsFromR(trades.map((t) => t.rMultiple));

  const bySession = groupNetR(trades, (t) => t.session as Session).sort((a, b) => b.netR - a.netR);
  const byHour = groupNetR(trades, (t) => new Date(t.date).getUTCHours()).sort(
    (a, b) => a.label - b.label,
  );
  const byDay = groupNetR(trades, (t) => weekdays[new Date(t.date).getUTCDay()]!);
  const byMonth = groupNetR(trades, (t) => months[new Date(t.date).getUTCMonth()]!);

  const bestHour = [...byHour].sort((a, b) => b.netR - a.netR)[0];
  const bestDay = [...byDay].sort((a, b) => b.netR - a.netR)[0];
  const bestMonth = [...byMonth].sort((a, b) => b.netR - a.netR)[0];
  const bestSession = bySession[0];

  // Deterministic split by the size of the move each trade actually travelled.
  const market = groupNetR(trades, rangeBucketOf(trades))
    .map((r) => ({
      regime: String(r.label),
      trades: r.trades,
      winRate: r.winRate,
      netR: r.netR,
      expectancy: round(r.netR / r.trades, 3),
    }))
    .sort((a, b) => b.expectancy - a.expectancy);

  // Risk DNA
  let streak = 0;
  let longestLosing = 0;
  let recoveryTrades = 0;
  let worstEquity = 0;
  let equity = 0;
  let peak = 0;
  let sinceTrough = 0;
  for (const t of trades) {
    equity += t.rMultiple;
    peak = Math.max(peak, equity);
    if (equity - peak < worstEquity) {
      worstEquity = equity - peak;
      sinceTrough = 0;
    } else {
      sinceTrough += 1;
      if (equity >= peak) recoveryTrades = Math.max(recoveryTrades, sinceTrough);
    }
    if (t.rMultiple < 0) {
      streak += 1;
      longestLosing = Math.max(longestLosing, streak);
    } else {
      streak = 0;
    }
  }

  const execution = [
    { id: "late-entry", label: "Entry one candle late" },
    { id: "slippage-x2", label: "Slippage doubled" },
    { id: "target-1-5r", label: "Exit at fixed 1.5R" },
  ].map((item) => {
    const stressed = statsFromR(transform(item.id, trades));
    const delta =
      stats.expectancy === 0 ? 0 : round((stressed.expectancy / stats.expectancy - 1) * 100, 1);
    return {
      label: item.label,
      expectancy: stressed.expectancy,
      deltaPct: delta,
      sensitivity:
        delta <= -30 ? ("high" as const) : delta <= -12 ? ("medium" as const) : ("low" as const),
    };
  });

  const topRegime = market[0];
  const narrative =
    `Your strategy is ${topRegime && topRegime.regime !== "All trades" ? `at its best on ${topRegime.regime.toLowerCase()} moves` : "consistent across the range sizes in this sample"} — ` +
    `a ${bestSession ? `${bestSession.label}-session` : "all-session"} ${timeframe} strategy that makes most of its money ` +
    `in a narrow window: ${bestHour ? `the ${String(bestHour.label).padStart(2, "0")}:00 UTC hour` : "the opening hours"} ` +
    `on ${bestDay ? bestDay.label : "midweek"}s, with ${bestMonth ? bestMonth.label : "no single month"} the strongest month of the sample. ` +
    `It wins ${stats.winRate.toFixed(1)}% of the time at ${stats.expectancy.toFixed(2)}R per trade, so the edge is ` +
    `${stats.expectancy >= 0.25 ? "genuine but thin enough that costs matter" : "fragile and highly cost-sensitive"}. ` +
    `Risk behaviour is defined by a ${Math.abs(stats.maxDrawdownR).toFixed(1)}R worst drawdown and a ${longestLosing}-trade losing streak — ` +
    `survivable at the configured risk, punishing if you size up after losses. ` +
    `Execution is ${execution.some((e) => e.sensitivity === "high") ? "the weak link: it degrades sharply when fills are late or exits are cut short" : "reasonably forgiving, holding up under late fills and doubled slippage"}.`;

  return {
    strategyName,
    performance: {
      trades: stats.trades,
      winRate: stats.winRate,
      expectancy: stats.expectancy,
      profitFactor: stats.profitFactor,
      avgR: stats.expectancy,
    },
    timing: {
      bestSession: (bestSession?.label as Session) ?? "London",
      bestHour: Number(bestHour?.label ?? 8),
      bestDay: String(bestDay?.label ?? "Tue"),
      bestMonth: String(bestMonth?.label ?? "Mar"),
      sessions: bySession.map((s) => ({
        session: s.label as Session,
        netR: s.netR,
        winRate: s.winRate,
        trades: s.trades,
      })),
      hours: byHour.map((h) => ({ hour: Number(h.label), netR: h.netR, trades: h.trades })),
      days: byDay.map((d) => ({ day: String(d.label), netR: d.netR, trades: d.trades })),
      months: byMonth.map((m) => ({ month: String(m.label), netR: m.netR, trades: m.trades })),
    },
    market,
    risk: {
      maxDrawdownR: stats.maxDrawdownR,
      maxDrawdownPct: backtests[0]?.metrics.maxDrawdownPct ?? 0,
      longestLosingStreak: longestLosing,
      recoveryTrades: recoveryTrades || Math.max(3, longestLosing * 2),
      avgLossR: round(
        (() => {
          const losses = trades.map((t) => t.rMultiple).filter((r) => r < 0);
          return losses.length ? sum(losses) / losses.length : 0;
        })(),
        2,
      ),
    },
    execution,
    narrative,
  };
}

/**
 * The short qualitative DNA summary shown on the strategy detail page.
 *
 * Every bullet is a sentence built around a measured number, and the numbers all
 * come from this strategy's own backtested trades. What this replaces was a
 * single hand-written profile in the mock catalogue keyed by one slug, with a
 * fallback that returned it for every other id — so every strategy in the app,
 * whatever it traded, was described as a London M15 liquidity sweep with a 68.2%
 * win rate and sensitivity to "the FVG mitigation threshold".
 *
 * @returns undefined when no run has any trades in it. The page has a proper
 *   empty state for that ("Strategy DNA is generated after the first completed
 *   backtest"), which is the truthful answer before there is anything to measure.
 */
export function buildStrategyDNA(
  strategy: { name: string; timeframe: Timeframe },
  backtests: Backtest[],
): StrategyDNA | undefined {
  const runs = backtests.filter((run) => run.trades.length);
  if (!runs.length) return undefined;

  const trades = runs.flatMap((run) => run.trades);
  const stats = statsFromR(trades.map((trade) => trade.rMultiple));
  const profile = buildDNAProfile(strategy.name, strategy.timeframe, runs);
  const robustnessScore = robustnessScoreFromTrades(trades);

  // "Best" among the timeframes actually tested — not a claim about untested
  // ones. A strategy run on a single timeframe reports that timeframe, because
  // it is both the best and the only measurement available.
  const bestTimeframe =
    [...groupBy(runs, (run) => run.timeframe).entries()]
      .map(([timeframe, group]) => ({
        timeframe,
        expectancy: statsFromR(group.flatMap((run) => run.trades).map((t) => t.rMultiple))
          .expectancy,
      }))
      .sort((a, b) => b.expectancy - a.expectancy)[0]?.timeframe ?? strategy.timeframe;

  // Consistency is the share of calendar months that finished non-negative.
  // Grouped by year-month rather than by month name, so March 2024 and March 2025
  // are two observations instead of one.
  const monthlyNetR = [...groupBy(trades, (trade) => trade.date.slice(0, 7)).values()].map(
    (group) => sum(group.map((trade) => trade.rMultiple)),
  );
  const consistencyScore = monthlyNetR.length
    ? Math.round((monthlyNetR.filter((netR) => netR >= 0).length / monthlyNetR.length) * 100)
    : 0;

  const sessions = profile.timing.sessions;
  const bestSession = sessions[0];
  const worstSession = sessions.length > 1 ? sessions[sessions.length - 1] : undefined;

  const ranges = profile.market;
  const split = ranges.length > 1;
  const bestRange = split ? ranges[0] : undefined;
  const worstRange = split ? ranges[ranges.length - 1] : undefined;

  const weakestExecution = [...profile.execution].sort((a, b) => a.deltaPct - b.deltaPct)[0];

  const timestamps = trades.map((trade) => new Date(trade.date).getTime()).sort((a, b) => a - b);
  const spanDays =
    timestamps.length > 1 ? (timestamps[timestamps.length - 1]! - timestamps[0]!) / MS_PER_DAY : 0;
  const weeks = spanDays / 7;

  const strengths = [
    stats.expectancy > 0
      ? `${stats.expectancy.toFixed(2)}R expectancy per trade at a ${ratio(stats.profitFactor)} profit factor`
      : null,
    stats.winRate >= 50
      ? `Wins ${stats.winRate.toFixed(1)}% of ${stats.trades} backtested trades`
      : null,
    bestSession && bestSession.netR > 0
      ? `Strongest in the ${bestSession.session} session: ${rSuffix(bestSession.netR)} across ${bestSession.trades} trades`
      : null,
    robustnessScore >= 70
      ? `Keeps ${robustnessScore}% of its expectancy across ${stressScenarios.length} adverse scenarios`
      : null,
    monthlyNetR.length >= 3 && consistencyScore >= 60
      ? `${consistencyScore}% of the ${monthlyNetR.length} months in the sample finished positive`
      : null,
  ].filter((line): line is string => line !== null);

  const weaknesses = [
    stats.expectancy <= 0
      ? `Expectancy is ${stats.expectancy.toFixed(2)}R per trade — the sample has no edge in it yet`
      : null,
    stats.winRate < 50
      ? `Loses more often than it wins (${stats.winRate.toFixed(1)}% win rate), so it depends on the size of its winners`
      : null,
    worstSession && worstSession.netR < 0
      ? `Loses money in the ${worstSession.session} session: ${rSuffix(worstSession.netR)} across ${worstSession.trades} trades`
      : null,
    robustnessScore < 70
      ? `Retains only ${robustnessScore}% of its expectancy under adverse scenarios (${robustnessBand(robustnessScore).toLowerCase()})`
      : null,
    `Worst drawdown of ${Math.abs(stats.maxDrawdownR).toFixed(1)}R with a ${profile.risk.longestLosingStreak}-trade losing streak`,
    weakestExecution && weakestExecution.sensitivity !== "low"
      ? `${weakestExecution.sensitivity === "high" ? "Highly" : "Moderately"} sensitive to execution: "${weakestExecution.label}" costs ${Math.abs(weakestExecution.deltaPct).toFixed(0)}% of expectancy`
      : null,
    monthlyNetR.length >= 3 && consistencyScore < 60
      ? `Only ${consistencyScore}% of the ${monthlyNetR.length} months in the sample finished positive`
      : null,
  ].filter((line): line is string => line !== null);

  const bestConditions = [
    bestRange
      ? `${bestRange.regime} moves: ${bestRange.expectancy.toFixed(2)}R over ${bestRange.trades} trades`
      : null,
    `${String(profile.timing.bestHour).padStart(2, "0")}:00 UTC on ${profile.timing.bestDay}s`,
    `${profile.timing.bestMonth} was the strongest month of the sample`,
    bestSession
      ? `${bestSession.session} session, ${bestSession.winRate.toFixed(1)}% win rate`
      : null,
  ].filter((line): line is string => line !== null);

  const worstConditions = [
    worstRange
      ? `${worstRange.regime} moves: ${worstRange.expectancy.toFixed(2)}R over ${worstRange.trades} trades`
      : null,
    worstSession
      ? `${worstSession.session} session, ${worstSession.winRate.toFixed(1)}% win rate`
      : null,
    weakestExecution && weakestExecution.deltaPct < 0
      ? `${weakestExecution.label} — ${weakestExecution.deltaPct.toFixed(0)}% expectancy`
      : null,
  ].filter((line): line is string => line !== null);

  return {
    // Both lists feed panels that render nothing when empty, so each falls back to
    // a statement of fact rather than a blank column.
    strengths: strengths.length
      ? strengths
      : [`${stats.trades} trades backtested — nothing in this sample stands out as a strength yet`],
    weaknesses: weaknesses.length
      ? weaknesses
      : ["Nothing stands out as a weakness in this sample"],
    bestConditions,
    worstConditions: worstConditions.length
      ? worstConditions
      : ["No condition in this sample stands out as a losing one"],
    bestSession: profile.timing.bestSession,
    bestTimeframe,
    consistencyScore,
    robustnessScore,
    volatilityFit:
      bestRange && worstRange
        ? `Best on ${bestRange.regime.toLowerCase()} moves (${bestRange.expectancy.toFixed(2)}R), weakest on ${worstRange.regime.toLowerCase()} ones (${worstRange.expectancy.toFixed(2)}R). Measured from realised range per trade.`
        : "Trades in this sample are too uniform in size to separate wide-range from tight-range conditions.",
    tradeFrequency:
      weeks >= 2
        ? `${(trades.length / weeks).toFixed(1)} per week (${trades.length} trades over ${Math.round(weeks)} weeks)`
        : `${trades.length} trades — too short a window to state a weekly rate`,
  };
}

/* ------------------------------------------------------------------ */
/* 3. Adherence                                                         */
/* ------------------------------------------------------------------ */
/**
 * Which part of the plan a rule belongs to, by what the rule says.
 *
 * First match wins, so the order is load-bearing in two places:
 *
 *   - risk before exit, so "Respected the stop loss" is scored as risk rather
 *     than as an exit deviation.
 *   - exit before condition, so "breakeven" is an exit rule while "breaks above"
 *     is an entry condition. Both contain "break".
 *
 * "%" used to be in the risk pattern, which quietly filed "Relative volume above
 * 120%" — an entry condition — under risk, and then described it as position
 * sizing above plan. Percent signs appear all over indicator thresholds, so the
 * character carries no information about category and is gone.
 */
const ruleCategories: { match: RegExp; category: AdherenceCategory; type: string }[] = [
  {
    match: /session|window|time of day|hours?\b/i,
    category: "session",
    type: "Traded outside the session window",
  },
  {
    match: /risk|size|sizing|lot|stop loss|daily loss|exposure/i,
    category: "risk",
    type: "Risk or position size above plan",
  },
  {
    match: /stop|exit|target|trail|partial|take profit|breakeven|scale/i,
    category: "exit",
    type: "Exit deviated from plan",
  },
  {
    match: /confirm|structure|sweep|candle|close|volume|rsi|break|cross|above|below|mss/i,
    category: "condition",
    type: "Entry condition not met",
  },
];

/** Rules that match nothing are entry rules — "Traded the planned setup" and the like. */
function categoriseRule(rule: string): AdherenceCategory {
  return ruleCategories.find((entry) => entry.match.test(rule))?.category ?? "entry";
}

function typeForRule(rule: string): string {
  return (
    ruleCategories.find((entry) => entry.match.test(rule))?.type ?? "Planned setup not followed"
  );
}

/**
 * The smallest cohort on each side of a comparison before its average is quoted.
 *
 * Three is not a claim of statistical significance. It is the point below which
 * printing a difference of means would be worse than printing nothing.
 */
const MIN_COHORT = 3;

/**
 * What breaking one specific rule has actually cost, in R, across the journal.
 *
 * Measured, not modelled: the mean R of trades where this exact rule was broken,
 * minus the mean R of trades where it was followed. Negative means breaking it
 * went with worse outcomes.
 *
 * The number this replaces was `-(0.2 + hash01(entryId + rule) * 0.8)` — a
 * plausible-looking figure between -0.2R and -1.0R derived from the text of the
 * rule and the trade's uuid. It was then summed on the Analytics page as "Cost of
 * deviations" and ranked as "average R cost", which made an arbitrary constant
 * look like the most concrete finding on the screen.
 *
 * @returns 0 when either cohort is smaller than MIN_COHORT — an unknown cost, not
 *   a zero one. Callers say which it is.
 */
function measuredRCost(rule: string, history: JournalEntry[]): number {
  const withRule = (followed: boolean) =>
    history
      .filter((entry) =>
        entry.rulesFollowed.some((r) => r.rule === rule && r.followed === followed),
      )
      .map((entry) => entry.rMultiple);

  const followedR = withRule(true);
  const brokenR = withRule(false);
  if (followedR.length < MIN_COHORT || brokenR.length < MIN_COHORT) return 0;
  return round(mean(brokenR) - mean(followedR));
}

/**
 * Scores one trade against its own rule checklist.
 *
 * @param history every logged entry, used only to price the violations. Pass the
 *   whole journal — this trade included, since it is part of the record too.
 */
export function buildAdherence(entry: JournalEntry, history: JournalEntry[] = []): TradeAdherence {
  const broken = entry.rulesFollowed.filter((rule) => !rule.followed);

  const violations = broken.map((rule, index) => ({
    id: `${entry.id}-v${index}`,
    category: categoriseRule(rule.rule),
    type: typeForRule(rule.rule),
    rule: rule.rule,
    // States the fact and nothing more. The previous text invented a specific
    // number for every category — "Entered 43 minutes outside the London session
    // window", "Risked 1.20% against a planned 0.84% cap" — none of which was
    // recorded anywhere. The journal knows *that* a rule was broken, because the
    // trader ticked a box; it does not know by how much.
    explanation: `Marked as not followed when this trade was logged. The journal records that the rule was broken, not by how much — add the detail in the trade notes if it matters.`,
    rCost: measuredRCost(rule.rule, history),
  }));

  /**
   * Share of this category's rules that were followed, or null when the plan has
   * no rules in that category.
   *
   * null rather than 100: a checklist with no exit rule has not demonstrated
   * perfect exit discipline, and the old version returned
   * `min(100, adherenceScore + hash01(...) * 6)` for every untouched category —
   * five separate scores, each nudged by up to 6 points in a direction decided by
   * the trade's uuid.
   */
  const scoreFor = (category: AdherenceCategory): number | null => {
    const rules = entry.rulesFollowed.filter((rule) => categoriseRule(rule.rule) === category);
    if (!rules.length) return null;
    return Math.round((rules.filter((rule) => rule.followed).length / rules.length) * 100);
  };

  const priced = violations.filter((violation) => violation.rCost !== 0);
  const cost = sum(priced.map((violation) => violation.rCost));

  const explanation = violations.length
    ? `${violations.length === 1 ? "One rule was broken" : `${violations.length} rules were broken`} on this trade: ` +
      `${violations.map((violation) => violation.rule).join("; ")}. ` +
      (priced.length
        ? `Across your journal, trades that broke ${priced.length === 1 ? "that rule" : "those rules"} have averaged ` +
          `${cost < 0 ? `${Math.abs(cost).toFixed(2)}R worse` : `${cost.toFixed(2)}R better`} than trades that kept ${priced.length === 1 ? "it" : "them"}.`
        : `There are not yet enough trades on both sides of ${violations.length === 1 ? "this rule" : "these rules"} to say what breaking ${violations.length === 1 ? "it" : "them"} has cost you.`)
    : `Every rule on the checklist was followed. The score above is that checklist, not a judgement of the trade — a losing trade can be a perfectly executed one.`;

  return {
    entryId: entry.id,
    overallScore: entry.adherenceScore,
    entryScore: scoreFor("entry"),
    riskScore: scoreFor("risk"),
    exitScore: scoreFor("exit"),
    sessionScore: scoreFor("session"),
    conditionScore: scoreFor("condition"),
    violations,
    aiExplanation: explanation,
  };
}

export function buildAdherenceTrend(entries: JournalEntry[]): AdherenceTrendPoint[] {
  return (
    [...entries]
      // A trade with no rule checklist has no adherence score to plot. Its stored score
      // is 0, which is the honest value for "not recorded" but reads on a line chart as
      // a session of total indiscipline — and a CSV import can add hundreds of them at
      // once, dragging the whole trend to the floor. Excluded rather than defaulted to
      // 100 for the same reason `scoreFor` returns null: a trade with no plan has not
      // demonstrated perfect adherence either.
      .filter((e) => e.rulesFollowed.length > 0)
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
      .map((e) => ({
        date: e.date,
        score: e.adherenceScore,
        rMultiple: e.rMultiple,
        instrument: e.instrument,
      }))
  );
}

export function buildViolationSummary(entries: JournalEntry[]): ViolationSummary[] {
  const map = new Map<string, { count: number; rCost: number; category: AdherenceCategory }>();
  for (const entry of entries) {
    for (const violation of buildAdherence(entry, entries).violations) {
      const bucket = map.get(violation.type) ?? {
        count: 0,
        rCost: 0,
        category: violation.category,
      };
      bucket.count += 1;
      bucket.rCost += violation.rCost;
      map.set(violation.type, bucket);
    }
  }
  return [...map.entries()]
    .map(([type, v]) => ({
      type,
      category: v.category,
      count: v.count,
      avgRCost: round(v.rCost / v.count, 2),
      totalRCost: round(v.rCost, 2),
    }))
    .sort((a, b) => b.count - a.count);
}

/* ------------------------------------------------------------------ */
/* 4. Dashboard and analytics, derived from the journal                 */
/* ------------------------------------------------------------------ */

/**
 * Everything below is computed from logged trades. The dashboard and analytics
 * pages used to read two fixed objects (mockDashboard, mockAnalytics) whose
 * numbers had no relationship to anything the signed-in user had done — a fresh
 * account was shown a $124,592 balance and 142 trades.
 *
 * Where a figure genuinely cannot be derived from a trade record, it is not
 * derived: account equity needs a starting balance (profiles.starting_equity,
 * added in migration 0004) and percentage returns are anchored on that same
 * number so the two always agree.
 */

/**
 * Session boundaries in UTC, upper bound exclusive.
 *
 * These are approximate by nature — the real sessions overlap and shift with
 * daylight saving. They are only used to label "what is open right now" on the
 * dashboard; the per-trade `session` field is whatever the trader selected when
 * logging, and is never overwritten by this.
 */
const sessionBands: { session: Session; until: number }[] = [
  { session: "Asia", until: 7 },
  { session: "London", until: 12 },
  { session: "New York", until: 21 },
  { session: "Sydney", until: 24 },
];

export function sessionForHour(utcHour: number): Session {
  return sessionBands.find((band) => utcHour < band.until)?.session ?? "Sydney";
}

const ascendingByDate = (entries: JournalEntry[]) =>
  [...entries].sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

/** Longest run of consecutive trades satisfying `hit`. Assumes chronological order. */
function longestStreak(entries: JournalEntry[], hit: (entry: JournalEntry) => boolean): number {
  let best = 0;
  let run = 0;
  for (const entry of entries) {
    run = hit(entry) ? run + 1 : 0;
    best = Math.max(best, run);
  }
  return best;
}

/** How far price travelled between entry and exit, as a fraction of the entry price. */
const moveFraction = (entry: number, exit: number) =>
  entry === 0 ? 0 : Math.abs(exit - entry) / Math.abs(entry);

/**
 * Cumulative account equity, one point per logged trade.
 *
 * Anchored on the starting balance from Settings, because currency P&L alone has
 * no denominator: "+$4,120" describes a different account at $10k than at $500k,
 * and drawdown as a percentage cannot be expressed without it.
 */
export function buildEquityCurve(entries: JournalEntry[], startingEquity: number): EquityPoint[] {
  let equity = startingEquity;
  let peak = startingEquity;
  return ascendingByDate(entries).map((entry, index) => {
    equity += entry.pnl;
    peak = Math.max(peak, equity);
    return {
      index,
      date: entry.date.slice(0, 10),
      equity: round(equity),
      drawdownPct: peak <= 0 ? 0 : round(((equity - peak) / peak) * 100),
    };
  });
}

function groupBy<T, K>(items: T[], key: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = map.get(k);
    if (bucket) bucket.push(item);
    else map.set(k, [item]);
  }
  return map;
}

interface PnlStats {
  trades: number;
  winRate: number;
  netPnl: number;
  netR: number;
}

function pnlStats(entries: JournalEntry[]): PnlStats {
  const wins = entries.filter((entry) => entry.outcome === "win").length;
  return {
    trades: entries.length,
    winRate: entries.length ? round((wins / entries.length) * 100, 1) : 0,
    netPnl: round(sum(entries.map((entry) => entry.pnl))),
    netR: round(sum(entries.map((entry) => entry.rMultiple))),
  };
}

/**
 * The single read shown in the "Forta AI insight" panel.
 *
 * Not a model call — a comparison. It finds the session with the best win rate
 * against the rest of the journal and reports the gap, or says there is not
 * enough history to have found anything. The panel is labelled as AI insight and
 * that overstates what this is; the honest fix is to route it through a real
 * model (see aiService), and until then it should at least be true.
 */
function insightFrom(entries: JournalEntry[]): DashboardSnapshot["aiInsight"] {
  const bySession = [...groupBy(entries, (entry) => entry.session).entries()]
    .map(([session, group]) => ({ session, ...pnlStats(group) }))
    .filter((row) => row.trades >= MIN_COHORT)
    .sort((a, b) => b.winRate - a.winRate);

  const best = bySession[0];
  const worst = bySession[bySession.length - 1];

  if (!best || !worst || best.session === worst.session) {
    return {
      headline: entries.length
        ? "Not enough history to compare sessions yet"
        : "Log your first trade",
      body: entries.length
        ? `You have ${entries.length} logged ${entries.length === 1 ? "trade" : "trades"}. Once at least two sessions have ${MIN_COHORT} trades each, this panel compares them and tells you where your edge actually sits.`
        : "Everything on this page is computed from your own logged trades. Log one and the numbers start filling in — nothing here is sample data.",
      metrics: [{ label: "Logged trades", value: String(entries.length) }],
    };
  }

  return {
    headline: `${best.session} is outperforming ${worst.session}`,
    body:
      `Your ${best.session} trades win ${(best.winRate - worst.winRate).toFixed(1)} percentage points more often than your ${worst.session} trades ` +
      `(${best.trades} vs ${worst.trades} trades logged), at ${rSuffix(best.netR)} against ${rSuffix(worst.netR)}. ` +
      `That is an observation about your record, not a recommendation — check the trade count before acting on it.`,
    metrics: [
      { label: `${best.session} WR`, value: `${best.winRate.toFixed(1)}%` },
      { label: `${worst.session} WR`, value: `${worst.winRate.toFixed(1)}%` },
    ],
  };
}

const rSuffix = (value: number) => `${value >= 0 ? "+" : ""}${value.toFixed(2)}R`;

/**
 * The Command Center, from logged trades.
 *
 * @param strategies used only to resolve names and ids for "Top strategies".
 *   Trades whose strategy has since been deleted are excluded from that panel —
 *   every row there is a link, and a link to a deleted strategy is worse than
 *   one fewer row. They still count everywhere else, because they happened.
 * @param startingEquity profiles.starting_equity — the denominator for equity
 *   and drawdown.
 * @param now injected so the 30-day window is testable.
 */
export function buildDashboard(
  entries: JournalEntry[],
  strategies: Strategy[],
  startingEquity: number,
  now: Date = new Date(),
): DashboardSnapshot {
  const ordered = ascendingByDate(entries);
  const equityCurve = buildEquityCurve(ordered, startingEquity);

  const wins = ordered.filter((entry) => entry.pnl > 0);
  const losses = ordered.filter((entry) => entry.pnl < 0);
  const grossWin = sum(wins.map((entry) => entry.pnl));
  const grossLoss = Math.abs(sum(losses.map((entry) => entry.pnl)));

  const since = now.getTime() - 30 * MS_PER_DAY;
  const last30 = ordered.filter((entry) => new Date(entry.date).getTime() >= since);

  const accountEquity = round(startingEquity + sum(ordered.map((entry) => entry.pnl)));
  const stats = pnlStats(ordered);

  const byStrategy = [...groupBy(ordered, (entry) => entry.strategyId).entries()]
    .flatMap(([strategyId, group]) => {
      const strategy = strategies.find((candidate) => candidate.id === strategyId);
      if (!strategy) return [];
      const grouped = pnlStats(group);
      return [
        {
          id: strategy.id,
          name: strategy.name,
          trades: grouped.trades,
          winRate: grouped.winRate,
          netPnl: grouped.netPnl,
        },
      ];
    })
    .sort((a, b) => b.netPnl - a.netPnl);

  return {
    accountEquity,
    netPnl: round(sum(last30.map((entry) => entry.pnl))),
    winRate: stats.winRate,
    /*
     * Profit factor: gross win over gross loss, and therefore dimensionless.
     *
     * With no losses the denominator is zero and the factor is genuinely unbounded, so
     * that is what is returned. This used to return `round(grossWin)` — the gross win in
     * account currency — through a field every consumer renders as a ratio. That is a
     * units error rather than a rounding one: a £4,200 winning streak with no losses
     * surfaced as "profit factor 4200", a number that looks plausible and is meaningless.
     * `ratio()` in lib/format renders a non-finite input as `∞`, which is the honest
     * symbol for an unbounded factor.
     *
     * An empty journal is not infinity either — it is no data — so a record with neither
     * wins nor losses returns NaN, which `ratio()` renders as an em dash. Without this
     * branch a brand-new account would claim an infinite edge over zero trades.
     *
     * SAFE TO RETURN A NON-FINITE HERE, checked rather than assumed:
     *  - Not persisted. analyticsService.dashboard() calls buildDashboard on every read
     *    and returns it straight to the component; nothing writes a DashboardSnapshot to
     *    the database or over the wire, so there is no JSON.stringify boundary to turn
     *    Infinity into null. (BacktestMetrics.profitFactor *is* persisted, and that path
     *    is deliberately left alone — see metrics.ts, which clamps to MAX_RATIO = 100.)
     *  - No consumer does arithmetic on this field. The two readers of the dashboard
     *    snapshot's profit factor both format it: the route below and coachService, which
     *    builds a display string. comparisonService.score() does `Math.min(pf, 5)` but
     *    reads Backtest.metrics, not this snapshot, so it never sees this value.
     */
    profitFactor:
      grossLoss === 0
        ? grossWin > 0
          ? Number.POSITIVE_INFINITY
          : Number.NaN
        : round(grossWin / grossLoss),
    avgR: round(mean(ordered.map((entry) => entry.rMultiple))),
    maxDrawdownPct: equityCurve.length
      ? round(Math.min(...equityCurve.map((point) => point.drawdownPct)))
      : 0,
    equityChangePct:
      startingEquity <= 0 ? 0 : round(((accountEquity - startingEquity) / startingEquity) * 100),
    equityCurve,
    performanceStats: {
      avgWin: round(mean(wins.map((entry) => entry.pnl))),
      avgLoss: round(mean(losses.map((entry) => entry.pnl))),
      longestWinStreak: longestStreak(ordered, (entry) => entry.outcome === "win"),
      longestLossStreak: longestStreak(ordered, (entry) => entry.outcome === "loss"),
      totalTrades: ordered.length,
    },
    topStrategies: byStrategy.slice(0, 5),
    aiInsight: insightFrom(ordered),
    activeSession: sessionForHour(now.getUTCHours()),
  };
}

/** Monday first — the trading week, not the calendar week. */
const heatmapDayOrder = (utcDay: number) => (utcDay + 6) % 7;

/**
 * Analytics, from logged trades.
 *
 * The heatmap emits only the weekday/hour pairs that have trades in them. The
 * page builds both axes from the distinct values it receives, so this keeps the
 * grid to the hours actually traded instead of 24 mostly-empty columns — which
 * is why the rows come out pre-sorted here rather than in the component.
 */
export function buildAnalytics(entries: JournalEntry[], startingEquity: number): AnalyticsSnapshot {
  const cells = new Map<string, { day: number; hour: number; pnl: number }>();
  for (const entry of entries) {
    const at = new Date(entry.date);
    const day = heatmapDayOrder(at.getUTCDay());
    const hour = at.getUTCHours();
    const key = `${day}-${hour}`;
    const cell = cells.get(key) ?? { day, hour, pnl: 0 };
    cell.pnl += entry.pnl;
    cells.set(key, cell);
  }

  const heatmap = [...cells.values()]
    .sort((a, b) => a.day - b.day || a.hour - b.hour)
    .map((cell) => ({
      day: weekdays[(cell.day + 1) % 7]!,
      hour: String(cell.hour).padStart(2, "0"),
      pnl: round(cell.pnl),
    }));

  const sessionPerformance = [...groupBy(entries, (entry) => entry.session).entries()]
    .map(([session, group]) => {
      const stats = pnlStats(group);
      return { session, netR: stats.netR, winRate: stats.winRate, trades: stats.trades };
    })
    .sort((a, b) => b.netR - a.netR);

  const strategyDistribution = [...groupBy(entries, (entry) => entry.strategyName).entries()]
    .map(([name, group]) => ({ name, trades: group.length }))
    .sort((a, b) => b.trades - a.trades);

  const monthly = [...groupBy(entries, (entry) => entry.date.slice(0, 7)).entries()].sort(
    ([a], [b]) => a.localeCompare(b),
  );
  const singleYear = new Set(monthly.map(([key]) => key.slice(0, 4))).size <= 1;
  const monthlyReturns = monthly.map(([key, group]) => {
    const month = months[Number(key.slice(5, 7)) - 1] ?? key;
    return {
      month: singleYear ? month : `${month} ${key.slice(2, 4)}`,
      // Share of the starting balance, so this and account equity agree. Summing
      // riskPct × R would be the other defensible choice, but it floats free of
      // the balance on the card above it.
      returnPct:
        startingEquity <= 0 ? 0 : round((sum(group.map((e) => e.pnl)) / startingEquity) * 100),
    };
  });

  return {
    heatmap,
    sessionPerformance,
    strategyDistribution,
    volatilityExpectancy: buildVolatilityExpectancy(entries),
    monthlyReturns,
  };
}

/**
 * Expectancy against how big the move was, in quintiles of the trader's own
 * sample.
 *
 * The x axis is a percentile of realised range across these trades, not an ATR
 * percentile — the panel used to be labelled ATR and no ATR was ever computed,
 * because a journal entry records an entry price and an exit price and nothing
 * about the volatility around them. Realised range is what can be measured from
 * that, and it is a property of the trade rather than of the market it was taken
 * in.
 *
 * @returns [] until there are enough trades for quintiles to hold more than one
 *   trade each — five points built from four trades would be noise drawn as a
 *   trend.
 */
function buildVolatilityExpectancy(
  entries: JournalEntry[],
): AnalyticsSnapshot["volatilityExpectancy"] {
  const BUCKETS = 5;
  if (entries.length < BUCKETS * MIN_COHORT) return [];

  const ranked = [...entries].sort(
    (a, b) => moveFraction(a.entry, a.exit) - moveFraction(b.entry, b.exit),
  );

  return Array.from({ length: BUCKETS }, (_, bucket) => {
    const from = Math.floor((ranked.length * bucket) / BUCKETS);
    const to = Math.floor((ranked.length * (bucket + 1)) / BUCKETS);
    const slice = ranked.slice(from, to);
    const lowPct = (bucket * 100) / BUCKETS;
    const highPct = ((bucket + 1) * 100) / BUCKETS;
    return {
      volatility: (lowPct + highPct) / 2,
      expectancy: round(mean(slice.map((entry) => entry.rMultiple)), 3),
      label: `${lowPct}–${highPct}th pct · ${slice.length} trades`,
    };
  });
}
