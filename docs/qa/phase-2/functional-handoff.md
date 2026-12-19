# Functional findings for the development session

Found while reviewing the redesign branch (`claude/stoic-rubin-l1qzyb`, PR #36). They sit in
shared business logic, which the redesign does not change. The compare page now works
around the first two **in presentation only**. The underlying behaviour is unchanged and
still reaches any other caller.

## 1. `comparisonService.verdict` names a winner when there is no basis for one

`src/lib/services/index.ts`, `comparisonService.verdict` / `.score`.

- **Zero-trade runs.** `score` multiplies by `min(1, totalTrades / 30)`, so a run with no
  trades scores exactly 0. Any run with a positive score outranks it, and two zero-trade runs
  are ordered arbitrarily. The verdict then says "X ranks higher on this comparison" and
  produces notes such as "Expectancy per trade differs by 0.00R over 0 trades in total".
- **Ties.** Runs with equal scores are sorted stably, and `winnerId` goes to whichever came
  first. The headline still says one "ranks higher".

What the compare page does now (`src/components/backtest/rankingRules.ts`):

- It shows no leader when any compared run has no trades.
- It shows a tie when the top scores are within `1e-6`.
- It renders the verdict text only when `verdict.winnerId` agrees with its own leader.

Suggested fix at the source: return a `{ kind: "unranked" | "tie" | "ranked" }` result, or
`null` for the first two cases, so other callers can't present the same false winner.

## 2. Verdict text cannot tell two runs of the same strategy apart

Names are `strategyName vVersion`. Comparing two runs of one strategy version (different
windows or costs) gives "EUR/USD level reclaim v1.0 comes out above EUR/USD level reclaim
v1.0". The page header shows the leader with a trophy, but the sentence itself is ambiguous.
A run-level label (period or run date) would fix it. The text comes from the service.

## 3. Lowercase markets in the local seed

`seed.mjs` writes markets as `forex` / `crypto`. Settings treats those as custom markets.
This affects local fixtures only, not production data.

## 4. Unverified after the redesign: edge-function features

Broker connections (MetaTrader / cTrader), live market data, and AI coach / Copilot
responses can't run against the local stack (503). Their screens were restyled, but live
behaviour needs a staging check.
