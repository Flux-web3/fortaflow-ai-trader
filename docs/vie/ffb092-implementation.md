# FFB-092 implementation: VIE v1 contracts, entitlements and the personal profile (22 Nov 2026)

Status: **Draft branch `ccr-3406d4c6-7ca5we-vie-ffb092`. Synthetic and personal-use only. Not merged, deployed or wired into any route or Edge Function.**

- Phase 0 (Staging security and acceptance) has **not** passed. This code may not reach Staging or Production until it does.
- There is **no commercial entitlement**.
- The specification is `spr20-canonical-contract-proposal.md` v1.

## What exists

| Module                                                        | Purpose                                                                                                                                                                                        |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/vie/decimal.ts`                                      | Exact decimal strings. BigInt equality, comparison and product. A single, explicit `toEngineNumber` boundary.                                                                                  |
| `src/lib/vie/instrument.ts`                                   | Venue- and product-qualified identity. `parseInstrumentId` validates all three identity dimensions; `quoteNotional` is exact and throws for inverse.                                           |
| `src/lib/vie/quality.ts`                                      | The 13 data-quality states, with severity order (`unlicensed` most severe).                                                                                                                    |
| `src/lib/vie/events.ts`                                       | Trade, candle, book and perpetual event types, plus OHLC invariants.                                                                                                                           |
| `src/lib/vie/entitlements.ts`                                 | Deny-by-default `authorise()`; omitted venue/product/channel dimensions cannot broaden a scoped row. Registry invariants are validated on load.                                                |
| `src/lib/vie/registry.ts`                                     | Default rows P0–P6 from the rights matrix. **No `approved_commercial` row.**                                                                                                                   |
| `src/lib/vie/series.ts`                                       | Flags duplicates and out-of-order bars; reports gaps without fabricating bars.                                                                                                                 |
| `src/lib/vie/book.ts`                                         | Order-book state that is valid only after a snapshot; a gap means desynchronised until resync.                                                                                                 |
| `src/lib/vie/adapters/binance.ts`                             | Product-scoped kline layouts (spot, USDⓈ-M, COIN-M), µs/ms timestamp normalisation, aggTrade aggressor mapping, Vision CSV parsing (header skip, 3M-row bound).                                |
| `src/lib/vie/adapters/synthetic.ts`                           | Deterministic, seeded candles under P0.                                                                                                                                                        |
| `src/lib/vie/bridge.ts`                                       | The only door into `runBacktest`; it checks provider × venue × product × channel, validates provenance, assesses source order before sorting accepted bars, and admits only final/usable bars. |
| `src/lib/vie/personal.ts`, `scripts/vie-personal-backtest.ts` | The personal profile: a local backtest on a Binance Vision file the owner downloaded.                                                                                                          |

The existing `Candle` contract, the `market-data` function and the backtest engine are **unchanged**.

## Personal-use operating model

- **Who:** the CLI uses a fixed local-owner scope label. This is a local operating convention, not a verified account identity or authentication boundary. The script is not hosted or exposed to other users. Hosted callers must derive identity from a verified Supabase Auth session.
- **Where:** environment local. Personal rows grant nothing on Staging or Production.
- **What data:**

| Source                          | Decision                                                                                                        |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Binance Vision Spot klines (P1) | Permitted for the local personal historical backtest under §4.1. Current CLI is Spot-klines only.               |
| OKX public data (P2)            | pending_review; §9.4(b) creates ambiguity for FortaFlow analytics-platform use. Written clarification required. |
| Synthetic data (P0)             | Allowed for development and tests; always labelled synthetic.                                                   |
| Market History (P3)             | pending_review until the full Data License is read.                                                             |
| Binance REST (P4)               | pending_review; Vision dataset terms do not transfer to REST/WS.                                                |
| Yahoo (P5)                      | Restricted; automated collection is prohibited without express permission.                                      |
| Tardis (P6)                     | pending_review; no subscription held and full current terms unread.                                             |

- **Operations granted by P1 in the current local path:** ingest, process, derive, backtest and personal display. It does not grant FortaFlow-managed storage or replay; the current CLI writes nothing.
- **Not granted by P1:** storage/replay, export, AI processing, customer display, redistribution, commercial use, live execution or signal distribution.
- **Obligations:** attribution “Binance Vision (data.binance.vision), CC BY-NC-SA 4.0” accompanies every run; no live trading execution, automated orders or signal distribution (§4.2).
- **How to run it:** bun scripts/vie-personal-backtest.ts --file BTCUSDT-1h-2025-01.csv --symbol BTCUSDT --base BTC --quote USDT --interval 1h --strategy strategy.json

It reads the file, makes no network request and writes nothing. The script does not authenticate a FortaFlow account and does not verify source identity/checksums itself. Before use, verify the original Vision ZIP against its .CHECKSUM using Binance's official instructions. The imported CSV's own SHA-256 fingerprint is not proof of source authenticity.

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

**First build slice**

1. Strict local CSV/JSON schemas, file SHA-256 fingerprinting, explicit source declaration and per-file user rights attestation.
2. Local IndexedDB storage abstraction and memory test adapter. Store only synthetic P0 and user-supplied data admitted under a per-file attestation that explicitly covers local storage/replay. P1 Binance Vision remains in-memory only until its storage rights are verified.
3. Quality report with accepted/rejected rows, duplicates, out-of-order bars and gaps; never repair or fabricate data.
4. Explicit imported-series injection into backtestService, provenance in diagnostics and RunProvenance display.
5. Local import UI and synthetic end-to-end acceptance.

**Rights boundaries**

- User attestation is not independent verification of provider rights; it is tied to the exact file hash and one user, personal profile and local environment.
- Do not add a direct Bybit API adapter, OKX or Tardis adapters. P3C permits only Bybit linear-perpetual historical bars through Market History; that adapter is not built yet. Add P3A–P3C Market History adapters after the local core. Keep FX/commodities/indices in MAVI until its instrument and volume contracts are qualified.
- No raw data upload to Supabase in this MVP slice; keep imported events local. Hosted Staging/Production remains blocked by Phase 0.

**Acceptance**

- Importer rejects malformed timestamps, ambiguous volume semantics, invalid OHLC and unsupported schemas.
- Storage checks the entitlement operation before writing and is user-namespaced.
- A P1 file can be backtested in memory but cannot be persisted under the current P1 row.
- Synthetic and user-attested data traverse the same quality, bridge and engine path.
- No commercial profile path exists.
