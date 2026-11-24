# Provider written-confirmation requests: tracker and templates

## Status ledger (verified 22 Nov 2026 against the owner's Gmail Sent, Drafts and Inbox)

**Reconciled account-level status (22 Nov 2026).** Gmail confirms 13 sent email threads (including two Market History messages) and three provider form submissions: 16 outbound actions in total. These represent 14 distinct market-data/news providers, plus one separate Tickmill broker-support ticket. Gmail does not expose which ChatGPT session initiated a message, so session attribution is not claimed here.

There are 8 saved Gmail draft objects. Four are genuinely unsent enquiry routes (Tardis, Yahoo, MetaQuotes and the OKX institutional-form fallback). The other four are retained templates/status records associated with submitted or sent enquiries (Binance, CoinAPI, LSEG and Trading Economics).

**What each status means.**

- **Sent:** a message exists in Gmail Sent.
- **Submitted:** an official form was used, and a provider acknowledgement exists in the Inbox.
- **Draft only:** the text exists only as a Gmail draft labelled `FORM TEMPLATE ONLY`, with no submission evidence.

Message ids are Gmail ids. No reply is an approval: every reply below is a provider statement, not a contract.

| Provider                     | Status                                | Evidence                                                                                                                             | Recipient / route                                                                                                 | Reply                                                                                                                                                                                       | Next action                                                                                                           |
| ---------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Kaiko                        | Confirmed sent (Gmail Sent)         | Sent `1a20259c5a32c6af`                                                                                                              | sales@kaiko.com (Kaiko press release)                                                                             | none                                                                                                                                                                                        | Wait; follow up once on or after 29 Nov in the same thread.                                                           |
| Bybit                        | Confirmed sent (this session)         | Sent `1a20259e4ee82fc6`                                                                                                              | api_services@bybit.com (Bybit press release; general API address, asked to forward)                               | none                                                                                                                                                                                        | Wait; no separate referral yet (the message already asks for forwarding).                                             |
| OKX                          | Confirmed sent (this session)         | Sent `1a2029648c600787`; no bounce found                                                                                             | institutional@okx.com. Source: a Standard Chartered release, a third party; OKX's own site publishes only a form. | none                                                                                                                                                                                        | Optional: submit the form only to request a written exception to §9.4(b); no FortaFlow data use unless that exception is explicit. |
| Binance                      | Confirmed sent (Gmail Sent; session origin not available)      | Sent thread `1a20272d4c3ff2f4`; record draft "OBSOLETE — … sent to vip@binance.com"                                                  | vip@binance.com (VIP & Institutional; the route was not re-verified in this session)                              | none                                                                                                                                                                                        | Wait.                                                                                                                 |
| CoinAPI                      | Confirmed submitted (provider acknowledgement; session origin not available) | Draft record "SUBMITTED — CoinAPI licensing form…". The page showed "Success! Check your email!". Acknowledgement `1a20266236f98112` | Official contact form (coinapi.io/contact-us)                                                                     | CoinAPI Team: reviewing with the sales/licensing team                                                                                                                                       | Wait.                                                                                                                 |
| Tardis.dev                   | **Draft only**                        | Draft `r-8109978739917975798` (`FORM TEMPLATE ONLY`); no receipt                                                                     | Contact link on the official FAQ (tardis.dev/#contact)                                                            | —                                                                                                                                                                                           | P6 remains pending. Current terms define Permitted Use as internal business use by Customer employees; Solo/Academic plans are CSV-only, while Pro/Business provide API/replay. Confirm that an individual may use the Solo plan for personal research before buying or ingesting. |
| Market History               | Confirmed sent ×2 (Gmail Sent; session origin not available)   | partners@ `1a2026125a90fb38`; support@ `1a2026ef737feb2d`                                                                            | partners@getmarkethistory.com, support@getmarkethistory.com                                                       | Two substantive replies (08:40, 09:07): the published Terms effective 21 Nov 2026 now confirm internal storage, processing and historical backtesting for eligible datasets; partner terms require a separate agreement for customer display; coverage page lists Binance Spot and Binance/Bybit perpetual bars plus separate FX/CFD datasets | No further personal-use enquiry is needed. Defer the commercial display quote until product scope, datasets and expected user counts are defined; if requested, use the existing 09:07 thread and answer its four quote questions. Do not send a third enquiry.        |
| Twelve Data                  | Confirmed sent (another session)      | Sent `1a2026131ea37958`; reply `1a20282d528a1cf9`                                                                                    | sales@twelvedata.com                                                                                              | api@twelvedata.com: the Venture plan (from $149/mo) allows external display and derived data with attribution; Enterprise covers redistribution; some exchanges need direct licences        | Get the written plan terms before relying on the statement.                                                           |
| CME Group                    | Confirmed sent (another session)      | Thread `1a2026144ac4b351`                                                                                                            | CMEDataSales@cmegroup.com, cc CMEGroupDerivedData@cmegroup.com                                                    | Canned reply asking for registered institution details                                                                                                                                      | Defer (FX/metals are outside the crypto-first scope).                                                                 |
| LMAX                         | Confirmed sent (another session)      | Thread `1a202614e143dbf8`                                                                                                            | marketdatasales@lmax.com                                                                                          | none                                                                                                                                                                                        | Wait / defer.                                                                                                         |
| LBMA                         | Confirmed sent (another session)      | Thread `1a2026155ed6ce96`                                                                                                            | ask@lbma.org.uk                                                                                                   | none                                                                                                                                                                                        | Wait / defer.                                                                                                         |
| ICE Benchmark Administration | Confirmed sent (another session)      | Thread `1a2026164d388b8f`                                                                                                            | iba-licensing@ice.com                                                                                             | none                                                                                                                                                                                        | Wait / defer.                                                                                                         |
| Tickmill                     | Confirmed sent (another session)      | Thread `1a202615cf40b821`; ticket receipt `51742116690`                                                                              | support@tickmill.com (broker support desk: the broker side of the MT5 question)                                   | Ticket acknowledgement only                                                                                                                                                                 | Wait. An unrelated earlier ticket `50956264031` (HFT EA approval) is not FortaFlow correspondence.                    |
| NewsAPI.ai (Event Registry)  | Confirmed sent (another session)      | Thread `1a202613a044f6a0`                                                                                                            | yash@eventregistry.org (a named individual; route not re-verified)                                                | none                                                                                                                                                                                        | Wait / defer (news is not part of SPR-20).                                                                            |
| Trading Economics            | Confirmed submitted (another session) | Form acknowledgement `1a20284be3cf63fb`                                                                                              | Official contact form (category "API")                                                                            | Auto-acknowledgement only                                                                                                                                                                   | Wait / defer. The template draft is now obsolete.                                                                     |
| LSEG                         | Confirmed submitted (another session) | Case `16610749`: acknowledgements `1a202937db1937b5`, `1a2028aa6fc58699`                                                             | LSEG support case; product field "Events Calendar delivered via API"                                              | Support acknowledgement only                                                                                                                                                                | If the case stays with support, ask the case owner to refer it to Sales; do not open a new case. Defer (news/events). |
| Yahoo Finance                | **Draft only**                        | Draft `r4184823331356587710` (`FORM TEMPLATE ONLY`)                                                                                  | No licensing contact exists (see access resolution)                                                               | —                                                                                                                                                                                           | Recommendation: **replace and exclude**; sending is optional.                                                         |
| MetaQuotes                   | **Draft only**                        | Draft `r801829753921255634` (`FORM TEMPLATE ONLY`)                                                                                   | mql5.com/en/contact (form; unreachable from this session and reported inaccessible by the owner)                  | —                                                                                                                                                                                           | Owner uses the fallback route below.                                                                                  |

**Duplicates.** Market History received two near-identical enquiries, to partners@ and support@. Both were answered. Kaiko, Bybit and OKX each have a template draft as well as the sent message. The Kaiko and Bybit drafts are already marked OBSOLETE. The OKX draft is still a `FORM TEMPLATE ONLY` draft and has not been submitted. None of these should be re-sent.

## Access resolution: OKX, Yahoo Finance, MetaQuotes (22 Nov 2026)

Every route listed was checked on a provider-owned page in this session unless marked otherwise.

### OKX

- **Rights position (first-hand, OKX API Agreement published 26 Mar 2026; last updated 28 Jul 2026, §§9.2–9.4):**
  - Market data may be used solely for the user's own personal, non-commercial trading and account management purposes.
  - Section 9.4(b) separately prohibits using Market Data to build, operate or contribute to a competing data product, market-data service, financial data aggregator, price feed or analytics platform.
  - The public-endpoint paragraph applies the same restrictions to unauthenticated public endpoints.
  - Third-party display/redistribution requires prior written consent; commercial service use also requires written approval.
  - **FortaFlow is an analytics/backtesting platform, so OKX Market Data is restricted from FortaFlow even for the owner's personal local use.** The general personal-trading permission does not override the specific analytics-platform prohibition. P2 is now `restricted`, not pending.
  - A written exception from OKX could change the decision; the existing email is not approval and no adapter/data use is authorised.
- **Verified routes (okx.com):**
  1. The Institutional page contact form ("Connect with our team"; okx.com/en-us/institutional).
  2. Contact us (okx.com/en-us/contact-us): "Chat with us", "My tickets" in the support centre, and a US toll-free voicemail (1-888-201-8380, answered by email).
- **Unverified route:** institutional@okx.com, already used. OKX publishes no licensing email on its own pages.
- **Confidence:** medium for the form, low for the email address.
- **Prerequisites:** the form asks for name, company, email, country, preferred contact method and business needs.
- **Recommendation:**
  - Commercial: **defer, and exclude OKX from the initial commercial venue scope**. Binance and Bybit, through a licensed vendor, cover the minimum two venues.
  - Personal FortaFlow integration: **restricted** under §9.4(b), including private local use. Do not activate P2 or build an OKX adapter unless OKX grants an explicit written exception.

### Yahoo Finance

- **Endpoint in use:** `query1.finance.yahoo.com/v8/finance/chart`. The repository code itself calls it "public but undocumented". It is not a documented Yahoo API, and there is no Yahoo Finance data API product.
- **Terms (first-hand, Yahoo Terms of Service):**
  - Users may not "access or collect data … from our Services using any automated means … for any purpose without our express, prior permission".
  - Data may not be used "to create any database, archive … data feed".
- **Other terms (first-hand):**
  - Yahoo Developer API Terms: no deriving income without prior express written permission.
  - Yahoo Finance help (SLN2310): "You must not redistribute information displayed on or provided by Yahoo Finance". The data comes from third-party licensors (e.g. LSEG), and those licensors prohibit caching.
- **Licensing route:** none published for market data. The only official permission channel is the Yahoo Permissions online form (legal.yahoo.com/us/en/yahoo/permissions/requests), which covers brand features and content.
- **Confidence:** high that no commercial route exists. A request through that form would very likely be declined.
- **Recommendation:** **replace and exclude, for personal use as well.** The automated-collection prohibition applies "for any purpose".
- **Personal replacement candidate (published terms, checked 22 Nov):** Market History's current Terms permit personal internal research/backtesting and storage for coverage-listed historical datasets. For VIE, the scoped P3 rows cover Binance Spot, Binance linear perpetuals and Bybit linear perpetuals. Its FX, commodities and indices datasets are Dukascopy/CFD quotes and belong to the separate MAVI scope, not VIE's crypto instrument model. Preserve quoted-volume versus traded-volume semantics. Customer-facing display still needs a separate written agreement.
- **Commercial candidate:** Twelve Data Venture was described by sales as allowing external display and derived data with attribution, but obtain the actual plan terms and confirm exchange-level rights before relying on the statement.

### MetaQuotes

- **What is verified:**
  - The `MetaTrader5` Python package is published on PyPI by MetaQuotes Ltd under the **MIT licence**. The package code may be used and redistributed under MIT.
  - MetaQuotes' contact page lists only regional office postal addresses (Cyprus, Pakistan, Mexico, Turkey, Malaysia, Bahamas) and "MetaTrader 5 for Brokers". It publishes no email.
  - The site states that MetaQuotes is a software company and does not provide brokerage services.
- **Not verified:** the MT5 terminal EULA text. Only search snippets were available, so its terms on terminal automation, account access and redistribution are unconfirmed.
- **Who must approve:**
  - Commercial distribution of a connector needs MetaQuotes' answer on the terminal EULA and trademark use. Its trademark guidelines restrict "official"/"certified" and product-name use.
  - The broker's answer is needed for account access. Tickmill ticket `51742116690` is open.
  - So the approval comes from **both**.
- **Routes:**
  1. Primary: the mql5.com/en/contact form. It was unreachable from this session and is reported inaccessible by the owner.
  2. Fallback: a letter to the Cyprus office (35 Dodekanisou str, Germasogeia, 4043 Limassol, Cyprus), verified on metaquotes.net.
  3. Broker route: the open Tickmill ticket.
- **Confidence:** low for the online channel, high for the postal address.
- **Recommendation:**
  - Personal: **pursue**. This means your own terminal, your own account and the read-only `mt5_readonly` connector. The connector has no order-write path (R-64 test).
  - Commercial distribution: **defer** until MetaQuotes and the broker answer in writing.

## Templates (original question set, kept for reference)

Each request asks for a written answer per row of `spr20-provider-rights-matrix.md`. Do not include customer data or credentials.

### Common questions (all providers)

For each venue (Binance, Bybit, OKX) × product (Spot, USDⓈ-M/linear perpetual) × dataset (tick trades, aggregate trades, OHLCV, L2 snapshot+delta, funding, open interest, mark/index, liquidations) × channel:

1. Is automated ingestion by a SaaS backend permitted? What are the rate and subscription limits?
2. May we store the data? For how long, and in what form (raw, aggregated)?
3. May we compute **derived** outputs and show them to our end customers? The outputs are quote-turnover anomalies, cross-exchange comparisons, CVD/imbalance, alerts and strategy predicates. Must raw prices be hidden or delayed?
4. May we run historical replays and event studies for customers, using retained data?
5. Is export, screenshot or sharing by customers permitted? What attribution is required?
6. What are the territory and customer-eligibility limits (e.g. US, UK/EU, sanctioned regions)?
7. What are the deletion, termination and post-termination obligations?
8. Is the upstream venue's licence included for **this exact venue and product**, not only at exchange-group level?
9. What is the price at roughly 200 instruments across 2–3 venues, at 1m/5m research resolution with 7-day rolling baselines?

### Provider-specific

- **Kaiko:**
  - Confirm that Kaiko Stream gRPC fields carry trade IDs, aggressor side and L2 sequence for each venue/product, and describe the replay/backfill and reconnect semantics.
  - Confirm that the licence expressly covers backend calculation and customer-facing derived products, not display only.
- **CoinAPI:** clarify the conflict between the commercial-use blog post and the Usage Policy for a customer-facing dashboard that shows derived analytics. Quote the redistribution/derived-product agreement.
- **Tardis:**
  - Can Derived Data, as defined in your terms, include the outputs in question 3?
  - Are event studies shown to customers permitted?
  - Is any realtime hosted feed available?
- **Binance / Bybit / OKX (direct):** a written commercial licence for the exact public endpoints and the purposes in questions 1–7.

## Market History update (24 Nov 2026, 00:12 UTC, thread `1a2026125a90fb38`, message `1a20ae5a8b3f3aa0`)

The provider answered the 23 Nov depth-tier clarification (`1a20abd509a3f1b7`) with a quote. This is **information only**: no purchase was made, no reply was sent, and no rights changed. P3D (FX) is still `pending_review`.

**Depth tiers.** Each tier caps the history shown. An instrument that started trading later shows its full history from its first date, which is an availability limit, not a shorter tier.

**Per-instrument first dates.** These are in the symbol list (`/api/v1/symbols?dataset=<dataset>&timeframe=1m`, field `first_timestamp`). This has not been fetched: there is no fetch port and no key.

**Coverage by dataset:**

| Dataset | Bars | 10 years | 5 years | 2.5 years |
| --- | --- | --- | --- | --- |
| `crypto/spot` (20 Binance USDT pairs) | 1-second | No pair reaches it; all show their full history | 17 pairs in full (SUI, PEPE and TON were listed later) | 19 pairs in full |
| `crypto/perps`, Binance USD-M | **1-minute**, from 2019-10-01 | None | Contracts listed before the cut-off in full | Same as 5 years |
| `crypto/perps`, Bybit | 1-second | None | Contracts listed before the cut-off in full | Same as 5 years |
| `fx/global` (10 majors) | 1-second bid | All in full | All in full | All in full |
| `fx/crosses` (164 pairs) | 1-minute bid | 33 pairs in full | 33 pairs in full | 93 pairs in full |

Each perpetual contract starts on the day it was listed. Delisted contracts are included.

**Price quoted** (the same for the ten-pair and the expanded FX package; crosses add nothing):

| Option | Depth | Price |
| --- | --- | --- |
| A | 10 years | $129 / month |
| B | 5 years | $99 / month |
| C | 2.5 years | $79 / month |

This is a recurring cost. It needs an owner decision and is not authorised.

**Code change.** The adapter's coverage metadata was updated to these statements: Binance perps granularity is now 1 minute, and the crosses, spot and `first_timestamp` notes were added. Coverage is still labelled `provider_statement`. Live ingestion stays disabled.
