# Stress scenarios (FFB-013)

Code:

- `src/lib/stress/scenarios.ts` (suite **st-1**);
- `src/lib/services/stressScenarioService.ts`;
- `src/routes/backtests.$backtestId_.stress-test.tsx`.

Tests: `tests/stress/scenarios.test.ts` (13).

## What was withdrawn, and why

The previous stress test re-priced a run's stored R multiples with hand-picked multipliers (for example "losers ×1.4"). It then folded the outcomes into a weighted **robustness score /100** with a band such as "Robust" or "Overfit Risk".

- **The multipliers had no basis in the data, and the weights had no basis at all**, so the score looked like a measurement and was not one.
- **AC-011.5 forbids a composite score** until its formula, weights, thresholds and minimum sample policy are approved and tested.

The score, the band and the pass/fail pills were removed from the stress page and the strategy page's DNA tile. The old R-transform library code remains in `src/lib/analysis` but is no longer shown.

## How the suite works

Each scenario changes **one** stated assumption. It then re-runs **the same Quant Engine** on **the exact evaluated bars**, using:

- the **saved strategy version** the run replayed;
- the run's own costs, account currency and contract.

**Three preconditions**, each refusing with a reason:

1. the run has the engine 1.5.0 records;
2. the re-fetched bars match the stored input fingerprint exactly;
3. the baseline re-run reproduces the stored metrics.

**What is compared:** trades, net return, expectancy (R), win rate and max drawdown for every scenario, each against the baseline as a delta. There is **no composite score and no verdict**.

**Low samples** are flagged when the baseline has fewer than 30 trades. **Deterministic:** identical input gives an identical suite.

| Scenario                 | Formula                                                     | Unavailable when                    |
| ------------------------ | ----------------------------------------------------------- | ----------------------------------- |
| Spread shock (×2)        | spread′ = 2 × spread                                        | the run charged no spread           |
| Slippage shock (×2)      | slippage′ = 2 × slippage (per side)                         | the run charged no slippage         |
| Entries one bar late     | fill-model variant `entryDelayBars = 1`                     | —                                   |
| Every 10th signal missed | variant `skipEveryNthSignal = 10` (deterministic positions) | fewer than 10 baseline trades       |
| First half / second half | bars split at the midpoint; each half re-run                | either half has fewer than 200 bars |

On the page, each scenario states:

- its assumption;
- why it is a fair question;
- how it is applied;
- what is unchanged;
- what is compared;
- its limitations.

## Limitations

- **Server runs depend on the provider still serving identical bars.** When it does not, the scenarios are unavailable rather than run on different data.
- **The local stack has no market-data function**, so the stress page was verified locally only in its unavailable path, in a real browser. The suite itself is verified by unit tests on engine re-runs.
- **There is no stress page for personal runs yet.** The library supports them; the UI does not.
