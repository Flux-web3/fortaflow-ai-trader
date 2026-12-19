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
responses can't run against the local stack (503). Their screens were redesigned, but live
behaviour needs a staging check. The accounts, connect and connection-detail screens were
exercised end to end only against a **mocked** `integrations` function
(`scripts/e2e/fixtures/integrations-mock.mjs`); Copilot only for how a failed reply shows.

## 5. Phase 3 structural redesign: nothing needing backend work

The Copilot, journal/alert forms, journal import, accounts, connect flow, connection detail
and personal data redesign changed presentation only. Four presentation defects were fixed
on the way, none of which touched a service, query or contract:

- `/accounts` overflowed 15 px at 390 px once connections were listed.
- Connection detail said "That connection no longer exists" when the connections **read
  failed**; it now says the read failed and offers a retry.
- The connect flow's failed provider list was bare red text with no way to retry.
- Journal import's "still needed" hint asked for a size; it now lists the fields the
  importer actually requires (derived from `REQUIRED_IMPORT_FIELDS`).

One behaviour change worth knowing: the new journal entry is now a real `<form>`, so Enter
in a field submits it. Validation is unchanged, so an incomplete entry is still refused.
