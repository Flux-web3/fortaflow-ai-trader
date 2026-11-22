# FFB-092 implementation: VIE v1 contracts, entitlements and the personal profile (22 Nov 2026)

Status: **Draft branch `ccr-3406d4c6-7ca5we-vie-ffb092`. Synthetic and personal-use only. Not merged, deployed or wired into any route or Edge Function.**

- Phase 0 (Staging security and acceptance) has **not** passed. This code may not reach Staging or Production until it does.
- There is **no commercial entitlement**.
- The specification is `spr20-canonical-contract-proposal.md` v1.

## What exists

| Module                                                        | Purpose                                                                                                                                                                                |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/vie/decimal.ts`                                      | Exact decimal strings. BigInt equality, comparison and product. A single, explicit `toEngineNumber` boundary.                                                                          |
| `src/lib/vie/instrument.ts`                                   | Venue- and product-qualified identity. `parseInstrumentId` validates all three identity dimensions; `quoteNotional` is exact and throws for inverse. |
| `src/lib/vie/quality.ts`                                      | The 13 data-quality states, with severity order (`unlicensed` most severe).                                                                                                            |
| `src/lib/vie/events.ts`                                       | Trade, candle, book and perpetual event types, plus OHLC invariants.                                                                                                                   |
| `src/lib/vie/entitlements.ts`                                 | Deny-by-default `authorise()`; omitted venue/product/channel dimensions cannot broaden a scoped row. Registry invariants are validated on load.                            |
| `src/lib/vie/registry.ts`                                     | Default rows P0–P5 from the rights matrix. **No `approved_commercial` row.**                                                                                                           |
| `src/lib/vie/series.ts`                                       | Flags duplicates and out-of-order bars; reports gaps without fabricating bars.                                                                                                         |
| `src/lib/vie/book.ts`                                         | Order-book state that is valid only after a snapshot; a gap means desynchronised until resync.                                                                                         |
| `src/lib/vie/adapters/binance.ts`                             | Product-scoped kline layouts (spot, USDⓈ-M, COIN-M), µs/ms timestamp normalisation, aggTrade aggressor mapping, Vision CSV parsing (header skip, 3M-row bound).                        |
| `src/lib/vie/adapters/synthetic.ts`                           | Deterministic, seeded candles under P0.                                                                                                                                                |
| `src/lib/vie/bridge.ts`                                       | The only door into `runBacktest`; it checks provider × venue × product × channel, validates provenance, assesses source order before sorting accepted bars, and admits only final/usable bars.  |
| `src/lib/vie/personal.ts`, `scripts/vie-personal-backtest.ts` | The personal profile: a local backtest on a Binance Vision file the owner downloaded.                                                                                                  |

The existing `Candle` contract, the `market-data` function and the backtest engine are **unchanged**.

## Personal-use operating model

- **Who:** one owner, identified by `ownerUserId`. Another user id is denied (`scope_mismatch`).
- **Where:** `environment: "local"`. Personal rows grant nothing on Staging or Production.
- **What data:**

  | Source                   | Decision                                                                         |
  | ------------------------ | -------------------------------------------------------------------------------- |
  | Binance Vision CSVs (P1) | Allowed: download from data.binance.vision and import locally.                   |
  | OKX public data (P2)     | Allowed by its published terms for personal research, but no adapter exists yet. |
  | Synthetic data (P0)      | Allowed: unrestricted in development.                                            |
  | Market History (P3)      | Pending until its licence text is read.                                          |
  | Binance REST (P4)        | Pending until the Binance Terms of Use are read.                                 |
  | Yahoo (P5)               | Denied.                                                                          |

- **Operations granted by P1 in the current local path:** ingest, process, derive, backtest and personal display. No FortaFlow-managed storage or replay path is implemented.
- **Not granted by P1:** export, AI processing, customer display, redistribution.
- **Obligations:**
  - Attribution "Binance Vision (data.binance.vision), CC BY-NC-SA 4.0" is returned with every run.
  - No live trading execution, automated orders or signal distribution (§4.2).
- **How to run it:**

  ```
  bun scripts/vie-personal-backtest.ts --file BTCUSDT-1h-2025-01.csv --symbol BTCUSDT \
    --base BTC --quote USDT --interval 1h --strategy strategy.json
  ```

  It reads the file, makes no network request, writes nothing and prints metrics. The script does **not** verify source identity or checksums: before use, verify the original Vision ZIP with its `.CHECKSUM` (SHA-256) using the official Binance instructions, then use the extracted CSV. Treat the source label as an operator assertion until the FFB-131 importer records verifiable provenance.

## Tests (bun, run 22 Nov 2026)

`tests/vie/*.test.ts`: the previous head had 48 passing tests across 4 files. This review adds regression cases for omitted entitlement dimensions, OKX pending status, inverse-product denial at the bridge, out-of-order source events, provenance mismatch, numeric overflow and Binance layout/product mismatch. **The new head has not been executed in this environment; its test result is unverified.**

The fixtures are synthetic or Binance's published documentation example rows. They are **contract conformance, not real-adapter conformance**: no live provider was called.

## Known limitations

- **No UI:** the personal path is a library function plus a local script.
- **No adapters yet:** none for Bybit, OKX, Kaiko or Market History.
- **Order book:** only the contiguous-sequence rule is implemented. Binance's `U`/`u` range sequences need a translation step in a future depth adapter.
- **Candle `final`:** taken from receive time. For historical files that is always true.
- **Gap reporting:** capped at 100,000 gaps per series.

## Next stage: FFB-131 personal data layer

**Entry criteria**

1. This branch has been reviewed.
2. The owner decides D-1 (Yahoo containment) and D-2 (the Binance REST option) in `market-data-exposure.md`.
3. Promoting P3 (Market History) needs its Data License text read.

**Deliverables**

1. A personal FX/indices/metals source to replace Yahoo, chosen from P3 or a licensed alternative.
2. A local file importer in the UI behind the personal profile.
3. A Bybit linear mapping from its official docs, with fixtures.
4. An OKX public mapping under P2.

**Acceptance**

- The same conformance suite passes per adapter.
- Every adapter has an entitlement row.
- No commercial profile path exists.

**Unchanged blockers:**

- Phase 0 for anything hosted.
- An `approved_commercial` row with contract evidence, before SPR-21 or any multi-tenant feature.
