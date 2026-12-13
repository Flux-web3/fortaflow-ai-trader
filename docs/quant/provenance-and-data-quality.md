# Provenance, reproducibility (FFB-007) and data quality (FFB-008)

## Run manifest rm-1 (`src/lib/backtest/manifest.ts`)

Every run stores `diagnostics.manifest` (server runs) or `provenance.manifest` (personal runs). The manifest records:

- **Strategy:** strategy id, name, saved version id, version label, and whether that version was confirmed.
- **Instrument:** its contract version and the registry version.
- **Dataset:**
  - id and file fingerprint (personal runs);
  - source and provider symbol;
  - timeframe;
  - requested window, served window, and any clamp;
  - timezone (UTC);
  - price basis and volume semantics;
  - **retention**.
- **Input:** fingerprint cf-1 of the exact bars the engine evaluated.
- **Versions:** engine, instrument registry, cost model, fill model, sizing, data quality and metric audit.
- **Configuration:** capital, risk, and account currency with its source.
- **Lifecycle.** Persistence status remains the `backtests.status` column: running → complete | failed (0021).
- **A disclosure:** "a historical simulation under the recorded assumptions, not a prediction, a guarantee or advice", plus what retention means for this run.

### Input fingerprint cf-1

cf-1 is a SHA-256 hash over one line per bar, `openTimeMs,open,high,low,close,volume\n`, with numbers in JavaScript's shortest round-trip form. It is tested against an independently computed digest.

**A fingerprint detects change; it cannot restore data.** It is never presented as reproducibility on its own.

### Retention, and what reopening does

| Run kind                          | Retention            | On reopen                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Personal (dataset on this device) | `retained-on-device` | **"Verify reproducibility"** replays the run from the stored dataset with the same saved version, costs and account. The result is **identical**, **data-changed** (fingerprint differs), **result-differs** (same data, different engine result) or **unverifiable** (dataset deleted, or version missing).                                             |
| Server (provider bars)            | `not-retained`       | The chart re-fetches the window and compares fingerprints. **Identical**: "these are the exact bars the run evaluated". **Changed**: "a later re-fetch, not the evaluated input", with bar counts, window and differences, while trade markers and every figure come from the stored run. **Unavailable**: said as such, and no reconstruction is shown. |

**Personal datasets** live in this browser's IndexedDB research store. They are readable only through the signed-in session's owner filter, and they are **not encrypted by FortaFlow**. Clearing browser data makes those runs unverifiable.

**Server runs** do not retain provider bars, because no retention or redistribution right is established. A provider revision therefore cannot change a stored result: trades and metrics are stored. What a revision _can_ change is the chart, and that difference is detected and disclosed.

Identical version, data, engine and cost/fill configuration give identical trades and metrics (AC-006.3). This is tested by:

- `tests/backtest/fillModel.test.ts` (determinism);
- `tests/vie/runVerification.test.ts`;
- the real-browser "Verify reproducibility" step, which returned "Reproduced exactly" in Chromium against the local stack;
- the stress page, whose baseline re-run must reproduce the stored metrics.

## Data quality dq-1 (`src/lib/backtest/dataQuality.ts`)

Fatal faults refuse the run and name the first bad bar:

- unsorted or duplicate timestamps;
- a non-finite price;
- a price at or below zero;
- impossible OHLC values.

The data-quality record keeps these distinctions apart:

| Field                 | Meaning                                                                                                |
| --------------------- | ------------------------------------------------------------------------------------------------------ |
| `expectedClosureGaps` | Gaps a market closure (a weekend) explains. **Expected — not missing data.**                           |
| `unexplainedGaps`     | Gaps nothing explains: bars missing from the feed. Advisory, with the first offending bar.             |
| `flatBars`            | Bars with open = high = low = close, often a carried-forward price.                                    |
| `volumeReported`      | False when the feed reports no volume (normal for spot FX). This is different from zero traded volume. |
| `status`              | `clean` or `advisory`                                                                                  |

The record propagates to:

- the engine diagnostics;
- the manifest;
- the report's assumptions panel;
- the notes.

Personal runs add:

- bars excluded by the import bridge (not final, or flagged);
- the FX calendar's closure versus genuine-gap classification;
- volume semantics (traded, tick or none);
- the price side.

Fixtures for each distinction are in `tests/backtest/dataQualityRecord.test.ts` (7 tests).
