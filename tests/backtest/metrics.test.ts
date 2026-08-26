/**
 * Sharpe, Sortino and expectancy — the risk-adjusted metrics nothing tested.
 *
 * WHY THIS FILE EXISTS
 * A grep for `sharpe`, `sortino`, `expectancy` or `avgR` across the whole test suite matched
 * four times, every one of them inside a prose comment. Not one assertion had ever been made
 * about any of them. That is how two defects survived in numbers a trader screens strategies on:
 *
 *   1. Both ratios were annualised by sqrt(252) while `dailyReturns` builds a CALENDAR-day
 *      series, so every Sharpe and Sortino the app ever showed was scaled by sqrt(252/365) —
 *      about 17% low.
 *   2. The daily series was bucketed by `trade.date`, which is the ENTRY time, so a position's
 *      whole result was credited to the day it opened rather than the day it closed. The
 *      function's own docblock said "bucketed by UTC exit date"; the code did not.
 *
 * The tests below derive their expected values from the definition rather than copying them out
 * of a run, and each one has a companion assertion that fails if the defect returns.
 */

import { describe, expect, test } from "bun:test";
import { computeMetrics } from "../../src/lib/backtest/metrics";
import type { BacktestTrade } from "../../src/lib/types";

const CAPITAL = 100_000;
const DAY_MS = 86_400_000;

/** 2024-01-01 was a Monday, which is what makes the weekend padding below land on weekends. */
const MONDAY = Date.UTC(2024, 0, 1);

const PERIOD_START = new Date(MONDAY).toISOString();
const PERIOD_END = new Date(MONDAY + 30 * DAY_MS).toISOString();

/** One trading week of P&L: two losers among three winners, netting +1,900 on 100,000. */
const WEEK_PNL = [800, -400, 1200, -300, 600];
const WEEKS = 4;

/** Day offsets from `MONDAY` that carry a trade: weekdays of four consecutive weeks. */
const TRADING_DAYS = Array.from({ length: WEEKS }, (_, week) =>
  WEEK_PNL.map((_pnl, weekday) => week * 7 + weekday),
).flat();

/** The last close is week 3's Friday, so the series spans day 0 through 25 inclusive. */
const SPAN_DAYS = 26;

function trade(pnl: number, openedOn: number, closedOn: number): BacktestTrade {
  return {
    id: `t${closedOn}-${openedOn}`,
    // Entry time. Deliberately not the same as the exit on some of the sets below.
    date: new Date(MONDAY + openedOn * DAY_MS).toISOString(),
    exitTime: new Date(MONDAY + closedOn * DAY_MS).toISOString(),
    instrument: "BTCUSDT",
    direction: "long",
    entry: 40_000,
    exit: 40_000 + pnl,
    // 500 of risk per trade, so the R multiples are a fixed scaling of P&L. That keeps the
    // expectancy assertion arithmetic-free without making the numbers unrealistic.
    rMultiple: pnl / 500,
    pnl,
    session: "London",
  };
}

/** Trades that open and close on the same day, one per weekday for four weeks. */
function sameDayTrades(): BacktestTrade[] {
  return TRADING_DAYS.map((day, i) => trade(WEEK_PNL[i % WEEK_PNL.length] ?? 0, day, day));
}

/** The same closes, but each position was opened `holdFor(index)` days earlier. */
function heldTrades(holdFor: (index: number) => number): BacktestTrade[] {
  return TRADING_DAYS.map((day, i) =>
    trade(WEEK_PNL[i % WEEK_PNL.length] ?? 0, day - holdFor(i), day),
  );
}

/** Uniform: every position held exactly three days. */
const UNIFORM_HOLD = () => 3;

/**
 * Staggered: Monday's trade held 0 days, Tuesday's 1, through Friday's 4.
 *
 * The distinction from `UNIFORM_HOLD` is the whole point of the bucketing tests. A uniform hold
 * translates every entry by the same amount, which shifts the series sideways without changing
 * its shape — so it produces the same Sharpe under either convention and can prove nothing. A
 * staggered hold collapses a week's five entries onto fewer distinct days while leaving the
 * exits spread across five, so the two conventions genuinely disagree.
 */
const STAGGERED_HOLD = (index: number) => index % WEEK_PNL.length;

/** A run stored before migration 0011 added the column. The key is absent, not undefined. */
function withoutExitTime(trades: BacktestTrade[]): BacktestTrade[] {
  return trades.map((original) => {
    const copy = { ...original };
    delete copy.exitTime;
    return copy;
  });
}

/**
 * `dailyReturns`' compounding, restated here so the expected Sharpe is derived from the
 * definition rather than copied out of a passing run.
 *
 * Each day's return is that day's P&L over the equity standing at the start of it, and days
 * with no exit contribute a flat zero. This mirrors the series construction, which this change
 * did not touch, in order to test the annualisation, which it did.
 */
function calendarReturns(): number[] {
  const pnlByDay = new Array<number>(SPAN_DAYS).fill(0);
  TRADING_DAYS.forEach((day, i) => {
    pnlByDay[day] = WEEK_PNL[i % WEEK_PNL.length] ?? 0;
  });

  const returns: number[] = [];
  let equity = CAPITAL;
  for (const pnl of pnlByDay) {
    returns.push(pnl / equity);
    equity += pnl;
  }
  return returns;
}

const mean = (values: number[]) => values.reduce((sum, v) => sum + v, 0) / values.length;

/** Sample standard deviation, n-1, matching `stdev` in the module under test. */
function sampleSd(values: number[]): number {
  const m = mean(values);
  return Math.sqrt(values.reduce((sum, v) => sum + (v - m) ** 2, 0) / (values.length - 1));
}

/** Downside deviation against a zero target, divided by n-1 over ALL days. */
function downsideSd(values: number[]): number {
  return Math.sqrt(
    values.reduce((sum, v) => sum + (v < 0 ? v * v : 0), 0) / Math.max(1, values.length - 1),
  );
}

const metricsFor = (trades: BacktestTrade[]) =>
  computeMetrics(trades, CAPITAL, PERIOD_START, PERIOD_END);

describe("Sharpe and Sortino are annualised for the series that was actually built", () => {
  const returns = calendarReturns();
  const dailySharpe = mean(returns) / sampleSd(returns);
  const dailySortino = mean(returns) / downsideSd(returns);

  test("the fixture really does pad weekends, which is the premise of all of this", () => {
    // If a future edit changes the fixture so every day carries a trade, the assertions below
    // would still pass while testing nothing about the calendar-versus-trading-day question.
    expect(returns).toHaveLength(SPAN_DAYS);
    expect(returns.filter((r) => r === 0)).toHaveLength(SPAN_DAYS - TRADING_DAYS.length);
  });

  test("Sharpe uses sqrt(365), the calendar-day count the series is built on", () => {
    expect(metricsFor(sameDayTrades()).sharpe).toBeCloseTo(dailySharpe * Math.sqrt(365), 1);
  });

  test("Sharpe is NOT the sqrt(252) figure it used to report", () => {
    // The regression guard. sqrt(252) understated it by a factor of 0.83, and on this fixture
    // that is a difference of hundreds, so the tolerance above cannot absorb it.
    expect(metricsFor(sameDayTrades()).sharpe).not.toBeCloseTo(dailySharpe * Math.sqrt(252), 1);
  });

  test("Sortino uses the same factor as Sharpe", () => {
    expect(metricsFor(sameDayTrades()).sortino).toBeCloseTo(dailySortino * Math.sqrt(365), 1);
  });

  test("calendar-with-sqrt(365) and weekdays-with-sqrt(252) agree, which is why one constant works", () => {
    /*
     * The claim the constant rests on, checked on real numbers. Padding weekends with zeros
     * scales the mean by n_trading/n_total and the standard deviation by roughly its square
     * root, so the daily ratio falls by that square root — and sqrt(365) puts it back.
     *
     * Approximate rather than exact, and the reason is worth stating: the two conventions
     * coincide exactly only when the sample's non-trading fraction matches the year's. This
     * fixture is 6 padded days in 26 (23%) against a real year's 113 in 365 (31%).
     *
     * Measured deviation is 1.94%. The tolerance is 5% — comfortably clear of that, and it
     * still excludes the thing it has to exclude: annualising this calendar series by sqrt(252)
     * lands 15.30% away, which is the defect this file was written for.
     */
    const weekdaysOnly = returns.filter((r) => r !== 0);
    const calendar = dailySharpe * Math.sqrt(365);
    const weekdays = (mean(weekdaysOnly) / sampleSd(weekdaysOnly)) * Math.sqrt(252);
    expect(Math.abs(calendar / weekdays - 1)).toBeLessThan(0.05);
  });
});

describe("the daily series is bucketed by exit, not by entry", () => {
  test("holding a position for days does not move its P&L to the day it opened", () => {
    // Every trade closes on the same day in both sets; they differ only in when they opened,
    // and by a different amount each. Bucketing by exit makes them identical.
    expect(metricsFor(heldTrades(STAGGERED_HOLD)).sharpe).toBe(metricsFor(sameDayTrades()).sharpe);
  });

  test("and entry dates really would have changed the answer", () => {
    // Non-vacuity for the test above: strip `exitTime` and the function falls back to the entry
    // date, which is precisely the old behaviour. If that still matched, the assertion above
    // would be proving nothing.
    expect(metricsFor(withoutExitTime(heldTrades(STAGGERED_HOLD))).sharpe).not.toBe(
      metricsFor(sameDayTrades()).sharpe,
    );
  });

  test("a uniform hold is invariant under either convention, which is why it cannot be the test", () => {
    // Worth pinning rather than leaving as folklore: shifting every entry by the same number of
    // days translates the series without reshaping it, so entry-bucketing and exit-bucketing
    // agree. The first draft of the test above used this and passed for the wrong reason.
    expect(metricsFor(withoutExitTime(heldTrades(UNIFORM_HOLD))).sharpe).toBe(
      metricsFor(sameDayTrades()).sharpe,
    );
  });

  test("a run stored before migration 0011 still produces a series rather than nothing", () => {
    // The fallback has to keep old rows measurable. Silently returning an empty series would
    // report Sharpe as exactly 0 for every historical run, which reads as a real finding.
    expect(metricsFor(withoutExitTime(sameDayTrades())).sharpe).not.toBe(0);
  });
});

describe("expectancy and average R are one number", () => {
  test("they agree on a mixed set of winners and losers", () => {
    const result = metricsFor(sameDayTrades());
    expect(result.expectancy).toBe(result.avgR);
  });

  test("they agree when every trade lost", () => {
    const losers = TRADING_DAYS.map((day) => trade(-300, day, day));
    const result = metricsFor(losers);
    expect(result.expectancy).toBe(result.avgR);
    expect(result.expectancy).toBeLessThan(0);
  });

  test("both are zero for no trades at all, rather than NaN", () => {
    // 0/0 here would be stored into a jsonb column, where NaN serialises to null and reads
    // back as 0 anyway — but by then it has passed through screens that cannot tell.
    const result = metricsFor([]);
    expect(result.expectancy).toBe(0);
    expect(result.avgR).toBe(0);
  });
});

describe("thin samples", () => {
  test("a single trade reports Sharpe as 0, which is a floor and not a measurement", () => {
    // Documenting current behaviour rather than endorsing it: `dailyReturns` needs at least
    // two trades to have a series, so one trade yields exactly 0 — indistinguishable on screen
    // from a strategy measured to be flat. The trade count next to it is the only signal.
    const result = metricsFor([trade(800, 0, 0)]);
    expect(result.totalTrades).toBe(1);
    expect(result.sharpe).toBe(0);
    expect(result.sortino).toBe(0);
  });
});

describe("reproducibility", () => {
  test("the same trades measured twice give byte-identical metrics", () => {
    // Nothing in this module may read a clock or a random source. Spec §42 requires a stored
    // run to be re-derivable, and that starts with the metrics being a pure function.
    const trades = sameDayTrades();
    expect(metricsFor(trades)).toEqual(metricsFor(trades));
  });

  test("and are unaffected by the order the trades arrive in", () => {
    // The series is keyed by exit day, so shuffling the input must not move any ratio. This
    // would catch a future optimisation that accumulated returns in array order instead.
    const trades = sameDayTrades();
    const reversed = [...trades].reverse();
    expect(metricsFor(reversed).sharpe).toBe(metricsFor(trades).sharpe);
    expect(metricsFor(reversed).sortino).toBe(metricsFor(trades).sortino);
  });
});
