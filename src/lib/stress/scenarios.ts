/**
 * FFB-013 — stress scenarios as bounded, deterministic, versioned ENGINE RE-RUNS.
 *
 * What this replaces: the old stress test re-priced a run's stored R-multiples with
 * hand-picked multipliers (e.g. "volatility spike: losers x1.4") and folded the outcomes into
 * one weighted "robustness score" out of 100. The multipliers had no basis in the data and the
 * weights had no basis at all, so the score looked like a measurement and was not one.
 *
 * Here every scenario changes exactly ONE stated assumption and re-runs the same Quant Engine
 * on the same bars with the same saved strategy version, sizing and every other setting. The
 * output is each scenario's metrics beside the baseline's, with the difference. There is no
 * composite score and no pass/fail verdict: a reader compares like with like.
 *
 * A scenario the data cannot support (too few bars or trades to say anything) is reported as
 * unavailable with the reason, never run on too little.
 */
import type { BacktestRunResult } from "../backtest/engine";
import { replayRules, type ReplayInput } from "../backtest/replay";
import type { Candle } from "../marketData/types";
import { MIN_TRADES_FOR_RATES } from "../backtest/metricAudit";
import { storedRunSameBar } from "../backtest/sameBar";

export const STRESS_SUITE_VERSION = "st-1";
/** Each half of a split must have at least this many bars (indicator warm-up + a test). */
export const MIN_BARS_PER_HALF = 200;

export interface ScenarioDefinition {
  id: string;
  name: string;
  /** The one assumption that changes. */
  assumption: string;
  /** Why it is a fair question to ask of a backtest. */
  why: string;
  /** Exactly how it is applied. */
  how: string;
  /** What is held fixed. */
  unchanged: string;
  /** What is compared with the baseline. */
  compared: string;
  limitations: string;
}

const COMPARED =
  "Trades, net return %, expectancy (R), win rate and max drawdown, against the baseline re-run.";
const UNCHANGED_ALL =
  "Same bars, same saved strategy version, same engine, same sizing, account currency and fill model";

export const SCENARIOS: readonly ScenarioDefinition[] = Object.freeze([
  {
    id: "spread-x2",
    name: "Spread shock (x2)",
    assumption: "The round-trip spread is twice what the run used.",
    why: "Spreads widen in fast markets and at rollover; a result that only survives at the assumed spread is fragile.",
    how: "spread' = 2 x spread (the run's own value, from its cost model); the engine re-runs.",
    unchanged: `${UNCHANGED_ALL}; slippage and commission unchanged. Some signals may now be declined as uneconomic.`,
    compared: COMPARED,
    limitations:
      "A uniform doubling; real spreads vary by session and volatility, which this does not model.",
  },
  {
    id: "slippage-x2",
    name: "Slippage shock (x2)",
    assumption: "Slippage per side is twice what the run used.",
    why: "Stops and market orders often fill worse than modelled.",
    how: "slippage' = 2 x slippage (per side, applied to entry and exit fills); the engine re-runs. Unavailable when the run used zero slippage.",
    unchanged: `${UNCHANGED_ALL}; spread and commission unchanged.`,
    compared: COMPARED,
    limitations:
      "Applies the same adverse amount to every fill; it does not model slippage that grows with gap size.",
  },
  {
    id: "entry-delay-1",
    name: "Entries one bar late",
    assumption: "Every entry fills at the open of the bar after the normal fill bar.",
    why: "Live execution is rarely instant; a strategy that depends on the exact fill bar is timing-sensitive.",
    how: "Fill model variant entryDelayBars = 1; stops and targets are set from the delayed fill.",
    unchanged: `${UNCHANGED_ALL} rules other than entry timing; exits unchanged.`,
    compared: COMPARED,
    limitations: "One fixed delay; it does not model partial fills or a delay that varies.",
  },
  {
    id: "missed-signals-10",
    name: "Every 10th signal missed",
    assumption: "One signal in ten is not taken (the 10th, 20th, ... signal that reaches a fill).",
    why: "Traders miss trades; a result carried by a few trades is fragile to missing them.",
    how: "Fill model variant skipEveryNthSignal = 10. Deterministic: the same signals are skipped on every run.",
    unchanged: `${UNCHANGED_ALL}; every other signal is filled as normal.`,
    compared: COMPARED,
    limitations: "Which trades are missed is fixed by position, not chosen adversely or at random.",
  },
  {
    id: "first-half",
    name: "First half of the data only",
    assumption: "The run covers only the earlier half of the bars.",
    why: "A result that comes from one sub-period is less likely to describe the rules than the period.",
    how: `The bars are split at the midpoint; the engine re-runs on the first half (each half needs ≥ ${MIN_BARS_PER_HALF} bars).`,
    unchanged: `${UNCHANGED_ALL}; only the window changes, so annualised figures are over the half.`,
    compared: COMPARED,
    limitations:
      "Two halves is a coarse split; it is not a walk-forward test and nothing is re-optimised.",
  },
  {
    id: "second-half",
    name: "Second half of the data only",
    assumption: "The run covers only the later half of the bars.",
    why: "As above: a result should not depend on one sub-period.",
    how: `The bars are split at the midpoint; the engine re-runs on the second half (each half needs ≥ ${MIN_BARS_PER_HALF} bars).`,
    unchanged: `${UNCHANGED_ALL}; indicators warm up again at the start of the half.`,
    compared: COMPARED,
    limitations: "Indicator warm-up at the split removes some early signals of the half.",
  },
]);

export interface ScenarioMetrics {
  trades: number;
  netReturnPct: number;
  expectancyR: number;
  winRatePct: number;
  maxDrawdownPct: number;
  /**
   * Trades the stop-first same-bar rule decided (exit `stop-same-bar-as-target`), disclosed per
   * scenario because a cost or timing shock can move trades onto or off such bars (decision A + E).
   */
  sameBarStops: number;
}

export type ScenarioOutcome =
  | {
      id: string;
      status: "ran";
      metrics: ScenarioMetrics;
      delta: ScenarioMetrics;
      notes: string[];
    }
  | { id: string; status: "unavailable"; reason: string };

export interface StressSuiteResult {
  version: string;
  engineVersion: string;
  baseline: ScenarioMetrics;
  /** The baseline re-run reproduced the stored result exactly (same metrics). */
  baselineMatchesStored: boolean | null;
  /** Fewer baseline trades than the metric audit's minimum: every comparison is low-sample. */
  lowSample: boolean;
  outcomes: ScenarioOutcome[];
}

const pick = (r: BacktestRunResult): ScenarioMetrics => ({
  trades: r.metrics.totalTrades,
  netReturnPct: r.metrics.netReturnPct,
  expectancyR: r.metrics.expectancy,
  winRatePct: r.metrics.winRate,
  maxDrawdownPct: r.metrics.maxDrawdownPct,
  // The engine records every trade's exit reason in diagnostics.tradeDetails.
  sameBarStops: storedRunSameBar(r).affected,
});
const diff = (a: ScenarioMetrics, b: ScenarioMetrics): ScenarioMetrics => {
  const r = (x: number) => Math.round(x * 100) / 100;
  return {
    trades: a.trades - b.trades,
    netReturnPct: r(a.netReturnPct - b.netReturnPct),
    expectancyR: r(a.expectancyR - b.expectancyR),
    winRatePct: r(a.winRatePct - b.winRatePct),
    maxDrawdownPct: r(a.maxDrawdownPct - b.maxDrawdownPct),
    sameBarStops: a.sameBarStops - b.sameBarStops,
  };
};

/**
 * Run the suite. `base` is exactly the input that reproduces the run (same candles, rules,
 * costs, account, window). `stored`, when given, is the run's stored metrics; the baseline
 * re-run is checked against it so a comparison is never made against a baseline that does not
 * reproduce the saved result.
 */
export function runStressSuite(
  base: ReplayInput,
  stored?: BacktestRunResult["metrics"],
): StressSuiteResult {
  const baselineRun = replayRules(base);
  const baseline = pick(baselineRun);
  const baselineMatchesStored = stored
    ? (Object.keys(baselineRun.metrics) as (keyof typeof stored)[]).every(
        (k) => stored[k] === baselineRun.metrics[k],
      )
    : null;
  const outcomes: ScenarioOutcome[] = [];
  const costs = base.costs ?? {};
  const applied = {
    spread:
      baselineRun.diagnostics.costModel?.items.find((i) => i.key === "spread")?.value ??
      costs.spread ??
      0,
    slippage:
      baselineRun.diagnostics.costModel?.items.find((i) => i.key === "slippage")?.value ??
      costs.slippage ??
      0,
    commissionRate:
      baselineRun.diagnostics.costModel?.items.find((i) => i.key === "commission")?.value ??
      costs.commissionRate ??
      0,
  };
  const half = Math.floor(base.candles.length / 2);

  for (const s of SCENARIOS) {
    let input: ReplayInput | null = null;
    let unavailable: string | null = null;
    switch (s.id) {
      case "spread-x2":
        if (!(applied.spread > 0))
          unavailable = "The run used no spread, so there is nothing to shock.";
        else input = { ...base, costs: { ...costs, ...applied, spread: applied.spread * 2 } };
        break;
      case "slippage-x2":
        if (!(applied.slippage > 0))
          unavailable = "The run used no slippage, so there is nothing to shock.";
        else input = { ...base, costs: { ...costs, ...applied, slippage: applied.slippage * 2 } };
        break;
      case "entry-delay-1":
        input = { ...base, execution: { ...(base.execution ?? {}), entryDelayBars: 1 } };
        break;
      case "missed-signals-10":
        if (baseline.trades < 10)
          unavailable = `The baseline has ${baseline.trades} trades; missing every 10th needs at least 10.`;
        else input = { ...base, execution: { ...(base.execution ?? {}), skipEveryNthSignal: 10 } };
        break;
      case "first-half":
      case "second-half": {
        if (half < MIN_BARS_PER_HALF) {
          unavailable = `The run has ${base.candles.length} bars; each half needs at least ${MIN_BARS_PER_HALF}.`;
          break;
        }
        const part: Candle[] =
          s.id === "first-half" ? base.candles.slice(0, half) : base.candles.slice(half);
        const startMs = part[0]![0];
        const endMs = s.id === "first-half" ? base.candles[half]![0] : Date.parse(base.periodEnd);
        input = {
          ...base,
          candles: part,
          periodStart: new Date(startMs).toISOString(),
          periodEnd: new Date(endMs).toISOString(),
        };
        break;
      }
    }
    if (!input) {
      outcomes.push({ id: s.id, status: "unavailable", reason: unavailable ?? "Not applicable." });
      continue;
    }
    try {
      const r = replayRules(input);
      const metrics = pick(r);
      outcomes.push({
        id: s.id,
        status: "ran",
        metrics,
        delta: diff(metrics, baseline),
        notes: r.diagnostics.notes.slice(0, 3),
      });
    } catch (e) {
      outcomes.push({
        id: s.id,
        status: "unavailable",
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }
  return {
    version: STRESS_SUITE_VERSION,
    engineVersion: baselineRun.diagnostics.engineVersion ?? "",
    baseline,
    baselineMatchesStored,
    lowSample: baseline.trades < MIN_TRADES_FOR_RATES,
    outcomes,
  };
}
