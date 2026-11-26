/**
 * FFB-012 — which reported metrics are defined, meaningful and caveated for THIS run.
 *
 * `computeMetrics` must return a number for every field (they are stored in a jsonb column
 * and sorted on), so where a metric is undefined it historically stored a stand-in: 0 for
 * "no data", 100 for a profit factor with no losses, an annualised CAGR over a two-day
 * window. Those numbers are not wrong to STORE but they are wrong to SHOW. This audit is a
 * pure function of the trades, the stored metrics and the window, so it can be computed for
 * any stored run — old ones included — and the UI renders each metric through it.
 *
 * Definitions (ma-1) are documented in docs/quant/metrics-methodology.md.
 */
import type { BacktestMetrics, BacktestTrade } from "../types";
import type { MetricAssessment, MetricAuditRecord } from "../types/quant";
import { dailyReturns } from "./metrics";

export const METRIC_AUDIT_VERSION = "ma-1";

/** Below this many closed trades every rate is shown with a small-sample caveat. */
export const MIN_TRADES_FOR_RATES = 30;
/** Annualised figures are withheld below this window, and caveated below a year. */
export const MIN_DAYS_FOR_ANNUALISED = 90;

const ok = (...caveats: string[]): MetricAssessment => ({ status: "ok", reason: null, caveats });
const undef = (reason: string): MetricAssessment => ({ status: "undefined", reason, caveats: [] });
const notMeaningful = (reason: string): MetricAssessment => ({
  status: "not-meaningful",
  reason,
  caveats: [],
});

export type MetricKey = keyof BacktestMetrics;

export function auditMetrics(input: {
  metrics: BacktestMetrics;
  trades: BacktestTrade[];
  initialCapital: number;
  periodStart: string;
  periodEnd: string;
  /** Money is indicative (legacy sizing / no conversion): monetary metrics say so. */
  moneyIndicative?: boolean;
}): MetricAuditRecord {
  const { metrics: m, trades, initialCapital, periodStart, periodEnd } = input;
  const n = trades.length;
  const wins = trades.filter((t) => t.pnl > 0).length;
  const losses = trades.filter((t) => t.pnl < 0).length;
  const returns = dailyReturns(trades, initialCapital);
  const negativeDays = returns.filter((r) => r < 0).length;
  const spanMs = new Date(periodEnd).getTime() - new Date(periodStart).getTime();
  const windowDays = Number.isFinite(spanMs) ? Math.max(0, Math.round(spanMs / 86_400_000)) : 0;
  const lowSample = n < MIN_TRADES_FOR_RATES;

  const sampleCaveat = lowSample
    ? [
        `Only ${n} closed trade${n === 1 ? "" : "s"} (fewer than ${MIN_TRADES_FOR_RATES}): this rate can move a lot with a few more trades.`,
      ]
    : [];
  const moneyCaveat = input.moneyIndicative
    ? [
        "Money values are indicative: sizing could not use the instrument contract and account currency.",
      ]
    : [];
  const annualCaveat =
    windowDays < 365
      ? [`Annualised from a ${windowDays}-day window: an extrapolation, not a measured year.`]
      : [];

  const noTrades = undef("No trades closed in this run.");
  const out = {} as Record<MetricKey, MetricAssessment>;

  out.totalTrades = ok();
  out.maxLosingStreak = n ? ok(...sampleCaveat) : noTrades;
  out.maxWinningStreak = n ? ok(...sampleCaveat) : noTrades;
  out.winRate = n ? ok(...sampleCaveat) : noTrades;
  out.avgR = n ? ok(...sampleCaveat) : noTrades;
  out.expectancy = n ? ok(...sampleCaveat) : noTrades;
  out.netReturnPct = ok(...moneyCaveat);
  out.avgWin = wins
    ? ok(...sampleCaveat, ...moneyCaveat)
    : undef(n ? "No winning trades." : "No trades closed in this run.");
  out.avgLoss = losses
    ? ok(...sampleCaveat, ...moneyCaveat)
    : undef(n ? "No losing trades." : "No trades closed in this run.");

  out.profitFactor = !n
    ? noTrades
    : losses === 0
      ? undef(
          wins
            ? "Undefined: no losing trades to divide by (the stored 100 is a cap, not a measurement)."
            : "Undefined: no winning or losing trades.",
        )
      : ok(...sampleCaveat);
  out.riskReward = !n
    ? noTrades
    : losses === 0
      ? undef("Undefined: no losing trades.")
      : wins === 0
        ? undef("Undefined: no winning trades.")
        : ok(...sampleCaveat);

  out.maxDrawdownPct = n
    ? ok(
        "Measured on closed-trade equity; the deeper open-trade drawdown is reported separately.",
        ...moneyCaveat,
      )
    : undef("No trades closed in this run.");

  const tooShort = windowDays < MIN_DAYS_FOR_ANNUALISED;
  const shortReason = `Not shown: the window is ${windowDays} days, under the ${MIN_DAYS_FOR_ANNUALISED}-day minimum for an annualised figure.`;
  out.cagr = tooShort ? notMeaningful(shortReason) : ok(...annualCaveat, ...moneyCaveat);

  if (returns.length < 2) {
    const r = "Undefined: fewer than two days with a return series.";
    out.sharpe = undef(r);
    out.sortino = undef(r);
  } else if (tooShort) {
    out.sharpe = notMeaningful(shortReason);
    out.sortino = notMeaningful(shortReason);
  } else {
    const flat = returns.every((r) => r === returns[0]);
    out.sharpe = flat
      ? undef("Undefined: daily returns have no variation.")
      : ok(...annualCaveat, ...sampleCaveat);
    out.sortino =
      negativeDays === 0
        ? undef("Undefined: no losing days, so no downside deviation.")
        : ok(...annualCaveat, ...sampleCaveat);
  }
  out.calmar = tooShort
    ? notMeaningful(shortReason)
    : !(m.maxDrawdownPct > 0)
      ? undef("Undefined: no drawdown to divide by.")
      : ok(...annualCaveat, ...moneyCaveat);

  return {
    version: METRIC_AUDIT_VERSION,
    sample: { trades: n, wins, losses, days: returns.length, windowDays },
    lowSample,
    metrics: out,
  };
}

/** The value to display for a metric, or null when the audit withholds it. */
export function displayable(
  audit: MetricAuditRecord | undefined,
  key: MetricKey,
  value: number,
): number | null {
  const a = audit?.metrics[key];
  if (a && a.status !== "ok") return null;
  return Number.isFinite(value) ? value : null;
}
