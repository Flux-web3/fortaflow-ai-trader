# Costs (FFB-010) and the fill model (FFB-011)

## Cost model cm-1 (`src/lib/backtest/costs.ts`)

| Item                       | Trader enters                    | Engine unit            | Applied                                                                |
| -------------------------- | -------------------------------- | ---------------------- | ---------------------------------------------------------------------- |
| Spread                     | pips (FX) or price units (other) | price, **round trip**  | half on the entry fill, half on the exit fill                          |
| Slippage                   | pips or price units              | price, **per side**    | adverse to every fill, including stop and target fills                 |
| Commission                 | % of notional per side           | fraction, **per side** | `rate × baseUnits × (entry + exit)`, deducted from P&L                 |
| Financing (swap / funding) | —                                | —                      | **Not modelled.** Stated on the form, on the report and in the record. |

**Source.** Each item is recorded as `user` (the trader typed it) or `default` (FortaFlow's typical retail estimate per instrument class). No item has the source `spec`, because there is no broker cost source.

**Bounds** are sanity checks against typos, not market truth:

- spread ≤ 50 pips, or ≤ 1,000 price units;
- slippage ≤ 20 pips, or ≤ 500 price units;
- commission ≤ 1% per side;
- negative and non-finite values are refused.

**An instrument with no cost defaults is refused** unless the trader states its spread and slippage (AC-007.7). It is never silently given the tightest forex preset.

### End to end

Costs pass through these stages:

1. **Run form.** Live validation, and a preview built by the same `validateCosts` and `costModelRecord` functions the run uses.
2. **Schema.** `configSchema` re-checks with the same bounds.
3. **Service.** `backtestService.run` validates again before any data is fetched.
4. **Engine.** The cost overrides and their sources are applied.
5. **Storage.** `diagnostics.costModel` is persisted in a jsonb column; no migration was needed.
6. **Reopened report.** The "Assumptions and reproducibility" panel shows each item as "your value" or "default".

`tests/backtest/costs.test.ts` round-trips the record through `toBacktestInsert`, `JSON.stringify`/`JSON.parse` (what jsonb does) and `toBacktest`.

**Comparison.** The compare page shows "What differs besides the strategy":

- costs, with each changed item's old and new value;
- engine, fill model and cost-model versions;
- the instrument contract;
- the account currency;
- the input fingerprint;
- risk and capital;
- the window.

## Fill model fm-1 (`src/lib/backtest/fillModel.ts`)

Each rule below is asserted on crafted bars in `tests/backtest/fillModel.test.ts` (23 tests).

| Rule               | Behaviour                                                                                                        |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- |
| Entry timing       | The signal is taken on a completed bar's close and filled at the **next bar's open**.                            |
| Price basis        | The series' own prices; there is no separate bid/ask series. The basis is recorded in the manifest.              |
| Spread / slippage  | Every fill moves against the trade by spread/2 + slippage.                                                       |
| Stop / target      | From the entry bar on, a level touched by the bar's range fills at the level.                                    |
| Gaps               | A bar that opens beyond a level fills at its open, not at the level.                                             |
| Same-bar ambiguity | If one bar reaches both the stop and the target, **the stop is assumed**. Recorded as `stop-same-bar-as-target`. |
| Entry bar          | The range is tested; the open is the entry.                                                                      |
| Close exits        | Exit rules, the time exit and the day-end exit fill at the bar's close.                                          |
| End of data        | A position still open at the last bar is closed at that bar's close.                                             |
| Stop management    | Trailing and break-even stops move at the close, after the bar has been tested.                                  |
| Missing data       | Never interpolated; a gap is crossed in one step and disclosed in dq-1.                                          |
| Minimum stop       | A stop closer than 4 × the per-side cost is declined and counted.                                                |
| Sizing             | See `instrument-contracts.md`.                                                                                   |
| Fees               | Commission on entry and exit notional; P&L is converted to the account currency at the exit.                     |
| Partial fills      | Not modelled.                                                                                                    |
| Sessions           | Entries only on bars inside the strategy's sessions (UTC); exits on any bar.                                     |
| Exit reason        | Recorded per trade (`diagnostics.tradeDetails`) and shown in the trade log with size and costs.                  |
| One position       | Signals that arrive while a position is open are ignored.                                                        |
| No lookahead       | Changing bars after the fill bar's open cannot change the entry.                                                 |
| Determinism        | Identical input gives an identical result and an identical input fingerprint.                                    |

**Stress variants** are bounded, recorded in `fillModel.variant` and noted in the run:

- `entryDelayBars`, 0–3;
- `skipEveryNthSignal`, ≥ 2.
