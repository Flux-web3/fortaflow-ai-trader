# FFB-106 — MAVI provider qualification, commercial rights, coverage and cost (30 Nov 2026)

**Status: partial — blocked on owner and vendor evidence.**

- No provider is approved for MAVI.
- No operation is `approved`.
- No record is `qualified`.

This is qualification research, not procurement:

- no subscription, contract, account, API key, card, credit or production feed was created, accepted or used;
- no vendor email was sent.

**Machine-readable ledger:**

- `src/lib/mavi/qualification.ts` — the contract and the validator;
- `src/lib/mavi/qualificationLedger.ts` — the data, 36 records and 9 costs;
- `src/lib/mavi/qualificationReport.ts` — the tables below.

**Tests:** `tests/mavi/qualification.test.ts`.

**Related documents:**

- [canonical-contract.md](canonical-contract.md) (FFB-105);
- [ffb-106-owner-requests.md](ffb-106-owner-requests.md), the draft questions and the MT5 export.

## 1. Evidence rules used

| Kind                                                                                        | Example                                                                      | Can support                        |
| ------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------- |
| Executed contract                                                                           | — (none exists)                                                              | `approved`                         |
| Proposed agreement, vendor statement, vendor quote, published terms, preliminary indication | Market History proposal of 30 Nov; LMAX reply of 23 Nov; CME email of 24 Nov | at most `conditional`, or `denied` |
| Public documentation                                                                        | CME contract-spec pages; MQL5 docs; LMAX/LBMA/CFTC pages                     | facts about products, never rights |
| Search snippet                                                                              | CME fee list (the PDF was unreadable)                                        | a fact flagged as a snippet        |
| Internal record                                                                             | the Governance Register, where an email was not re-read                      | facts, marked as such              |
| API key, sample download, synthetic fixture                                                 | —                                                                            | nothing (AC-14)                    |

**How sources were read (30 Nov 2026):**

- Vendor sites do not resolve from this build's network (DNS). The pages were therefore read through a rendering fetch service (TinyFish): CME, LMAX, Twelve Data, FinFeed, CoinAPI, LBMA, CFTC and MQL5.
- PDFs did not render: the LMAX data dictionary and Flow directory, and the CME fee lists.
- Tickmill blocked automated access.
- Anything not read is `unknown` or a named blocker.

## 2. Baseline re-verified before this work

| Item   | Verified state (30 Nov)                                                                                                                  |
| ------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| PR #30 | Draft, open, not merged; head `86c1a91`; base `…-research-workspace`; CI run 45991982048 success                                         |
| PR #31 | Draft, open; head `44baddd`; base `…-strategy-builder-v1`; CI run 45993733215 success (both jobs)                                        |
| PR #32 | Draft, open; head `a6af202`; base `…-quant-reliability`; CI run 46308522642 success (both jobs); FFB-105 sources, tests and docs present |

Gate results for this branch are in the PR description. They were re-run here, not carried over.

## 3. Findings by provider

**A. Market History (SWFX via Get Market History)**

- **Two separate quotes.** They stay distinct in the ledger: `mh-option-b` and `mh-option-b-expanded`, which supersedes it.
  - **22 Nov:** Option B, $99/month, crypto spot, crypto perps and major FX (gmail `1a2053acf1b642b3`). The owner named it the preferred baseline on 24 Nov (`1a20dde8d72627cf`).
  - **30 Nov:** a proposed display licence, Option B expanded, $125/month and 150M bars (`1a22c44b7f96260a`). It adds `commodities/global` (metals, energy) and `indices/global`.
  - The 30 Nov email says replying "agreed" accepts it. **It was not answered and must not be by this task.**
- **Metals.**
  - XAUUSD (from 2003-05-05) and XAGUSD (from 2003-08-08), as 1-minute bars.
  - The data is the **bid side of SWFX CFD quotes, not exchange prices or prints**. `volume` is **quoted size, not exchange-traded volume**, and must not be labelled as traded volume to users.
  - So the metals data is a vendor's CFD quotes. It is not COMEX GC/MGC or SI/SIL, and not spot-metal market volume.
- **Rights in the proposal** (all `conditional` until accepted and reviewed):
  - display at 1 minute or coarser, inside FortaFlow only;
  - full-resolution backend processing;
  - backtests and replay over the 5-year depth;
  - export of derived results only; machine-readable bars are refused;
  - AI input with storage and training disabled;
  - attribution "Market data: Get Market History";
  - personal and commercial customer accounts, up to 500 MAU;
  - after termination, display stops and derived results remain.
  - Redistribution is `denied`.
  - Territory is **not stated**.
  - The vendor asserts its upstream SWFX rights cover this use; that is a vendor statement only.
- **Entitlement.** Personal-use FX entitlement P3D stays `pending_review`.

**B. CoinAPI / API BRICKS — FinFeed**

- **Data.** XAU/USD and XAG/USD (and EUR/USD) are **VWAP-based reference rates — not trades, not bid/ask**, with OHLC from 1 second to 10 days (`1a20e4144e837b4a`). The FinFeed page describes real-time rates as "VWAP-24H". There is no volume.
- **MAVI role:** a reference price only.
- **Rights — vendor statement.** Derived display and backend storage/backtesting are "generally" fine if users cannot reconstruct raw or near-raw data. There is no SaaS addendum, no output thresholds, and rights end on termination (`1a20851c05a01937`, `1a20cd5a503f681a`).
- **Rights — published terms.** The Customer Agreement (effective 2025-08-18) §1.2 grants use "for your internal business purposes only". **This conflicts with the vendor statement and needs legal review.**
- **Cost.** CoinAPI self-service plans are $79, $249 or $599/month. FinFeed pricing was not stated.
- **Not used.** The $25 evaluation credits require an account, API key and card, so they were not used.

**C. Twelve Data**

- **Conflict.**
  - 23 Nov: Venture covers historical processing, storage and backtesting, but not live charts (`1a20968d0c50b60b`).
  - 24 Nov: historical customer backtesting/replay and non-live charts require **Enterprise** (`1a20de7830b612ee`).
  - Backtesting and replay are therefore `pending_review`; the owner's 29 Nov follow-up is unanswered.
- **Published pricing page** (30 Nov):
  - Venture $149, $299 or $499; Enterprise **from $1,099/month**;
  - "Price data for regions outside the United States needs additional approval for commercial use" — this contradicts the email's "No different terms";
  - redistribution needs a separate agreement.
- **Catalogue.** XAU/USD "Gold Spot" and XAG/USD "Silver Spot", with no source, side or volume semantics. Raw data must be deleted within 30 days of cancellation.

**D. LMAX — three products, kept apart**

- **Real-time** (market-data-access page):
  - L1 top of book, L2 aggregated depth and ITCH full depth; L3 is historical only;
  - FIX, Java/.NET, REST and ITCH;
  - updates at 1, 10 or 100 ms.
- **Flow Trade data:** "Executed trade volumes with timestamp, side, venue, and ccy".
  - Delay: **5 min for majors, 30 min for EM currencies** (confirmed on the current page).
  - No trade price is listed.
  - `side` is not documented as aggressor side.
  - Premium and Premium Plus are 8-hour aggregates, with a passive/aggressive split in Premium Plus.
  - Whether XAU/XAG are in Flow, and in which delay class, is **unconfirmed**.
- **Historical:** intraday and T+1, with 10+ years across the venue.
- **Rights (23 Nov):** non-display use, derived charts, analytics and alerts are fine "as long as there is no direct redistribution and data cannot be reverse engineered". Retention is 3 months standard. → `conditional`.
- **Open:** there is no quote; the coverage attachment and data dictionary PDFs could not be read; LMAX asked for entity details.

**E. CME Group / COMEX**

- **Contract specifications** were verified on CME's pages on 30 Nov (§5).
- **Licensing:**
  - CME does **not license individuals**: a registered institution and UBO are required (`1a20261b004d9dfb`).
  - On 24 Nov CME said Nigerian companies are accepted. Its preliminary view is "Retail Pre and Post Trade", a variable fee with a **minimum $12,500 per quarter per DCM** (`1a20df4af59b6f09`). 6E is on CME and GC/MGC/SI/SIL are on COMEX, so that is **at least $25,000/quarter** before non-display fees.
  - **Non-display Category C** (C2 = Research and Analysis): $363 (1 application), $486 or $609 per licensee group, from a search snippet of the June 2026 fee list. The period and per-exchange basis could not be read. Retail display entitlement is not assumed to cover server-side computation (AC-9).
- **FX Tape+:**
  - It consolidates **four CME Group CLOBs — CME FX futures, EBS Market, FX Link and FX Spot+**: real-time over a WebSocket API (JSON), historical via DataMine ("coming soon" on the page).
  - **It is not a global OTC tape.**
  - Earlier client documentation listed 10 pair identifiers, including EURUSD, at about 250 ms.
  - The 55-pair historical FX price series is a separate, price-only product (AC-2).
- **Not done:** no SKU, field list or DataMine file was verified with CME (AC-3 open).

**F. LBMA / Nasdaq, ICE IBA, CFTC**

- **LBMA Trade Data** (run by Nasdaq):
  - daily **T+1** traded and open volume, plus weekly reports;
  - split into spot, swaps/forwards, options and lease/loan/deposits;
  - aggregated member reports;
  - "open volume" sums unmatured trades without netting, so it is not open interest.
  - It is context, not an intraday feed.
  - There is no Nasdaq reply.
- **LBMA Gold/Silver Price** (ICE IBA): public dissemination is not permitted. Third-party use needs a redistribution licence, monthly reporting and per-client pre-approval (`1a2082e7dc886897`). → Customer display and redistribution `denied`.
- **CFTC COT:**
  - Released 3:30 p.m. ET, usually Friday, with Tuesday's data.
  - **The official 2026 schedule is weekly through 28 Dec 2026**, so semiweekly publication is treated as planned, not operational (AC-11).
  - Ingestion uses the actual release timestamp.
  - It is delayed positioning context.

**G. Actual broker MT5 — blocked**

- **What is known:**
  - The only read-only broker enquiry is Tickmill ticket 51742116690, which has an automated acknowledgement only; the owner's follow-up of 29 Nov is unanswered.
  - The owner has **not confirmed the intended broker, exact server or exact symbols**.
- **What could not be checked:**
  - Tickmill's site refuses automated reading.
  - Account-credential emails were deliberately not opened.
  - No MT5 terminal is reachable from this build.
- **What MQL5 documents:** `tick_volume` is "Tick volume" and `real_volume` is "Trade volume". `TICK_FLAG_BUY` is "a tick is a result of a buy deal", which is not documented as aggressor side for broker CFDs.
- **Request:** the exact export needed is in [ffb-106-owner-requests.md](ffb-106-owner-requests.md) §1. All broker specifications remain unverified; the FFB-105 broker fixtures remain synthetic.

## 4. Findings by instrument

| Instrument | Best technically documented activity source (not approved)                                                                                                      | Futures reference                                                       | Context                                                           | Unavailable today                                                              |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| **EURUSD** | LMAX real-time book (depth, quoted size, quote activity); LMAX Flow venue trade flow (5-min delay); Market History SWFX bid quotes (quoted size, quote updates) | CME 6E (spec verified; dataset/rights blocked); FX Tape+ (4 CLOBs only) | CFTC COT (weekly)                                                 | Executed EURUSD spot volume beyond one venue; CVD; footprint; transaction VWAP |
| **XAUUSD** | Market History SWFX CFD bid quotes (quoted size only); LMAX book if XAU coverage is confirmed                                                                   | COMEX GC, MGC (specs verified; dataset/rights blocked)                  | LBMA Trade Data (T+1); LBMA Gold Price (display denied); COT GC   | Spot-gold executed volume; aggressor side; CVD; footprint                      |
| **XAGUSD** | Market History SWFX CFD bid quotes (quoted size only); LMAX book if XAG coverage is confirmed                                                                   | COMEX SI, SIL (specs verified; dataset/rights blocked)                  | LBMA Trade Data (T+1); LBMA Silver Price (display denied); COT SI | Spot-silver executed volume; aggressor side; CVD; footprint                    |

**Minimum requirements per feature**

These are enforced by `featureSupport`. Rights are always separate.

| Feature                                            | Requirement                                                                                   |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| Transaction VWAP                                   | Executed trade **prices and quantities** at per-trade or interval granularity                 |
| CVD                                                | Executed quantities plus an aggressor side that is **documented and fixture-validated**       |
| Footprint                                          | The CVD requirements plus per-trade price/quantity granularity                                |
| Depth / imbalance                                  | A multi-level book (a quoted size is not depth)                                               |
| Relative activity                                  | A same-source, same-instrument activity measure and a sourced history window for the baseline |
| Delayed or context data (daily, weekly, benchmark) | Never satisfies an intraday feature                                                           |

**Result: no source supports CVD, footprint or transaction VWAP today.**

## 5. CME/COMEX specifications (read on cmegroup.com, 30 Nov 2026)

| Contract | Unit          | Quotation   | Tick (value)    | Globex hours (CT)                 | Listed                                                          | Termination                                       | Rulebook  |
| -------- | ------------- | ----------- | --------------- | --------------------------------- | --------------------------------------------------------------- | ------------------------------------------------- | --------- |
| 6E       | 125,000 EUR   | USD per EUR | 0.00005 ($6.25) | Sun–Fri 17:00–16:00, 60-min break | Quarterly ×20 + serial 16 months                                | 9:16 CT, 2 business days before the 3rd Wednesday | —         |
| GC       | 100 troy oz   | USD per oz  | 0.10 ($10.00)   | Sun–Fri 17:00–16:00, 60-min break | 26 consecutive months + Jun/Dec within 72 months                | 12:30 CT, 3rd last business day                   | COMEX 113 |
| MGC      | 10 troy oz    | USD per oz  | 0.10 ($1.00)    | as GC                             | Feb/Apr/Jun/Aug/Oct/Dec within 24 months                        | 3rd last business day (no time published)         | COMEX 120 |
| SI       | 5,000 troy oz | USD per oz  | 0.005 ($25.00)  | as GC                             | 26 consecutive months + Jul/Dec within 60 months                | 12:25 CT, 3rd last business day                   | COMEX 112 |
| SIL      | 1,000 troy oz | USD per oz  | 0.005 ($5.00)   | as GC                             | 3 consecutive months + Jan/Mar/May/Jul/Sep/Dec within 12 months | 3rd last business day (no time published)         | COMEX 121 |

All five are deliverable contracts.

**FFB-105 changes** (stacked):

- `REFERENCE_PRODUCTS` now holds these values as `verified` with the CME URL.
- The fixtures take their ticks from the templates.
- Illustrative last-trade instants were corrected to the rules (e.g. GC Dec-26 is 29 Dec, 12:30 CT). They stay `unverified`, because the exchange holiday calendar is not modelled.
- Futures notional on these fixtures now reports `verified` basis.

## 6. FFB-106 acceptance criteria

| AC                                                                                                                      | Outcome                                              | Evidence                                                                                                           |
| ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| 1 Matrix covers market × instrument × source/venue × product × fields × cadence/latency × history × channel × territory | **Met (structure); many cells unknown**              | Ledger schema and validator; `schema` tests; generated tables below                                                |
| 2 FX Tape+ = four CLOBs; 55-pair pricing ≠ Tape+ volume                                                                 | **Met**                                              | `cme-fx-tape-plus-eurusd` (venue set read on CME's page), `cme-historical-fx-55-eurusd`; AC-2 test                 |
| 3 CME SKU, DataMine files, coverage, fields, price, entitlement verified with the vendor before procurement             | **Open — blocked**                                   | CME requires an incorporated entity; no SKU/field/file verification; recorded as blockers                          |
| 4 LMAX real-time vs Flow; published delays                                                                              | **Met (EURUSD); open for metals**                    | Separate records; 5/30-min delays confirmed on the current page; metals' delay class unknown; AC-4 test            |
| 5 Trade side verified before use as aggressor                                                                           | **Met (as a control); no source verified**           | `aggressorSide` is never `verified`; CVD/footprint unavailable; test                                               |
| 6 MT5 captured for the actual broker, server, symbol and timeframe; tick/real volume profiled                           | **Blocked — owner input**                            | MT5 records `blocked`; validator forces it; export script in owner-requests §1                                     |
| 7 GC/MGC metadata confirmed; XAUUSD broker specs verified separately                                                    | **GC/MGC met; broker part blocked**                  | CME pages (§5), `REFERENCE_PRODUCTS` verified; broker record blocked; test                                         |
| 8 Rights matrix covers all operations and terms                                                                         | **Met (structure); most rights unknown/conditional** | 12 VIE operations + 9 terms on every record; validator and tests                                                   |
| 9 CME non-display rights and fees checked                                                                               | **Partly met**                                       | Category C fee (snippet) and derived-data minimum recorded separately; formal fee list and licence not obtained    |
| 10 LBMA and COT are context, not intraday                                                                               | **Met**                                              | `context_only`; intraday features refused; test                                                                    |
| 11 CFTC semiweekly is planned until operational; actual release timestamps                                              | **Met**                                              | Official 2026 schedule weekly; `releasePolicy: actual_release_timestamp`; test                                     |
| 12 Cost model includes minimums, packages, derived/non-display, users, concurrency, support, retention, termination     | **Met (structure); most components not quoted**      | 9 dated costs with basis and components; $99 vs $125 distinct; test                                                |
| 13 Source disabled for customer-facing MAVI until written permission for the exact tuple                                | **Met**                                              | `customerFacingAllowed` is false for every record and operation; the ledger is not imported by runtime code; tests |
| 14 An API key or sample never changes entitlement state                                                                 | **Met**                                              | `stateAfterEvidence` ignores `api_access`/`sample_download`; test                                                  |

**FFB-106 overall:** the structure and controls are in place, and AC 2, 5, 10, 11, 13 and 14 are met. AC 3 and 6 are **blocked**; AC 4, 7 and 9 are **partly met**. It is **not Done or Verified**.

**FFB-107 stays blocked** until:

1. FFB-105 is formally approved;
2. a source has written rights and verified exact coverage;
3. the commercial and technical gates pass.

## 7. Remaining blockers, in dependency order

1. **Owner:** confirm the intended MT5 broker, server and symbols, and run the read-only export (owner-requests §1).
2. **Owner:** decide whether to pursue the Market History expanded proposal.
   - Legal review is needed first.
   - **Do not reply "agreed" until that review is complete.**
   - Territory is missing from the proposal.
3. **Entity:** incorporation and UBO, needed for CME and also requested by LMAX.
4. **Vendors** (draft questions in owner-requests §2):
   - LMAX: XAU/XAG coverage, Flow delay class, side semantics, quote;
   - Twelve Data: a consolidated written position;
   - CoinAPI: the §1.2 conflict;
   - CME: SKU and fields;
   - Nasdaq: LBMA Trade Data terms.
5. **Network:** vendor hosts are DNS-blocked in this build; PDFs (LMAX dictionary, CME fee lists) need manual reading.

## 8. Generated ledger tables

<!-- BEGIN GENERATED: qualification ledger -->

_Generated from `src/lib/mavi/qualificationLedger.ts` (ledger as of 2026-11-30). Do not edit by hand._

### Coverage by instrument

| Instrument | Record                        | Provider / product                                                                                                                                                               | Venue / scope                                                                              | Symbol                                                      | Price / quantity semantics                                                                                   | Timing                       | History                                                                                                        | Status       |
| ---------- | ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------- | ------------ |
| EURUSD     | `mh-swfx-eurusd`              | Get Market History — Display licence — Option B (fx/global); original $99 quote, now within the expanded $125 proposal                                                           | SWFX (single_venue)                                                                        | unknown                                                     | Bid side of SWFX quotes (bid-only, not bid/ask); volume = quoted size; trade_count = quote-update count      | intraday_historical          | Full 5-year Option B depth                                                                                     | conditional  |
| EURUSD     | `finfeed-ref-eurusd`          | API BRICKS LTD (CoinAPI / FinFeedAPI) — FinFeedAPI Currencies API                                                                                                                | FinFeed VWAP reference-rate composite (vendor_composite)                                   | EUR/USD                                                     | VWAP-based reference rate (real-time: VWAP-24H); not trades, not bid/ask; No volume                          | real_time                    | unknown                                                                                                        | conditional  |
| EURUSD     | `twelvedata-eurusd`           | Twelve Data — Business plan (Enterprise) — FX/commodities time series                                                                                                            | Twelve Data composite (source not disclosed) (vendor_composite)                            | EUR/USD                                                     | Catalogue names the series 'Spot' without a source or side; unknown                                          | real_time                    | unknown                                                                                                        | conditional  |
| EURUSD     | `lmax-rt-eurusd`              | LMAX Group — LMAX Exchange real-time market data (Level 1 / Level 2 / ITCH)                                                                                                      | LMAX Exchange CLOB (LD4, NY4, TY3, SG1) (single_venue)                                     | unknown                                                     | Firm limit-order prices from the venue's CLOB; unknown                                                       | real_time, delay 0s          | unknown                                                                                                        | blocked      |
| EURUSD     | `lmax-flow-eurusd`            | LMAX Group — LMAX Quant/Flow — Trade data                                                                                                                                        | LMAX Exchange CLOBs (London, New York, Tokyo) (single_venue)                               | unknown                                                     | unknown; unknown                                                                                             | delayed_intraday, delay 300s | unknown                                                                                                        | blocked      |
| EURUSD     | `lmax-premium-plus-eurusd`    | LMAX Group — LMAX Quant/Flow — Premium Plus                                                                                                                                      | LMAX Exchange CLOBs (London, New York, Tokyo) (single_venue)                               | unknown                                                     | unknown; unknown                                                                                             | aggregated_intraday          | unknown                                                                                                        | blocked      |
| EURUSD     | `lmax-hist-eurusd`            | LMAX Group — LMAX historical market data (intraday and T+1 delivery)                                                                                                             | LMAX Exchange CLOB (single_venue)                                                          | unknown                                                     | unknown; unknown                                                                                             | intraday_historical          | 10+ years (800 TB) across the venue; per-instrument depth not stated                                           | blocked      |
| EURUSD     | `cme-6e-eurusd`               | CME Group — 6E futures market data (CME Globex real-time / DataMine historical; SKU not selected)                                                                                | CME (CME Globex) (exchange_contract)                                                       | 6E (CME Globex product code)                                | USD and cents per EUR; 125,000 EUR; tick 0.00005 = $6.25; contracts                                          | real_time                    | unknown                                                                                                        | blocked      |
| EURUSD     | `cme-fx-tape-plus-eurusd`     | CME Group — FX Tape+                                                                                                                                                             | FX Tape+ (four CME Group CLOBs) (venue_set: CME FX futures, EBS Market, FX Link, FX Spot+) | EURUSD (one of 10 pair identifiers in client documentation) | unknown; unknown                                                                                             | real_time                    | DataMine catalogue entry 30 Mar–20 Oct 2026 (776 files) when checked; product page says DataMine 'coming soon' | blocked      |
| EURUSD     | `cme-historical-fx-55-eurusd` | CME Group — Historical FX price series (55 pairs) — separate from FX Tape+                                                                                                       | CME Group historical FX pricing product (vendor_composite)                                 | unknown                                                     | Price series only; unknown                                                                                   | intraday_historical          | unknown                                                                                                        | blocked      |
| EURUSD     | `cftc-cot-6e-eurusd`          | U.S. Commodity Futures Trading Commission — Commitments of Traders (Futures Only / Futures and Options Combined)                                                                 | CFTC report for 6E (regulatory_report)                                                     | unknown                                                     | unknown; unknown                                                                                             | weekly                       | unknown                                                                                                        | context_only |
| EURUSD     | `mt5-broker-eurusd`           | Intended MT5 broker — not confirmed (Tickmill ticket 51742116690 is the only read-only enquiry) — MT5 symbol data from the owner's terminal (CopyRates / CopyTicks / SymbolInfo) | Broker MT5 server (exact server not supplied) (broker_server)                              | unknown                                                     | unknown; tick_volume = tick count; real_volume = 'Trade volume' (meaning per broker unvalidated)             | intraday_historical          | unknown                                                                                                        | blocked      |
| XAUUSD     | `mh-swfx-xauusd`              | Get Market History — Display licence — Option B, expanded scope (commodities/global)                                                                                             | SWFX (single_venue)                                                                        | XAUUSD                                                      | Bid side of SWFX CFD quotes, not exchange prices or prints; volume = quoted size, not exchange-traded volume | intraday_historical          | From 2003-05-05; licensed depth up to 5 years                                                                  | conditional  |
| XAUUSD     | `finfeed-ref-xauusd`          | API BRICKS LTD (CoinAPI / FinFeedAPI) — FinFeedAPI Currencies API                                                                                                                | FinFeed VWAP reference-rate composite (vendor_composite)                                   | XAU/USD                                                     | VWAP-based reference rate (real-time: VWAP-24H); not trades, not bid/ask; No volume                          | real_time                    | unknown                                                                                                        | conditional  |
| XAUUSD     | `twelvedata-xauusd`           | Twelve Data — Business plan (Enterprise) — FX/commodities time series                                                                                                            | Twelve Data composite (source not disclosed) (vendor_composite)                            | XAU/USD                                                     | Catalogue names the series 'Spot' without a source or side; unknown                                          | real_time                    | unknown                                                                                                        | conditional  |
| XAUUSD     | `lmax-rt-xauusd`              | LMAX Group — LMAX Exchange real-time market data (Level 1 / Level 2 / ITCH)                                                                                                      | LMAX Exchange CLOB (LD4, NY4, TY3, SG1) (single_venue)                                     | unknown                                                     | Firm limit-order prices from the venue's CLOB; unknown                                                       | real_time, delay 0s          | unknown                                                                                                        | blocked      |
| XAUUSD     | `lmax-flow-xauusd`            | LMAX Group — LMAX Quant/Flow — Trade data                                                                                                                                        | LMAX Exchange CLOBs (London, New York, Tokyo) (single_venue)                               | unknown                                                     | unknown; unknown                                                                                             | delayed_intraday             | unknown                                                                                                        | blocked      |
| XAUUSD     | `lmax-hist-xauusd`            | LMAX Group — LMAX historical market data (intraday and T+1 delivery)                                                                                                             | LMAX Exchange CLOB (single_venue)                                                          | unknown                                                     | unknown; unknown                                                                                             | intraday_historical          | 10+ years (800 TB) across the venue; per-instrument depth not stated                                           | blocked      |
| XAUUSD     | `cme-gc-xauusd`               | CME Group — GC futures market data (CME Globex real-time / DataMine historical; SKU not selected)                                                                                | COMEX (CME Globex) (exchange_contract)                                                     | GC (CME Globex product code)                                | USD and cents per troy oz; 100 oz; tick 0.10 = $10.00; contracts                                             | real_time                    | unknown                                                                                                        | blocked      |
| XAUUSD     | `cme-mgc-xauusd`              | CME Group — MGC futures market data (CME Globex real-time / DataMine historical; SKU not selected)                                                                               | COMEX (CME Globex) (exchange_contract)                                                     | MGC (CME Globex product code)                               | USD and cents per troy oz; 10 oz; tick 0.10 = $1.00; contracts                                               | real_time                    | unknown                                                                                                        | blocked      |
| XAUUSD     | `lbma-trade-data-xauusd`      | Nasdaq (LBMA Trade Data, owned by LBMA) — LBMA Trade Data — daily and weekly reporting                                                                                           | Loco London / Loco Zurich OTC (LBMA member reports) (member_reports)                       | unknown                                                     | unknown; unknown                                                                                             | daily_t_plus_1               | unknown                                                                                                        | context_only |
| XAUUSD     | `ice-iba-lbma-price-xauusd`   | ICE Benchmark Administration — LBMA Gold Price                                                                                                                                   | ICE Benchmark Administration auction (benchmark_administrator)                             | unknown                                                     | Benchmark price administered by IBA; unknown                                                                 | scheduled_benchmark          | unknown                                                                                                        | context_only |
| XAUUSD     | `cftc-cot-gc-xauusd`          | U.S. Commodity Futures Trading Commission — Commitments of Traders (Futures Only / Futures and Options Combined)                                                                 | CFTC report for GC (regulatory_report)                                                     | unknown                                                     | unknown; unknown                                                                                             | weekly                       | unknown                                                                                                        | context_only |
| XAUUSD     | `mt5-broker-xauusd`           | Intended MT5 broker — not confirmed (Tickmill ticket 51742116690 is the only read-only enquiry) — MT5 symbol data from the owner's terminal (CopyRates / CopyTicks / SymbolInfo) | Broker MT5 server (exact server not supplied) (broker_server)                              | unknown                                                     | unknown; tick_volume = tick count; real_volume = 'Trade volume' (meaning per broker unvalidated)             | intraday_historical          | unknown                                                                                                        | blocked      |
| XAGUSD     | `mh-swfx-xagusd`              | Get Market History — Display licence — Option B, expanded scope (commodities/global)                                                                                             | SWFX (single_venue)                                                                        | XAGUSD                                                      | Bid side of SWFX CFD quotes, not exchange prices or prints; volume = quoted size, not exchange-traded volume | intraday_historical          | From 2003-08-08; licensed depth up to 5 years                                                                  | conditional  |
| XAGUSD     | `finfeed-ref-xagusd`          | API BRICKS LTD (CoinAPI / FinFeedAPI) — FinFeedAPI Currencies API                                                                                                                | FinFeed VWAP reference-rate composite (vendor_composite)                                   | XAG/USD                                                     | VWAP-based reference rate (real-time: VWAP-24H); not trades, not bid/ask; No volume                          | real_time                    | unknown                                                                                                        | conditional  |
| XAGUSD     | `twelvedata-xagusd`           | Twelve Data — Business plan (Enterprise) — FX/commodities time series                                                                                                            | Twelve Data composite (source not disclosed) (vendor_composite)                            | XAG/USD                                                     | Catalogue names the series 'Spot' without a source or side; unknown                                          | real_time                    | unknown                                                                                                        | conditional  |
| XAGUSD     | `lmax-rt-xagusd`              | LMAX Group — LMAX Exchange real-time market data (Level 1 / Level 2 / ITCH)                                                                                                      | LMAX Exchange CLOB (LD4, NY4, TY3, SG1) (single_venue)                                     | unknown                                                     | Firm limit-order prices from the venue's CLOB; unknown                                                       | real_time, delay 0s          | unknown                                                                                                        | blocked      |
| XAGUSD     | `lmax-flow-xagusd`            | LMAX Group — LMAX Quant/Flow — Trade data                                                                                                                                        | LMAX Exchange CLOBs (London, New York, Tokyo) (single_venue)                               | unknown                                                     | unknown; unknown                                                                                             | delayed_intraday             | unknown                                                                                                        | blocked      |
| XAGUSD     | `lmax-hist-xagusd`            | LMAX Group — LMAX historical market data (intraday and T+1 delivery)                                                                                                             | LMAX Exchange CLOB (single_venue)                                                          | unknown                                                     | unknown; unknown                                                                                             | intraday_historical          | 10+ years (800 TB) across the venue; per-instrument depth not stated                                           | blocked      |
| XAGUSD     | `cme-si-xagusd`               | CME Group — SI futures market data (CME Globex real-time / DataMine historical; SKU not selected)                                                                                | COMEX (CME Globex) (exchange_contract)                                                     | SI (CME Globex product code)                                | USD and cents per troy oz; 5,000 oz; tick 0.005 = $25.00; contracts                                          | real_time                    | unknown                                                                                                        | blocked      |
| XAGUSD     | `cme-sil-xagusd`              | CME Group — SIL futures market data (CME Globex real-time / DataMine historical; SKU not selected)                                                                               | COMEX (CME Globex) (exchange_contract)                                                     | SIL (CME Globex product code)                               | USD and cents per troy oz; 1,000 oz; tick 0.005 = $5.00; contracts                                           | real_time                    | unknown                                                                                                        | blocked      |
| XAGUSD     | `lbma-trade-data-xagusd`      | Nasdaq (LBMA Trade Data, owned by LBMA) — LBMA Trade Data — daily and weekly reporting                                                                                           | Loco London / Loco Zurich OTC (LBMA member reports) (member_reports)                       | unknown                                                     | unknown; unknown                                                                                             | daily_t_plus_1               | unknown                                                                                                        | context_only |
| XAGUSD     | `ice-iba-lbma-price-xagusd`   | ICE Benchmark Administration — LBMA Silver Price                                                                                                                                 | ICE Benchmark Administration auction (benchmark_administrator)                             | unknown                                                     | Benchmark price administered by IBA; unknown                                                                 | scheduled_benchmark          | unknown                                                                                                        | context_only |
| XAGUSD     | `cftc-cot-si-xagusd`          | U.S. Commodity Futures Trading Commission — Commitments of Traders (Futures Only / Futures and Options Combined)                                                                 | CFTC report for SI (regulatory_report)                                                     | unknown                                                     | unknown; unknown                                                                                             | weekly                       | unknown                                                                                                        | context_only |
| XAGUSD     | `mt5-broker-xagusd`           | Intended MT5 broker — not confirmed (Tickmill ticket 51742116690 is the only read-only enquiry) — MT5 symbol data from the owner's terminal (CopyRates / CopyTicks / SymbolInfo) | Broker MT5 server (exact server not supplied) (broker_server)                              | unknown                                                     | unknown; tick_volume = tick count; real_volume = 'Trade volume' (meaning per broker unvalidated)             | intraday_historical          | unknown                                                                                                        | blocked      |

### Rights by operation

Legend: ✅ approved · ◐ conditional · … pending review · ? unknown · ⛔ denied · ⌛ expired · ✖ revoked.

| Record                        | ingest    | process   | store     | replay    | derive    | backtest  | alert     | display_personal | display_customer | export    | redistribute | ai_process | territory                                                                                                                        |
| ----------------------------- | --------- | --------- | --------- | --------- | --------- | --------- | --------- | ---------------- | ---------------- | --------- | ------------ | ---------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `mh-swfx-eurusd`              | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.          | ◐ cond.          | ◐ cond.   | ⛔ denied    | ◐ cond.    | unknown                                                                                                                          |
| `mh-swfx-xauusd`              | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.          | ◐ cond.          | ◐ cond.   | ⛔ denied    | ◐ cond.    | unknown                                                                                                                          |
| `mh-swfx-xagusd`              | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.          | ◐ cond.          | ◐ cond.   | ⛔ denied    | ◐ cond.    | unknown                                                                                                                          |
| `finfeed-ref-eurusd`          | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.          | ◐ cond.          | ⛔ denied | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `finfeed-ref-xauusd`          | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.          | ◐ cond.          | ⛔ denied | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `finfeed-ref-xagusd`          | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.          | ◐ cond.          | ⛔ denied | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `twelvedata-eurusd`           | ◐ cond.   | ◐ cond.   | ◐ cond.   | … pending | ◐ cond.   | … pending | ? unknown | ◐ cond.          | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | Published: non-US price data needs additional approval for commercial use (email of 23 Nov said 'No different terms' — conflict) |
| `twelvedata-xauusd`           | ◐ cond.   | ◐ cond.   | ◐ cond.   | … pending | ◐ cond.   | … pending | ? unknown | ◐ cond.          | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | Published: non-US price data needs additional approval for commercial use (email of 23 Nov said 'No different terms' — conflict) |
| `twelvedata-xagusd`           | ◐ cond.   | ◐ cond.   | ◐ cond.   | … pending | ◐ cond.   | … pending | ? unknown | ◐ cond.          | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | Published: non-US price data needs additional approval for commercial use (email of 23 Nov said 'No different terms' — conflict) |
| `lmax-rt-eurusd`              | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-rt-xauusd`              | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-rt-xagusd`              | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-flow-eurusd`            | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-flow-xauusd`            | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-flow-xagusd`            | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-premium-plus-eurusd`    | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-hist-eurusd`            | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-hist-xauusd`            | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `lmax-hist-xagusd`            | ◐ cond.   | ◐ cond.   | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown | ◐ cond.   | ? unknown        | ◐ cond.          | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `cme-6e-eurusd`               | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `cme-fx-tape-plus-eurusd`     | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `cme-historical-fx-55-eurusd` | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `cme-gc-xauusd`               | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `cme-mgc-xauusd`              | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `cme-si-xagusd`               | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `cme-sil-xagusd`              | … pending | … pending | … pending | … pending | … pending | … pending | … pending | ? unknown        | … pending        | … pending | ? unknown    | … pending  | Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals                      |
| `lbma-trade-data-xauusd`      | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `lbma-trade-data-xagusd`      | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `ice-iba-lbma-price-xauusd`   | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ⛔ denied        | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `ice-iba-lbma-price-xagusd`   | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ⛔ denied        | ? unknown | ⛔ denied    | ? unknown  | unknown                                                                                                                          |
| `cftc-cot-6e-eurusd`          | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `cftc-cot-gc-xauusd`          | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `cftc-cot-si-xagusd`          | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `mt5-broker-eurusd`           | … pending | … pending | … pending | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `mt5-broker-xauusd`           | … pending | … pending | … pending | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |
| `mt5-broker-xagusd`           | … pending | … pending | … pending | ? unknown | ? unknown | ? unknown | ? unknown | ? unknown        | ? unknown        | ? unknown | ? unknown    | ? unknown  | unknown                                                                                                                          |

### Technical feature support (rights are separate)

`yes` = supported by documented capabilities; `potential` = plausible but not verified against the dataset's documentation; `—` = unavailable.

| Record                        | broker_tick_activity | executed_volume | venue_trade_flow | quote_activity | quoted_size | vwap_reference | order_book_depth | open_interest | aggregated_turnover | positioning_context | transaction_vwap | cvd | footprint | depth_imbalance | relative_activity |
| ----------------------------- | -------------------- | --------------- | ---------------- | -------------- | ----------- | -------------- | ---------------- | ------------- | ------------------- | ------------------- | ---------------- | --- | --------- | --------------- | ----------------- |
| `mh-swfx-eurusd`              | —                    | —               | —                | yes            | yes         | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | yes               |
| `mh-swfx-xauusd`              | —                    | —               | —                | —              | yes         | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `mh-swfx-xagusd`              | —                    | —               | —                | —              | yes         | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `finfeed-ref-eurusd`          | —                    | —               | —                | —              | —           | yes            | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `finfeed-ref-xauusd`          | —                    | —               | —                | —              | —           | yes            | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `finfeed-ref-xagusd`          | —                    | —               | —                | —              | —           | yes            | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `twelvedata-eurusd`           | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `twelvedata-xauusd`           | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `twelvedata-xagusd`           | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `lmax-rt-eurusd`              | —                    | —               | —                | yes            | yes         | —              | yes              | —             | —                   | —                   | —                | —   | —         | yes             | —                 |
| `lmax-rt-xauusd`              | —                    | —               | —                | yes            | yes         | —              | yes              | —             | —                   | —                   | —                | —   | —         | yes             | —                 |
| `lmax-rt-xagusd`              | —                    | —               | —                | yes            | yes         | —              | yes              | —             | —                   | —                   | —                | —   | —         | yes             | —                 |
| `lmax-flow-eurusd`            | —                    | —               | yes              | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `lmax-flow-xauusd`            | —                    | —               | yes              | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `lmax-flow-xagusd`            | —                    | —               | yes              | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `lmax-premium-plus-eurusd`    | —                    | —               | yes              | —              | —           | —              | —                | —             | —                   | yes                 | —                | —   | —         | —               | —                 |
| `lmax-hist-eurusd`            | —                    | —               | —                | yes            | yes         | —              | yes              | —             | —                   | —                   | —                | —   | —         | yes             | yes               |
| `lmax-hist-xauusd`            | —                    | —               | —                | yes            | yes         | —              | yes              | —             | —                   | —                   | —                | —   | —         | yes             | yes               |
| `lmax-hist-xagusd`            | —                    | —               | —                | yes            | yes         | —              | yes              | —             | —                   | —                   | —                | —   | —         | yes             | yes               |
| `cme-6e-eurusd`               | —                    | potential       | —                | —              | —           | —              | potential        | potential     | —                   | —                   | —                | —   | —         | potential       | —                 |
| `cme-fx-tape-plus-eurusd`     | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `cme-historical-fx-55-eurusd` | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `cme-gc-xauusd`               | —                    | potential       | —                | —              | —           | —              | potential        | potential     | —                   | —                   | —                | —   | —         | potential       | —                 |
| `cme-mgc-xauusd`              | —                    | potential       | —                | —              | —           | —              | potential        | potential     | —                   | —                   | —                | —   | —         | potential       | —                 |
| `cme-si-xagusd`               | —                    | potential       | —                | —              | —           | —              | potential        | potential     | —                   | —                   | —                | —   | —         | potential       | —                 |
| `cme-sil-xagusd`              | —                    | potential       | —                | —              | —           | —              | potential        | potential     | —                   | —                   | —                | —   | —         | potential       | —                 |
| `lbma-trade-data-xauusd`      | —                    | —               | —                | —              | —           | —              | —                | —             | yes                 | —                   | —                | —   | —         | —               | —                 |
| `lbma-trade-data-xagusd`      | —                    | —               | —                | —              | —           | —              | —                | —             | yes                 | —                   | —                | —   | —         | —               | —                 |
| `ice-iba-lbma-price-xauusd`   | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `ice-iba-lbma-price-xagusd`   | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `cftc-cot-6e-eurusd`          | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | yes                 | —                | —   | —         | —               | —                 |
| `cftc-cot-gc-xauusd`          | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | yes                 | —                | —   | —         | —               | —                 |
| `cftc-cot-si-xagusd`          | —                    | —               | —                | —              | —           | —              | —                | —             | —                   | yes                 | —                | —   | —         | —               | —                 |
| `mt5-broker-eurusd`           | yes                  | —               | —                | yes            | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `mt5-broker-xauusd`           | yes                  | —               | —                | yes            | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |
| `mt5-broker-xagusd`           | yes                  | —               | —                | yes            | —           | —              | —                | —             | —                   | —                   | —                | —   | —         | —               | —                 |

### Costs

| Cost                    | Provider / product                                                                           | Amount     | Period  | Basis                  | Quoted     | Accepted | Scope                                                                                                                                                      |
| ----------------------- | -------------------------------------------------------------------------------------------- | ---------- | ------- | ---------------------- | ---------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `mh-option-b`           | Get Market History — Display licence Option B (crypto spot, crypto perps, major FX)          | USD 99     | month   | vendor_quote           | 2026-11-22 | no       | Up to 5 years history; Growth plan 100M bars/month; display licence; owner's preferred baseline (24 Nov)                                                   |
| `mh-option-b-expanded`  | Get Market History — Display licence Option B, expanded scope (adds metals, energy, indices) | USD 125    | month   | proposed_agreement     | 2026-11-30 | no       | As Option B plus commodities/global and indices/global from SWFX; 150M bars/month; no fee before production (≤25 testers)                                  |
| `coinapi-self-service`  | API BRICKS LTD (CoinAPI) — CoinAPI self-service plans (crypto)                               | USD 79     | month   | vendor_quote           | 2026-11-24 | no       | Startup $79; Streamer $249; Pro $599 per month or pay-as-you-go; usage-based, not per user                                                                 |
| `finfeed-currencies`    | API BRICKS LTD (FinFeedAPI) — FinFeedAPI Currencies API                                      | not stated | unknown | vendor_quote           | 2026-11-24 | no       | Vendor: 'pricing is separate' — no figure obtained                                                                                                         |
| `twelvedata-venture`    | Twelve Data — Venture (business)                                                             | USD 149    | month   | published_price        | 2026-11-30 | no       | 610 credits/min; tiers $149/$299/$499 monthly; insufficient for the combined workflow per the 24 Nov reply                                                 |
| `twelvedata-enterprise` | Twelve Data — Enterprise (business)                                                          | USD 1099   | month   | published_price        | 2026-11-30 | no       | From $1,099/month ($912 billed yearly); 10,946–100,000 credits/min; 20% startup discount eligibility unknown                                               |
| `lmax-data`             | LMAX Group — LMAX market and Flow data                                                       | not stated | month   | vendor_quote           | 2026-11-23 | no       | Monthly recurring charge depends on granularity; no figure supplied                                                                                        |
| `cme-derived-data`      | CME Group — Derived Data License (Retail Pre and Post Trade, preliminary)                    | USD 12500  | quarter | preliminary_indication | 2026-11-24 | no       | Minimum per DCM (CME, COMEX, NYMEX, CBOT); variable; 6E needs CME, GC/MGC/SI/SIL need COMEX → at least $25,000/quarter for both                            |
| `cme-non-display-c`     | CME Group — Non-Display Category C (C2 Research and Analysis)                                | USD 363    | unknown | search_snippet         | 2026-11-30 | no       | Basic (1 application) licensee group; Premium $486; Enterprise $609 — from a snippet of the June 2026 fee list; period and per-exchange basis not readable |

<!-- END GENERATED: qualification ledger -->
