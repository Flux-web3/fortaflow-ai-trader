# Instrument contracts and currency-correct sizing (FFB-009)

Code: `src/lib/backtest/instruments.ts` (registry **ir-1**, sizing **sz-1**).
Tests: `tests/backtest/instruments.test.ts` (29).

## The registry

The registry is an **explicit allow-list**. A specification is never inferred from an instrument's name.

- **Normalisation is formatting only:** upper case, separators removed (`EUR/USD` → `EURUSD`), and the symbol part of a canonical `venue:product:SYMBOL` id.
- **A broker suffix is not stripped.** `EURUSD.pro` resolves to _no contract_, because it can be a different contract.
- **Product type must match.** A `BTCUSDT` perpetual never resolves to the `BTCUSDT` spot contract.

| Field                          | FX (12 pairs)                                                          | Crypto spot (BTCUSDT, ETHUSDT)                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Contract size                  | 100,000 base units per lot                                             | 1 coin                                                                                                                             |
| Quantity unit / step / minimum | lot / 0.01 / 0.01                                                      | coin / 0.00001 (BTC), 0.0001 (ETH)                                                                                                 |
| Maximum                        | 100 lots (a registry cap)                                              | 9,000                                                                                                                              |
| Tick / pip                     | 0.00001 / 0.0001; JPY quote: 0.001 / 0.01                              | 0.01 / none                                                                                                                        |
| Minimum notional               | none                                                                   | 5 USDT                                                                                                                             |
| Calendar                       | fx-newyork                                                             | crypto-utc                                                                                                                         |
| Provenance                     | "convention" — the standard retail FX convention, not a broker's sheet | "venue-published" — the venue's exchange filters as recorded when the registry was written; **not re-verified live** in this build |

**Pairs in the registry:**

- USD majors: EURUSD, GBPUSD, AUDUSD, NZDUSD, USDJPY, USDCHF, USDCAD.
- Crosses: EURGBP, EURJPY, GBPJPY, EURCHF, AUDJPY.

**Not in the registry:**

- metals and indices are not entries in this FFB-009 IR-1 registry. **This is not a MAVI product-scope exclusion.** The approved, bounded read-only MAVI MVP includes EURUSD, XAUUSD and XAGUSD, with XAUUSD and XAGUSD mandatory first-release instruments. MAVI has its own source-aware contract and implementation path under FFB-105 and the MAVI specification; this PR does not add those instruments to IR-1.
- equities;
- other crypto;
- every perpetual.

**Versioning.** Each entry carries `specVersion` (for example `EURUSD@1`). Change any field and you must bump that entry's `specVersion` and `INSTRUMENT_REGISTRY_VERSION`.

## Conversion to the account currency

The account currency is chosen on the run form and on the personal-run panel. The default is USD, recorded as `default`.

| Case             | Conversion                                                        | Example                              |
| ---------------- | ----------------------------------------------------------------- | ------------------------------------ |
| quote = account  | identity (1)                                                      | EURUSD on a USD account              |
| base = account   | 1 / the instrument's own fill price, at each fill                 | USDJPY on a USD account              |
| neither          | a fixed rate the trader enters, recorded with its source and date | EURGBP on a USD account needs GBPUSD |
| neither, no rate | **unavailable**: the run is labelled indicative                   | EURGBP on USD with no rate           |

Conversion is never a guessed or hard-coded market rate. **USDT is not treated as USD.**

## Sizing

### Contract mode

Contract mode applies when all three are present: an account currency, a registry contract, and a conversion.

```
lossPerUnit = stopDistance × contractSize × quoteToAccount(entryFill)
quantity    = floor_to_step(equity × risk% / lossPerUnit), capped at maxQuantity
```

- **Rounding is always down.** Realised risk never exceeds the target.
- **Below the minimum quantity or minimum notional, the trade is declined and counted.** Rounding up would risk more than asked.
- **Above the maximum, the size is capped and flagged.**
- **P&L and commission** are computed in the quote currency and converted to the account currency at the exit fill. Mark-to-market uses the bar's close.

### Risk-normalised mode

This is the legacy sizing: `units = risk / stopDistance`, unrounded. It is used whenever contract mode is not possible.

- **What stays meaningful:** R multiples, win rate and percentage returns.
- **What is labelled indicative:** money, everywhere it appears. The run's notes and its `sizing.reasons` say why.

For USDJPY, legacy money was off by roughly the exchange rate, about 150×. The test "USDJPY on a USD account" shows both figures.

## Worked examples (the test fixtures)

Equity is 10,000 and risk is 1%, so 100 is at risk in the account currency.

| Instrument          | Account | Stop    | Calculation                                        | Result                   |
| ------------------- | ------- | ------- | -------------------------------------------------- | ------------------------ |
| EURUSD              | USD     | 20 pips | 100 / (20 × 10 USD)                                | 0.50 lots, risk 100.00   |
| USDJPY @150         | USD     | 30 pips | pip value 1000/150 = 6.667 USD; 100 / (30 × 6.667) | 0.50 lots, risk 100.00   |
| EURUSD @1.10        | EUR     | 20 pips | pip value 10/1.1 = 9.0909 EUR                      | 0.55 lots, risk 100.00   |
| EURGBP              | GBP     | 15 pips | 100 / (15 × 10 GBP) = 0.6667                       | 0.66 lots, risk 99.00    |
| EURGBP, GBPUSD 1.25 | USD     | 15 pips | pip value 12.5 USD; 100 / 187.5 = 0.5333           | 0.53 lots, risk 99.375   |
| BTCUSDT @60,000     | USDT    | 600     | 100 / 600 = 0.1666…                                | 0.16666 BTC, risk 99.996 |

These are reconciled against the standard pip-value formula. They were **not** checked against a specific broker's calculator, because no broker system was reachable or authorised.

## Recorded with every run (engine 1.5.0)

- `diagnostics.instrumentContract`: the full contract, or `null`.
- `diagnostics.sizing`:
  - mode and the indicative flag, with reasons;
  - account currency and its source;
  - the conversion record (kind, rate, source, `asOf`, pair);
  - the contract version and registry version;
  - the rounding rule;
  - declined and capped counts;
  - realised risk percentage (minimum, maximum, mean).
- `diagnostics.tradeDetails[]`: per trade, the quantity and unit, base units, exit reason and costs in account money.


## FFB-009 scope boundary versus MAVI

IR-1 is the explicit allow-list for the FFB-009/SPR-06/07 sizing work. It is not a declaration that metals are excluded from FortaFlow MVP overall. MAVI's approved first-release instrument set remains EURUSD, XAUUSD and XAGUSD. Do not infer broker symbols, lot sizes, contract multipliers, volume units or source entitlements from this registry; MAVI must qualify each source/instrument pair independently under FFB-105–107 and its downstream release gates.
