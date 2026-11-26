/**
 * Turning a list of closed trades into the numbers the app reports.
 *
 * Split from the engine on purpose. The engine's job is deciding when a position
 * opens and closes; this file's job is arithmetic over the result. Keeping them apart
 * means these figures can also be computed over a trader's *real* imported trades,
 * over a Monte Carlo path, or over one leg of a walk-forward split, without any of
 * those having to pretend to be a backtest.
 *
 * ON INFINITY AND NaN
 * Every number that leaves this file goes through `finite`. That is not defensive
 * habit — `JSON.stringify(Infinity)` is `null`, and these metrics are stored in a
 * jsonb column, so a strategy with no losing trades would write a null profit factor
 * that reads back as 0 and reports the strategy as worthless. A division by zero here
 * turns into a wrong number on a screen three layers away, so it is handled here.
 */

import type { BacktestMetrics, BacktestTrade, EquityPoint, RBucket, Session } from "../types";

/**
 * The ceiling reported for a profit factor with no losses to divide by.
 *
 * Strictly the value is infinite, and strictly that is also meaningless — it says
 * "this strategy has never lost", which after nine trades is noise. Capping keeps the
 * value storable and sortable; the trade count sitting next to it is what tells the
 * trader how much to believe it.
 */
const MAX_RATIO = 100;

/**
 * Observations per year, used to annualise Sharpe and Sortino.
 *
 * 365, not the 252 that finance textbooks quote — because `dailyReturns` below builds a
 * CALENDAR-day series, padding days with no exit as a flat 0%. The series and the constant
 * have to agree about what "a period" is, and they did not: annualising a 365-per-year series
 * by sqrt(252) scaled both ratios by sqrt(252/365) = 0.83, so every Sharpe and Sortino the app
 * has ever shown read about 17% low. A trader screening on "Sharpe above 1" was discarding
 * strategies at 1.19.
 *
 * WHY 365 IS ALSO RIGHT FOR A FIVE-DAY MARKET, WHICH IS THE UNINTUITIVE PART
 * Padding weekends with zeros scales the daily mean by 252/365 and the daily standard deviation
 * by sqrt(252/365), so the daily ratio falls by sqrt(252/365) — and multiplying that by
 * sqrt(365) recovers exactly (mean / sd) * sqrt(252), which is the trading-day answer.
 * Zero-padded-calendar with sqrt(365) and weekdays-only with sqrt(252) are the same number.
 * So one constant is correct for crypto, which really does trade 365 days a year, AND for
 * forex — which matters because `computeMetrics` is handed trades, capital and a window, and
 * never learns which asset class it is measuring.
 *
 * It also puts these two ratios on the same footing as `cagr` below, which already measures
 * elapsed time in calendar years (365.25).
 *
 * If anyone later changes `dailyReturns` to skip non-trading days, this must become 252 in the
 * same commit. It is one decision recorded in two places.
 */
const PERIODS_PER_YEAR = 365;

/** Coerce anything non-finite to a stated fallback, and round to `dp` places. */
function finite(value: number, dp = 2, fallback = 0): number {
  if (!Number.isFinite(value)) return fallback;
  const factor = 10 ** dp;
  return Math.round(value * factor) / factor;
}

/**
 * What computeMetrics returns.
 *
 * An alias rather than an extension: Sharpe, Sortino, Calmar and CAGR were added to
 * BacktestMetrics itself once they became things a run stores and the result page
 * draws. The name stays because "ExtendedMetrics" reads clearly at the call sites,
 * and because it marks this file as the one place that produces a complete set.
 */
export type ExtendedMetrics = BacktestMetrics;

/**
 * Longest run of consecutive wins and losses.
 *
 * Counted on P&L rather than R so a scratch trade closed at exactly breakeven breaks
 * both streaks instead of extending one of them arbitrarily.
 */
function streaks(trades: BacktestTrade[]): { wins: number; losses: number } {
  let wins = 0;
  let losses = 0;
  let runWins = 0;
  let runLosses = 0;

  for (const trade of trades) {
    if (trade.pnl > 0) {
      runWins += 1;
      runLosses = 0;
    } else if (trade.pnl < 0) {
      runLosses += 1;
      runWins = 0;
    } else {
      runWins = 0;
      runLosses = 0;
    }
    wins = Math.max(wins, runWins);
    losses = Math.max(losses, runLosses);
  }
  return { wins, losses };
}

/**
 * The equity curve, one point per closed trade.
 *
 * Drawdown is measured against the running peak of *closed* equity, so it is the
 * drawdown a trader would have seen on their statement rather than the deeper
 * intra-trade excursion. The engine knows the latter and reports it separately; this
 * curve deliberately matches what the account balance did.
 *
 * `drawdownPct` is negative or zero, matching the journal's curve in `lib/analysis`
 * and the underwater area chart that plots both. The magnitude convention differs
 * from `BacktestMetrics.maxDrawdownPct`, which is positive — a chart draws downward,
 * a metric card reads "8.4%", and Calmar needs a positive denominator.
 */
export function buildEquityCurve(trades: BacktestTrade[], initialCapital: number): EquityPoint[] {
  const points: EquityPoint[] = [
    {
      index: 0,
      date: trades[0]?.date ?? new Date(0).toISOString(),
      equity: finite(initialCapital),
      drawdownPct: 0,
    },
  ];

  let equity = initialCapital;
  let peak = initialCapital;

  trades.forEach((trade, i) => {
    equity += trade.pnl;
    peak = Math.max(peak, equity);
    points.push({
      index: i + 1,
      date: trade.date,
      equity: finite(equity),
      drawdownPct: finite(peak > 0 ? ((equity - peak) / peak) * 100 : 0),
    });
  });

  return points;
}

/**
 * R multiples grouped into unit buckets.
 *
 * Label "+1R" covers the half-open range [1R, 2R), matching how a trader reads a
 * histogram bar. Outliers are folded into tail buckets rather than stretching the
 * axis to fit one 11R winner, and empty buckets outside the populated range are
 * dropped so the chart shows the shape of the data instead of a wall of zeros.
 */
export function buildRDistribution(trades: BacktestTrade[]): RBucket[] {
  const LOW = -4;
  const HIGH = 5;
  const counts = new Map<number, number>();

  for (const trade of trades) {
    const floored = Math.floor(trade.rMultiple);
    const bucket = Math.min(HIGH, Math.max(LOW, floored));
    counts.set(bucket, (counts.get(bucket) ?? 0) + 1);
  }

  const present = [...counts.keys()];
  if (!present.length) return [];
  const from = Math.min(...present);
  const to = Math.max(...present);

  const out: RBucket[] = [];
  for (let r = from; r <= to; r += 1) {
    const label = r === LOW ? `≤${LOW}R` : r === HIGH ? `≥+${HIGH}R` : r > 0 ? `+${r}R` : `${r}R`;
    out.push({ bucket: label, count: counts.get(r) ?? 0 });
  }
  return out;
}

/** Per-session trade count, win rate and net R. */
export function buildSessionBreakdown(
  trades: BacktestTrade[],
): { session: Session; trades: number; winRate: number; netR: number }[] {
  const order: Session[] = ["Asia", "London", "New York", "Sydney"];
  return (
    order
      .map((session) => {
        const subset = trades.filter((trade) => trade.session === session);
        const wins = subset.filter((trade) => trade.pnl > 0).length;
        return {
          session,
          trades: subset.length,
          winRate: finite(subset.length ? (wins / subset.length) * 100 : 0, 1),
          netR: finite(
            subset.reduce((sum, trade) => sum + trade.rMultiple, 0),
            2,
          ),
        };
      })
      // A session the strategy never traded is not a 0% win rate, it is absent. Keeping
      // the row would put a bar at zero on the chart and imply the strategy tried and
      // failed there.
      .filter((row) => row.trades > 0)
  );
}

/**
 * Daily returns, rebuilt from trade exits.
 *
 * Sharpe and Sortino need a return series at a fixed interval, and the trade list is
 * not one — a strategy taking three trades in a day and none for a week produces a
 * per-trade series whose "volatility" is really a statement about trade frequency.
 * So P&L is bucketed by UTC exit date, and days between the first and last trade with
 * no exits count as a flat 0% rather than being skipped. Skipping them would inflate
 * the ratio for any strategy that trades rarely, which is precisely backwards.
 *
 * BUCKETED BY EXIT, WHICH IS NOT WHAT `trade.date` HOLDS
 * This paragraph described the intent correctly and the code did something else. `date` is the
 * ENTRY bar's open time — the type says so at `types/index.ts:216` — so bucketing by it credited
 * a position's entire result to the day it opened. A swing trade held for nine days booked its
 * profit nine days before that profit existed, and the nine days it was actually open were
 * padded as flat zeros. That both misplaces the return and understates the volatility it should
 * have contributed to, so it moved Sharpe in an unpredictable direction rather than a knowable
 * one. `exitTime` is the field that means what this needs, and is what it now reads.
 *
 * `exitTime` is optional because it only became a column in migration 0011, so a run stored
 * before that has none and falls back to the entry date. That leaves old stored rows on the old
 * slightly-wrong footing, which is the better of the two available wrongs: dropping those trades
 * would silently shorten the series and change the ratio far more. A fresh run is never affected
 * — the engine always sets it.
 */
export function dailyReturns(trades: BacktestTrade[], initialCapital: number): number[] {
  if (trades.length < 2 || initialCapital <= 0) return [];

  const byDay = new Map<number, number>();
  for (const trade of trades) {
    const day = Math.floor(new Date(trade.exitTime ?? trade.date).getTime() / 86_400_000);
    if (!Number.isFinite(day)) continue;
    byDay.set(day, (byDay.get(day) ?? 0) + trade.pnl);
  }

  const days = [...byDay.keys()].sort((a, b) => a - b);
  const first = days[0];
  const last = days[days.length - 1];
  if (first === undefined || last === undefined) return [];

  // A cap on the loop, not on the analysis: 20 years of calendar days. A period
  // longer than that has come from a corrupt date rather than a real backtest.
  if (last - first > 7_500) return [];

  const returns: number[] = [];
  let equity = initialCapital;
  for (let day = first; day <= last; day += 1) {
    const pnl = byDay.get(day) ?? 0;
    if (equity <= 0) break;
    returns.push(pnl / equity);
    equity += pnl;
  }
  return returns;
}

const mean = (values: number[]) =>
  values.length ? values.reduce((sum, v) => sum + v, 0) / values.length : 0;

/**
 * Sample standard deviation — n-1, not n.
 *
 * A backtest's returns are a sample of what the strategy would do, not the whole
 * population of it, and with the small samples an MVP-length backtest produces the
 * difference is not academic: at 30 observations the population formula understates
 * volatility by about 2%, which flatters the Sharpe.
 */
function stdev(values: number[], from = mean(values)): number {
  if (values.length < 2) return 0;
  const variance = values.reduce((sum, v) => sum + (v - from) ** 2, 0) / (values.length - 1);
  return Math.sqrt(variance);
}

/**
 * Every headline metric for a set of closed trades.
 *
 * `periodStart`/`periodEnd` are the backtest window rather than the first and last
 * trade, because CAGR has to be measured over the time the capital was committed. A
 * strategy that takes one trade in January and one in December of a two-year test has
 * had two years to compound, not eleven months.
 */
export function computeMetrics(
  trades: BacktestTrade[],
  initialCapital: number,
  periodStart: string,
  periodEnd: string,
): ExtendedMetrics {
  const wins = trades.filter((trade) => trade.pnl > 0);
  const losses = trades.filter((trade) => trade.pnl < 0);

  const grossProfit = wins.reduce((sum, trade) => sum + trade.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((sum, trade) => sum + trade.pnl, 0));
  const netProfit = grossProfit - grossLoss;

  const avgWin = wins.length ? grossProfit / wins.length : 0;
  const avgLoss = losses.length ? grossLoss / losses.length : 0;

  const curve = buildEquityCurve(trades, initialCapital);
  // The curve's drawdown is negative; the metric is a positive magnitude.
  const maxDrawdownPct = -curve.reduce((worst, point) => Math.min(worst, point.drawdownPct), 0);

  const { wins: winStreak, losses: lossStreak } = streaks(trades);
  const rTotal = trades.reduce((sum, trade) => sum + trade.rMultiple, 0);
  /*
   * Mean R per trade, which `avgR` and `expectancy` both report.
   *
   * Not a duplicated field by accident: expectancy expressed in R IS the average R, because
   * (win% x avgWin - loss% x avgLoss) / risk reduces to it. Both names are in `BacktestMetrics`
   * and both are on screens, so neither can be dropped without a stored-metric migration.
   * Computed once here so an edit to one of them cannot silently leave the other behind —
   * previously they were two byte-identical expressions sixteen lines apart.
   */
  const avgR = trades.length ? rTotal / trades.length : 0;
  const winRate = trades.length ? (wins.length / trades.length) * 100 : 0;

  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? MAX_RATIO : 0;

  // Elapsed years from the requested window, floored at a day so a same-day test
  // cannot divide by zero and produce an astronomical CAGR.
  const spanMs = new Date(periodEnd).getTime() - new Date(periodStart).getTime();
  const years = Math.max(spanMs, 86_400_000) / (365.25 * 86_400_000);

  const finalEquity = initialCapital + netProfit;
  const cagr =
    initialCapital > 0 && finalEquity > 0
      ? ((finalEquity / initialCapital) ** (1 / years) - 1) * 100
      : // A blown account has no compound growth rate. -100% is the truthful figure
        // and keeps the value sortable, which NaN would not.
        finalEquity <= 0
        ? -100
        : 0;

  const returns = dailyReturns(trades, initialCapital);
  const avgDaily = mean(returns);
  const volatility = stdev(returns);
  // Downside deviation is measured against a zero target and divided by the count of
  // *all* days, not just the losing ones — the standard definition. Dividing by the
  // losing days instead is a common mistake that makes a rarely-losing strategy look
  // worse the fewer losses it has.
  const downside = returns.length
    ? Math.sqrt(
        returns.reduce((sum, r) => sum + (r < 0 ? r * r : 0), 0) / Math.max(1, returns.length - 1),
      )
    : 0;

  const annualise = Math.sqrt(PERIODS_PER_YEAR);
  const sharpe = volatility > 0 ? (avgDaily / volatility) * annualise : 0;
  const sortino = downside > 0 ? (avgDaily / downside) * annualise : 0;
  const calmar = maxDrawdownPct > 0 ? cagr / maxDrawdownPct : 0;

  return {
    totalTrades: trades.length,
    winRate: finite(winRate, 1),
    profitFactor: finite(profitFactor),
    netReturnPct: finite(initialCapital > 0 ? (netProfit / initialCapital) * 100 : 0, 1),
    avgR: finite(avgR),
    avgWin: finite(avgWin),
    avgLoss: finite(avgLoss),
    maxDrawdownPct: finite(maxDrawdownPct, 1),
    maxLosingStreak: lossStreak,
    maxWinningStreak: winStreak,
    // Expectancy in R, which is the unit that stays comparable across instruments
    // and account sizes — the same number as (win% x avgWin - loss% x avgLoss) / risk,
    // and therefore the same number as `avgR` above. See where `avgR` is computed.
    expectancy: finite(avgR),
    riskReward: finite(avgLoss > 0 ? avgWin / avgLoss : avgWin > 0 ? MAX_RATIO : 0),
    sharpe: finite(sharpe),
    sortino: finite(sortino),
    calmar: finite(calmar),
    cagr: finite(cagr, 1),
  };
}
