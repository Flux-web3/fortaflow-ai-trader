/**
 * The sentence that goes at the top of a backtest result.
 *
 * Deterministic prose over the numbers the engine produced — no model call, no
 * network, no key. It replaced a hardcoded paragraph that claimed every strategy's
 * performance was "concentrated in the London session" and that Asia dragged
 * expectancy by 0.08R, regardless of what the run showed. That paragraph was worse
 * than an empty box, because it was specific enough to be acted on.
 *
 * WHY NOT AN LLM HERE
 * Because none of this needs one. Every clause below is a fact already computed:
 * which session had the best net R, whether the sample is large enough to mean
 * anything, whether the drawdown is out of proportion to the return. A model asked to
 * write this would be reading the same numbers and would occasionally get them wrong.
 * The product spec draws the line in the same place — the quant engine computes, the
 * model explains — and this is computation.
 *
 * The AI Coach, which reads across many runs and a trader's journal to say something
 * that is not in any single result, is a separate thing and does need a model.
 */

import type { Backtest, BacktestDiagnostics, BacktestMetrics, Session } from "../types";

/**
 * Below this, a result describes a sample rather than a strategy.
 *
 * 30 is the conventional floor for treating a mean as stable, and it is where the
 * standard error on a win rate drops to roughly nine points — still wide, but no
 * longer wide enough to be useless. Under it, the summary leads with the sample size
 * instead of the outcome, because that is the fact that should change what the trader
 * does next.
 */
const MEANINGFUL_SAMPLE = 30;

interface SummaryInput {
  strategyName: string;
  strategyVersion: string;
  instrument: string;
  timeframe: string;
  metrics: BacktestMetrics;
  sessionBreakdown: Backtest["sessionBreakdown"];
  diagnostics: BacktestDiagnostics;
}

const pct = (value: number) => `${value.toFixed(1)}%`;

/** The session with the most net R, when one is clearly ahead of the rest. */
function standoutSession(
  breakdown: Backtest["sessionBreakdown"],
): { session: Session; netR: number } | null {
  const traded = breakdown.filter((row) => row.trades >= 5);
  if (traded.length < 2) return null;

  const ranked = [...traded].sort((a, b) => b.netR - a.netR);
  const best = ranked[0]!;
  const second = ranked[1]!;
  // "Best session" is only worth saying if it is actually ahead. A one-R gap across
  // dozens of trades is noise, and naming a winner on that basis is how a trader ends
  // up trading half the hours they used to for no reason.
  if (best.netR <= 0 || best.netR - second.netR < Math.max(2, Math.abs(second.netR) * 0.3)) {
    return null;
  }
  return { session: best.session, netR: best.netR };
}

export function buildBacktestSummary(input: SummaryInput): string {
  const { metrics: m, diagnostics: d } = input;
  const parts: string[] = [];

  const headline =
    `${input.strategyName} v${input.strategyVersion} on ${input.instrument} ${input.timeframe} ` +
    `took ${m.totalTrades} ${m.totalTrades === 1 ? "trade" : "trades"} across ` +
    `${d.barsTested.toLocaleString()} bars`;

  if (m.totalTrades === 0) {
    return (
      `${headline}. The rules never all lined up at once in this period, so there is nothing ` +
      `to measure. Either the conditions are stricter than the market offered, or the window ` +
      `is too short — widening the date range is usually the quicker test.` +
      (d.skippedConditions.length
        ? ` Note that ${d.skippedConditions.length} of the rules could not be tested from price ` +
          `data, so this is not proof the strategy is inactive.`
        : "")
    );
  }

  // FFB-012: a metric the audit marks undefined is described, never printed as its stored
  // stand-in (a profit factor with no losing trades is stored as the cap 100).
  const audit = d.metricAudit?.metrics;
  const defined = (key: "profitFactor" | "riskReward") => !audit || audit[key]?.status === "ok";
  parts.push(
    `${headline}, winning ${pct(m.winRate)} of them for ` +
      (defined("profitFactor")
        ? `a ${m.profitFactor.toFixed(2)} profit factor`
        : "an undefined profit factor (no losing trades)") +
      ` and ${m.netReturnPct >= 0 ? "+" : ""}${pct(m.netReturnPct)} on capital.`,
  );

  if (m.totalTrades < MEANINGFUL_SAMPLE) {
    parts.push(
      `At ${m.totalTrades} trades this is a sample, not a verdict — a couple of different ` +
        `outcomes would move the win rate by ten points. Treat it as a sign the rules fire, ` +
        `and re-run over a longer period before drawing conclusions.`,
    );
  }

  parts.push(
    `Expectancy is ${m.expectancy >= 0 ? "+" : ""}${m.expectancy.toFixed(2)}R per trade` +
      (defined("riskReward")
        ? `, with an average winner of ${m.riskReward.toFixed(2)}x the average loser.`
        : "; the winner-to-loser ratio is undefined because one side has no trades."),
  );

  // Drawdown framed against return rather than in isolation. 12% is comfortable next
  // to a 40% gain and alarming next to a 6% one, and the ratio is what tells a trader
  // whether the position size is survivable.
  if (m.maxDrawdownPct > 0) {
    const ratio = m.netReturnPct > 0 ? m.netReturnPct / m.maxDrawdownPct : 0;
    parts.push(
      ratio >= 2
        ? `The worst drawdown on closed trades was ${pct(m.maxDrawdownPct)}, comfortably less ` +
            `than half the return in this sample.`
        : ratio > 0
          ? `The worst drawdown was ${pct(m.maxDrawdownPct)} against a ${pct(m.netReturnPct)} ` +
            `return, so the equity curve gave back a large share of what it made. A smaller ` +
            `position size would make the same results easier to hold.`
          : `The worst drawdown was ${pct(m.maxDrawdownPct)} and the period ended down, so ` +
            `there is no return to weigh it against.`,
    );
  }

  if (d.maxOpenDrawdownPct > m.maxDrawdownPct * 1.4 && d.maxOpenDrawdownPct > 5) {
    parts.push(
      `Including open positions the drawdown reached ${pct(d.maxOpenDrawdownPct)} — deeper than ` +
        `the closed-trade figure, which is what the account balance would have shown mid-trade.`,
    );
  }

  const standout = standoutSession(input.sessionBreakdown);
  if (standout) {
    parts.push(
      `Results concentrate in the ${standout.session} session, which contributed ` +
        `${standout.netR.toFixed(1)}R — more than any other. Worth testing the strategy ` +
        `restricted to those hours.`,
    );
  }

  if (m.maxLosingStreak >= 6) {
    parts.push(
      `The longest losing run was ${m.maxLosingStreak} trades. Whatever the average result, that is the ` +
        `stretch that has to be sat through, so size for it.`,
    );
  }

  if (d.skippedConditions.length) {
    parts.push(
      `${d.skippedConditions.length} of the strategy's rules could not be measured from price ` +
        `data and were not applied, so the real strategy is stricter than what was tested here. ` +
        `See the notes below the metrics.`,
    );
  }

  parts.push(
    "This is a historical simulation under the recorded assumptions, not a prediction or a guarantee.",
  );
  return parts.join(" ");
}
