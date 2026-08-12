# FortaFlow — Stress Testing, Strategy DNA, Adherence

Three P0 features added on the existing mock-service architecture. No new visual language: Panel / MetricCard / StatusPill / Tabs, Hanken Grotesk headings, JetBrains Mono numerics, Recharts styled from the tokens in `src/styles.css`.

## 1. Stress Testing

New route `src/routes/backtests.$backtestId.stress-test.tsx`, reached from a "Stress test" button in the backtest results header.

Eight scenarios run against the selected backtest's trade set:
win rate −5%, spread ×2, slippage ×2, 10% missed entries, entry one candle late, target 1.5R, high-volatility regime, low-volatility regime.

Each scenario recomputes expectancy, net return, profit factor and max drawdown by transforming the existing mock trades (deterministic, no randomness), and is graded Pass / Warning / Fail against the baseline expectancy (Pass ≥ 70% of baseline and still positive, Warning ≥ 40%, otherwise Fail).

Robustness Score 0–100 = weighted survival across scenarios, banded:
90+ Robust, 75+ Moderately Robust, 55+ Fragile, 40+ Experimental, below that Overfit Risk. Shown as the lead MetricCard with the band as a StatusPill.

Page layout: baseline summary strip, Robustness Score card + band explanation, scenario table (Scenario | Expectancy | Net return | Δ vs baseline | Status), a short AI-style read of the weakest scenarios, and a persistent disclaimer line: "Historical simulation only. Past performance does not guarantee future results."

## 2. Strategy DNA

New route `src/routes/strategies.$strategyId.dna.tsx`, and the existing "Strategy DNA" tab on the detail page links through to it (tab keeps its current summary; the full profile lives on the route).

Computed from the strategy's backtest trades:

- Performance DNA — win rate, expectancy, profit factor, average R
- Timing DNA — best session, hour, weekday, month (session bar chart + hour/day heatmap reusing the analytics chart patterns)
- Market DNA — performance split across high-volatility / trending / ranging regimes
- Risk DNA — max drawdown, longest losing streak, recovery time
- Execution DNA — sensitivity to entry timing, slippage and exit variance (shares the stress-test transforms)

Top of the page: an AI-style narrative block, generated from the computed profile in the style of the MVP doc ("Your strategy is primarily a high-volatility London-session strategy that…"), not a stat dump. One Panel card per DNA category below it.

## 3. Strategy Adherence

- New route `src/routes/journal.$entryId.tsx` (trade detail). The journal list rows link into it. It shows the trade summary plus an Adherence section: overall score as a MetricCard, per-category breakdown (entry, risk, exit, session, condition) as MetricCards with StatusPills, a violations list, and an AI-style explanation such as "Entered 47 minutes outside the London session window."
- `src/routes/analytics.tsx` gains a Tabs shell with the current content as "Overview" and a new "Adherence" tab: adherence trend over time (line chart), score distribution, and a ranked list of most common violation types with their average R cost.

## Technical notes

- `src/lib/types/index.ts`: add `StressTestScenario`, `StressTestScenarioResult`, `StressTest`, `RobustnessBand`, `StrategyDNAProfile` (extending the existing `StrategyDNA` shape rather than replacing it), `AdherenceViolation`, `TradeAdherence`, `AdherenceTrendPoint`.
- `src/lib/services/index.ts`: add `stressTestService` (`run(backtestId)`, `get(backtestId)`, `scenarios()`), extend `strategyService` with `dnaProfile(strategyId)`, and add `adherenceService` (`forTrade(entryId)`, `trend()`, `violationSummary()`). All async, mock-backed, same `wait/clone` pattern so they can be swapped for real computation without touching UI.
- `src/lib/mock/data.ts`: add adherence records per existing journal entry and any regime labels the DNA needs; scenario and DNA numbers are derived from existing trades, not hand-written, so they stay consistent with the backtest screens.
- Each new route defines its own `head()` metadata.
