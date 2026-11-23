# R-16: existing `market-data` exposure and containment proposal (22 Nov 2026)

Status (22 Nov 2026): **finding plus prepared remediation.** The owner accepted D-1 (Yahoo off) and D-2 (Binance REST owner-only containment). The code is prepared in Draft PR #23, stacked on Draft PR #20; it has not been merged or deployed. Production has not been touched.

## What was checked, and how

| Check                      | Method                                                     | Result                                                                                                                                                                                                                                                        |
| -------------------------- | ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Deployed code              | Supabase MCP `get_edge_function` on Production (read-only) | `market-data` v8 is ACTIVE with `verify_jwt=true`, deployed 2026-08-24. Hosts, endpoints and headers match `main` (`ce6fd36`).                                                                                                                                |
| Binance source             | `binance.ts`                                               | `GET https://api.binance.com/api/v3/klines`. **Spot** only, keyless, paged in 1,000-bar requests (max 200 pages). Only columns 0–5 are kept; quote volume and taker-buy fields are dropped.                                                                   |
| Yahoo source               | `yahoo.ts`                                                 | `GET https://query1.finance.yahoo.com/v8/finance/chart/{ticker}`, an undocumented endpoint, sent with a spoofed `User-Agent` because Yahoo answers 403 without one. It covers FX, metals (`GC=F`/`SI=F` futures), indices and any 1–5-letter equity ticker.   |
| Routing                    | `symbols.ts`                                               | Crypto goes to Binance; everything else goes to Yahoo; unknown instruments are refused.                                                                                                                                                                       |
| Callers / product surfaces | `git grep` on `src`                                        | `marketDataService.candles` is called from `backtestService.run` (saved backtests), `routes/backtests.new.tsx` (the new-backtest flow) and `components/backtest/TradeChartPanel.tsx` (price chart).                                                           |
| Customer display           | same                                                       | **Yes.** Raw OHLC bars are drawn on the trade chart, and backtest metrics are derived from them.                                                                                                                                                              |
| Persistence                | `backtestService`, migrations                              | Raw candles are **not** written to the database. Only backtest results and trades are stored. In the browser, an in-memory LRU cache holds 8 series. The response sends `Cache-Control: public, max-age=300`.                                                 |
| Production usage           | read-only SQL aggregate on Production                      | 5 auth users; **0 saved backtests ever**. Function invocations were not counted: the logs were not queried.                                                                                                                                                   |
| Entitlement enforcement    | code read                                                  | **None.** Any signed-in user can fetch any supported instrument. There is no source-rights gate.                                                                                                                                                              |
| CORS                       | `shared.ts` / PR #20                                       | Production v8 still sends `Access-Control-Allow-Origin: *`. PR #20 already includes `market-data` in the exact-origin helper; the live risk remains until that Draft PR is reviewed and deployed to Staging/Production. No separate CORS follow-up is needed. |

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

## Containment prepared in Draft PR #23 (not deployed)

1. **Yahoo (D-1): disable automated retrieval.**
   - Hard-disable the Yahoo provider path in `market-data`; do not leave an environment override that can silently re-enable it.
   - Non-crypto backtests/charts must return a typed "No licensed price source is configured" response; no Yahoo request may be made.
   - This does not grant rights to a replacement source. FX/metals/indices remain unavailable until a permitted source is verified.
2. **Binance REST (D-2): owner-only containment, not a licence.**
   - Require a verified Supabase Auth user and compare its immutable user ID to server-side `MARKET_DATA_OWNER_USER_ID`.
   - If the owner ID is missing/malformed, deny access. Never trust a user ID supplied in the request body.
   - "Owner" means the FortaFlow Auth account, not a Binance exchange account; this endpoint reads public market data and does not use Binance account credentials.
   - The owner-only gate reduces exposure but does **not** establish that Binance REST is licensed for this use. P4 remains `pending_review`.
3. **Cache header:** change `public` to `private, no-store` for every market-data response, including errors.
4. **Replacement and next source path.**
   - Market History's published Terms effective 21 Nov 2026 permit storage, processing and historical backtesting for eligible datasets for the owner's internal personal use. P3A–P3C now scope VIE personal historical bars to Binance Spot, Binance USD-margined perpetuals and Bybit USD-margined perpetuals. The adapter is not built yet.
   - Market History also lists Dukascopy FX, commodities and indices CFD quotes. Those datasets belong to the separate MAVI scope, not VIE's crypto instrument model. MAVI needs its own venue/product/volume contract and source-specific qualification before use.
   - Customer-facing display of Market History bars/charts requires a separate written display agreement. Twelve Data Venture's email describes customer display with attribution, but the actual plan terms, exchange-level rights and price still need confirmation.
   - Do not silently replace COMEX futures with a spot CFD or a Dukascopy CFD quote. A source migration must preserve the instrument/product definition or be approved as an explicit product change. Zero saved backtests reduces migration work; it does not make different contracts equivalent.
5. **CORS:** already included for `market-data` in PR #20. The D-1/D-2 change should be stacked on PR #20 so its exact-origin CORS fix is retained.

Owner: product owner. Decisions D-1 (Yahoo allowlist) and D-2 (Binance option) are listed in the final report.

## Re-verification, 23 Nov 2026

**Production is unchanged.**

- `market-data` is v8, `ezbr_sha256 dd18efa8…`, `verify_jwt=true`: the same as the 22 Nov audit.
- Production has 5 auth users, 0 backtests and 4 strategies.
- The Yahoo and Binance REST paths, the `Cache-Control: public` header and wildcard CORS are all still live.
- Staging is still at 0019 with no functions.

**D-1/D-2 status.** The owner's 23 Nov instruction treats D-1 and D-2 as **not approved for application**. The "owner accepted" wording above records an earlier intent. Nothing has been applied or deployed.

**Draft PR #23 (`428632d`), verified 23 Nov in an isolated worktree.**

| Check                                      | Result             |
| ------------------------------------------ | ------------------ |
| `tests/functions/market-data-owner`        | 8 pass             |
| Full suite                                 | 1814 pass          |
| Deploy runner self-test                    | 27/27              |
| `tsc -p tsconfig.edge.json` (`check:edge`) | **FAILS**          |
| eslint                                     | 10 Prettier errors |

The `check:edge` failure is `index.ts(124,5): Type 'ProviderId' is not assignable to type '"binance"'`. The payload sets `provider: resolved.provider` while `CandlesResponse.provider` is narrowed to `"binance"`.

Minimal fix: narrow before fetching, for example

```ts
if (resolved.provider !== "binance")
  throw new MarketDataError("No licensed price source is configured for this instrument.");
```

after the policy check, or set `provider: "binance"` in the payload.

**PR #23 must not be deployed until `check:edge` passes**, because the Staging runner type-checks functions.

**Expected user impact if D-1 and D-2 are applied as PR #23 is written:**

- Every backtest and trade-chart request returns a typed "No licensed price source is configured" message, because Binance REST is disabled as well while P4 is pending.
- No saved data is affected (0 backtests in Production).
- The personal device-local path (Draft PR #26) remains available for owner research.

**Rollback:** redeploy `market-data` v8 from `main` (`ce6fd36`) with the PR #20 Staging-first runner. No migration or data change is involved.
