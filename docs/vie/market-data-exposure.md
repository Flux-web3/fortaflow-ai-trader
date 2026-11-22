# R-16: existing `market-data` exposure and containment proposal (22 Nov 2026)

Status: **finding plus proposal. Nothing has been changed, deployed or disabled.** Every containment step below needs owner approval and the normal release process (Staging first). Production has not been touched.

## What was checked, and how

| Check                      | Method                                                     | Result                                                                                                                                                                                                                                                      |
| -------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployed code              | Supabase MCP `get_edge_function` on Production (read-only) | `market-data` v8 is ACTIVE with `verify_jwt=true`, deployed 2026-08-24. Hosts, endpoints and headers match `main` (`ce6fd36`).                                                                                                                              |
| Binance source             | `binance.ts`                                               | `GET https://api.binance.com/api/v3/klines`. **Spot** only, keyless, paged in 1,000-bar requests (max 200 pages). Only columns 0–5 are kept; quote volume and taker-buy fields are dropped.                                                                 |
| Yahoo source               | `yahoo.ts`                                                 | `GET https://query1.finance.yahoo.com/v8/finance/chart/{ticker}`, an undocumented endpoint, sent with a spoofed `User-Agent` because Yahoo answers 403 without one. It covers FX, metals (`GC=F`/`SI=F` futures), indices and any 1–5-letter equity ticker. |
| Routing                    | `symbols.ts`                                               | Crypto goes to Binance; everything else goes to Yahoo; unknown instruments are refused.                                                                                                                                                                     |
| Callers / product surfaces | `git grep` on `src`                                        | `marketDataService.candles` is called from `backtestService.run` (saved backtests), `routes/backtests.new.tsx` (the new-backtest flow) and `components/backtest/TradeChartPanel.tsx` (price chart).                                                         |
| Customer display           | same                                                       | **Yes.** Raw OHLC bars are drawn on the trade chart, and backtest metrics are derived from them.                                                                                                                                                            |
| Persistence                | `backtestService`, migrations                              | Raw candles are **not** written to the database. Only backtest results and trades are stored. In the browser, an in-memory LRU cache holds 8 series. The response sends `Cache-Control: public, max-age=300`.                                               |
| Production usage           | read-only SQL aggregate on Production                      | 5 auth users; **0 saved backtests ever**. Function invocations were not counted: the logs were not queried.                                                                                                                                                 |
| Entitlement enforcement    | code read                                                  | **None.** Any signed-in user can fetch any supported instrument. There is no source-rights gate.                                                                                                                                                            |
| CORS                       | `shared.ts`                                                | `Access-Control-Allow-Origin: *`. This is outside R-76/PR #20's four-function scope, so it is still open here.                                                                                                                                              |

## Rights position

Detail and sources are in `spr20-provider-rights-matrix.md`, second review.

| Source         | Personal use                                                                                                                                                                               | Commercial / multi-tenant                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Yahoo `query1` | **Not permitted.** The ToS bar automated collection "for any purpose without our express, prior permission". The spoofed User-Agent is an automated client presenting itself as a browser. | Not permitted. Redistribution is prohibited, and there is no licensing route.                                                                      |
| Binance REST   | **Unverified.** The Binance Terms of Use page could not be read here (it blocks automated fetches).                                                                                        | Not approved. The Vision terms show that Binance treats commercial use as needing a written enterprise licence, which is a strong signal for REST. |

## Exposure

The exposure is **live capability with limited actual use**:

- The Production function is reachable by every signed-in account, displays raw third-party bars, and performs prohibited automated Yahoo collection whenever a non-crypto backtest or chart is requested.
- There is no evidence of real customer use: 0 saved backtests across 5 accounts. Invocation counts were not checked.

## Smallest safe containment (proposed, not applied)

1. **Yahoo (recommended now, owner approval needed):**
   - Add a server-side source allowlist to `market-data`, `MARKET_DATA_SOURCES`, defaulting to `binance` only.
   - Requests that resolve to Yahoo then get the existing typed `MarketDataError` sentence ("No licensed price source is configured for …") instead of a fetch.
   - This is a reversible configuration, not a code removal, and touches no customer data.
   - The non-crypto backtest flow stops working until a replacement source is approved, because no saved backtests depend on it.
   - Release path: PR → Staging deploy with the PR #20 runner → smoke check → Production.
2. **Binance REST (decision needed):** pick one.
   - (a) Keep it for the owner's personal account only, gated by an allowlisted user id in the function. This is a single-user personal profile.
   - (b) Keep it as-is until the Binance terms are read.
   - Recommended: **(a)**. It caps exposure to the single legitimate personal user without removing the owner's own capability.
3. **Cache header:** change `public` to `private` so no shared cache treats third-party bars as redistributable. This is a one-line change shipped with step 1.
4. **Replacement for non-crypto:**
   - Personal: Market History's standard licence, once its licence text is read and entitlement P3 is promoted.
   - Commercial: a display licence from Market History or Twelve Data.
   - Migration notes: the engine's `Candle` tuple is unchanged; adapters map into it.
     - FX volume semantics differ: Market History reports quoted size or 0, and Yahoo already reports about 0, so no strategy that reads FX volume changes meaning.
     - Gold and silver move from COMEX futures to spot CFD, which removes the existing futures caveat.
     - Yahoo's lookback clamps go away.
     - No saved backtests need migration.
5. **CORS:** add `market-data` to the exact-origin helper from PR #20 in a follow-up. Do not widen PR #20 itself.

Owner: product owner. Decisions D-1 (Yahoo allowlist) and D-2 (Binance option) are listed in the final report.
