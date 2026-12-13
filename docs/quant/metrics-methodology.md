# Metrics and the metric audit (FFB-012)

The formulas are in `src/lib/backtest/metrics.ts`; they are unchanged in this increment. The audit is in `src/lib/backtest/metricAudit.ts` (**ma-1**). Tests: `tests/backtest/metricAudit.test.ts` (17 tests).

## Definitions

| Metric                | Definition                                                                                                            | Unit / basis         |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Trades                | Closed trades                                                                                                         | count                |
| Win rate              | Trades with P&L > 0, divided by trades                                                                                | %                    |
| Profit factor         | Gross profit / gross loss                                                                                             | ratio                |
| Net return            | Net P&L / initial capital                                                                                             | % of initial capital |
| Average R, expectancy | Mean R multiple per trade. These are the same number.                                                                 | R                    |
| Average win / loss    | Mean P&L of winners / losers                                                                                          | account money        |
| Risk / reward         | Average win / average loss                                                                                            | ratio                |
| Max drawdown          | Peak-to-trough on **closed-trade** equity. The open-trade drawdown is reported separately.                            | %                    |
| Streaks               | Longest run of P&L > 0 or P&L < 0. A breakeven trade breaks both.                                                     | count                |
| CAGR                  | (final / initial)^(1/years) − 1, over the **requested window**. A depleted account reports −100.                      | % per year           |
| Sharpe                | mean / sample standard deviation of **calendar-day** returns (days with no exits count as 0) × √365, risk-free rate 0 | ratio                |
| Sortino               | As Sharpe, with downside deviation against 0 over all days                                                            | ratio                |
| Calmar                | CAGR / max drawdown                                                                                                   | ratio                |

## What the audit decides

`computeMetrics` must store a finite number for every field. Historically that meant stand-ins:

- `0` for "no data";
- `100` (a cap) for a profit factor with no losses;
- an annualised CAGR over a two-day window.

The audit marks each metric as `ok`, `undefined` or `not-meaningful`, with a reason and caveats. Every view renders through it:

- the report's headline tiles, metric panel and risk-adjusted panel, with its caveat list;
- personal-run results;
- the run summary.

**A withheld metric reads "n/a".** It is never shown as its stand-in.

| Condition                                         | Effect                                                                                          |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| No trades                                         | Every trade-derived metric is undefined.                                                        |
| No losing trades                                  | Profit factor and risk/reward are undefined. The stored 100 is called a cap, not a measurement. |
| No winning trades                                 | Average win and risk/reward are undefined.                                                      |
| No losing days                                    | Sortino is undefined.                                                                           |
| Fewer than 2 days of returns, or constant returns | Sharpe and Sortino are undefined.                                                               |
| Window < 90 days                                  | CAGR, Sharpe, Sortino and Calmar are **not shown**.                                             |
| Window 90–365 days                                | Annualised figures are shown, caveated as an extrapolation.                                     |
| Fewer than 30 trades                              | Every rate is shown with a small-sample caveat.                                                 |
| Money indicative (risk-normalised sizing)         | Money metrics are caveated.                                                                     |

**Old runs.** Runs without a stored audit get one computed on read from their stored trades. They are treated as money-indicative, because every pre-1.5.0 run was sized risk-normalised.

**No NaN, Infinity or ∞ reaches displayed text.** This is checked in eight edge scenarios and in the real-browser stored-run check.

**No profitability claims.** The run summary dropped its "edge" and "earned its risk" judgements and ends with the simulation disclosure. A scan of the UI copy found no remaining claims.

## Not changed (limitations)

- The DNA "consistency /100" score is still shown. It is outside FFB-012/013 scope, but it is a composite too: proposed for review.
- Session breakdowns do not apply a minimum-sample policy yet (AC-010.6).
