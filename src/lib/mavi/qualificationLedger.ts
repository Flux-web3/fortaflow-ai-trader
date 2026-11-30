/**
 * FFB-106 — the MAVI provider qualification ledger as of 30 November 2026.
 *
 * Every statement cites its evidence: a Gmail message id (provider correspondence), a public
 * page read on 30 Nov 2026, or the Market Data Governance & Provider Approval Register
 * (`internal_record`) where the original was not re-read in this build. Unknown is `null`.
 *
 * Status at this date: NO record is `qualified`; NO operation is `approved`. No contract has
 * been executed, no subscription bought, no account or API key activated. This file is
 * research data — it is not imported by any runtime module and enables nothing.
 */
import {
  QUALIFICATION_LEDGER_VERSION,
  fact,
  right,
  rightsMatrix,
  termsMatrix,
  unknownFact,
  type Capabilities,
  type CostQuote,
  type Dataset,
  type EvidenceRef,
  type MvpInstrument,
  type QualificationLedger,
  type QualificationRecord,
} from "./qualification";

export const LEDGER_AS_OF = "2026-11-30";

// ── Evidence ─────────────────────────────────────────────────────────────────────────────

const ev = (kind: EvidenceRef["kind"], ref: string, date: string, note?: string): EvidenceRef =>
  note === undefined ? { kind, ref, date } : { kind, ref, date, note };

const REGISTER = "Notion: 03 Market Data Governance & Provider Approval Register";

export const E = {
  // Market History
  mhQuote: ev(
    "vendor_quote",
    "gmail:1a2053acf1b642b3",
    "2026-11-22",
    "Option A/B/C display-licence quote: crypto spot, crypto perps, major FX",
  ),
  mhOwner: ev(
    "owner_decision",
    "gmail:1a20dde8d72627cf",
    "2026-11-24",
    "Owner prefers Option B ($99) as baseline for crypto+FX; asks about metals",
  ),
  mhMetals: ev(
    "vendor_statement",
    "gmail:1a210e329d0caa1f",
    "2026-11-25",
    "Metals from SWFX: XAUUSD from 2003-05-05, XAGUSD from 2003-08-08; bid side of SWFX CFD quotes; volume = quoted volume; Option B with metals/energy/indices $125",
  ),
  mhProposed: ev(
    "proposed_agreement",
    "gmail:1a22c44b7f96260a",
    "2026-11-30",
    "Proposed display licence, Option B expanded scope, $125/month; accepts on reply 'agreed' — NOT accepted",
  ),
  mhRegister: ev(
    "internal_record",
    `${REGISTER} §2 (Market History Option B)`,
    "2026-11-27",
    "fx/global: 10 majors, 1-second bid quotes; volume = quoted size; trade_count = quote updates",
  ),
  // CoinAPI / API BRICKS / FinFeed
  ca23: ev(
    "vendor_statement",
    "gmail:1a20851c05a01937",
    "2026-11-23",
    "Derived display generally acceptable if users cannot extract/reconstruct raw or near-raw data; backend ingestion/storage/backtesting generally fine; no raw redistribution",
  ),
  ca24a: ev(
    "vendor_statement",
    "gmail:1a20cd5a503f681a",
    "2026-11-24",
    "Self-service plans on standard Customer Agreement, no SaaS addendum; no output thresholds; rights end on termination (§7.3); Startup $79 / Streamer $249 / Pro $599",
  ),
  ca24b: ev(
    "vendor_statement",
    "gmail:1a20e4144e837b4a",
    "2026-11-24",
    "FinFeed XAU/USD and XAG/USD are VWAP-based reference rates, not trades or bid/ask; OHLC 1SEC–10DAY; no third-party permissions arranged",
  ),
  caTerms: ev(
    "published_terms",
    "https://www.coinapi.io/legal",
    "2026-11-30",
    "Customer Agreement effective 2025-08-18, §1.2: rights 'for your internal business purposes only'",
  ),
  finfeed: ev(
    "public_documentation",
    "https://www.finfeedapi.com/products/currencies-api",
    "2026-11-30",
    "Real-time rates are 'VWAP-24H exchange rates'; historical OHLC 1SEC–10DAY; example EUR/USD",
  ),
  // Twelve Data
  td23: ev(
    "vendor_statement",
    "gmail:1a20968d0c50b60b",
    "2026-11-23",
    "Enterprise for live charts; Venture covers historical processing/storage/backtesting but not live charts; 'No different terms' by region",
  ),
  td24: ev(
    "vendor_statement",
    "gmail:1a20de7830b612ee",
    "2026-11-24",
    "Venture: 'No you would require Enterprise' for historical customer backtesting/replay and non-live charts; no indices; commodities included; raw data deleted within 30 days of cancellation",
  ),
  tdPricing: ev(
    "published_terms",
    "https://twelvedata.com/pricing-business",
    "2026-11-30",
    "Venture $149/$299/$499; Enterprise from $1,099/month; 'Price data for regions outside the United States needs additional approval for commercial use'; redistribution needs a separate agreement",
  ),
  tdCatalogue: ev(
    "public_documentation",
    "https://api.twelvedata.com/commodities",
    "2026-11-30",
    "XAU/USD 'Gold Spot', XAG/USD 'Silver Spot', category Precious Metal; no source described",
  ),
  // LMAX
  lmax23: ev(
    "vendor_statement",
    "gmail-thread:1a202614e143dbf8 (LMAX reply of 23 Nov, quoted in gmail:1a226a24dbe0be12)",
    "2026-11-23",
    "Non-display, derived analytics/charts/alerts 'all good as long as there is no direct redistribution and data cannot be reverse engineered to source'; standard 3-month retention; monthly recurring charge, no other charges",
  ),
  lmaxPage: ev(
    "public_documentation",
    "https://www.lmax.com/exchange/market-data-access",
    "2026-11-30",
    "L1/L2/ITCH real-time; L3 historical only; 1/10/100 ms updates; Trade data 'Executed trade volumes with timestamp, side, venue, and ccy' 5 min delay majors / 30 min EM; Premium/Premium Plus 8-hour aggregation; 10+ years history",
  ),
  // CME
  cmeAuto: ev(
    "vendor_statement",
    "gmail:1a20261b004d9dfb",
    "2026-11-22",
    "'These datasets and licenses are not able to be licensed at an individual level'; registered institution and UBO required",
  ),
  cme24: ev(
    "preliminary_indication",
    "gmail:1a20df4af59b6f09",
    "2026-11-24",
    "Nigerian companies accepted; likely Retail Pre and Post Trade; variable fee, minimum $12,500 per quarter per DCM; could vary",
  ),
  cmeTape: ev(
    "public_documentation",
    "https://www.cmegroup.com/market-data/fx-tape-plus.html",
    "2026-11-30",
    "Consolidates four CLOBs: FX futures, EBS Market, FX Link, FX Spot+; real-time WebSocket API (JSON); historical via DataMine ('coming soon')",
  ),
  cmeTapeRegister: ev(
    "internal_record",
    `${REGISTER} — MAVI vendor coverage corrections`,
    "2026-11-20",
    "Client docs: 10 pair identifiers incl. EURUSD; ~250 ms reference intervals; DataMine entry 30 Mar–20 Oct 2026, 776 files; 55-pair historical FX price series is a separate product",
  ),
  cmeFees: ev(
    "search_snippet",
    "https://cmegroup.com/market-data/files/june-2026-market-data-fee-list.pdf",
    "2026-11-30",
    "Snippet of the official fee list (PDF not readable here): Non-Display Category C — Enterprise $609, Premium $486, Basic (1 application) $363 per licensee group",
  ),
  // LBMA / Nasdaq / ICE / CFTC
  lbmaPage: ev(
    "public_documentation",
    "https://www.lbma.org.uk/prices-and-data/lbma-daily-trade-reporting-data",
    "2026-11-30",
    "Daily T+1 traded and open volume; weekly reports; spot, swaps/forwards, options, LLD; aggregated member reports; provided and managed by Nasdaq",
  ),
  lbmaRegister: ev(
    "internal_record",
    `${REGISTER} — 25 Nov evidence update`,
    "2026-11-25",
    "LBMA referred to Nasdaq contacts; no product, pricing or licence response",
  ),
  ice23: ev(
    "vendor_statement",
    "gmail:1a2082e7dc886897",
    "2026-11-23",
    "IBA does not permit public dissemination; third-party dissemination needs a redistribution licence, monthly user reporting and per-client pre-approval with the client's own fee-liable MLA",
  ),
  cftc: ev(
    "public_documentation",
    "https://www.cftc.gov/MarketReports/CommitmentsofTraders/ReleaseSchedule/index.htm",
    "2026-11-30",
    "Released 3:30 p.m. ET, usually Friday, with the previous Tuesday's data; 2026 schedule lists weekly releases through 28 Dec 2026",
  ),
  // MT5
  mql5Rates: ev(
    "public_documentation",
    "https://www.mql5.com/en/docs/constants/structures/mqlrates",
    "2026-11-30",
    "MqlRates: tick_volume 'Tick volume'; real_volume 'Trade volume'",
  ),
  mql5Tick: ev(
    "public_documentation",
    "https://www.mql5.com/en/docs/constants/structures/mqltick",
    "2026-11-30",
    "MqlTick: volume 'Volume for the current Last price'; TICK_FLAG_BUY 'a tick is a result of a buy deal'",
  ),
  tickmill: ev(
    "internal_record",
    `${REGISTER} — 27 Nov update (Tickmill ticket 51742116690)`,
    "2026-11-27",
    "Automated acknowledgement only; owner follow-up gmail:1a226a263d761ade on 29 Nov; no substantive reply",
  ),
} as const;

const cmeSpec = (path: string, note: string) =>
  ev("public_documentation", `https://www.cmegroup.com/markets/${path}`, "2026-11-30", note);

// ── Capability presets ───────────────────────────────────────────────────────────────────

const NONE: Capabilities = {
  tradePrice: false,
  tradeQuantity: false,
  tradeGranularity: "none",
  aggressorSide: "absent",
  bookDepth: false,
  quotedSize: false,
  quoteUpdates: false,
  brokerTicks: false,
  vwapReference: false,
  openInterest: false,
  turnover: false,
  positioning: false,
};
const caps = (c: Partial<Capabilities>): Capabilities => ({ ...NONE, ...c });

const dataset = (d: Partial<Dataset> & Pick<Dataset, "name" | "temporalClass">): Dataset => ({
  fields: unknownFact(),
  measures: [],
  priceConvention: unknownFact(),
  quantityUnit: unknownFact(),
  capabilities: NONE,
  capabilityEvidence: null,
  publicationDelaySec: unknownFact(),
  granularity: unknownFact(),
  history: unknownFact(),
  updateFrequency: unknownFact(),
  ...d,
});

type Base = Omit<
  QualificationRecord,
  "rights" | "terms" | "broker" | "releasePolicy" | "venueSet" | "limitations" | "costIds"
> &
  Partial<
    Pick<
      QualificationRecord,
      "rights" | "terms" | "broker" | "releasePolicy" | "venueSet" | "limitations" | "costIds"
    >
  >;
const rec = (r: Base): QualificationRecord => ({
  rights: rightsMatrix({}),
  terms: termsMatrix({}),
  broker: null,
  releasePolicy: "not_scheduled",
  venueSet: null,
  limitations: [],
  costIds: [],
  ...r,
});

// ── Market History (proposed expanded Option B; NOT accepted) ──────────────────────────

const MH_CONDITIONS = [
  "owner explicitly accepts the 30 Nov proposed licence (not done; this task must not accept it)",
  "legal review of the proposal and the standard Data License",
];
const mhRights = rightsMatrix({
  ingest: right("conditional", [E.mhProposed], MH_CONDITIONS),
  process: right(
    "conditional",
    [E.mhProposed],
    [...MH_CONDITIONS, "full resolution backend processing incl. 1-second bars"],
  ),
  store: right("conditional", [E.mhProposed], MH_CONDITIONS),
  derive: right("conditional", [E.mhProposed], MH_CONDITIONS),
  backtest: right(
    "conditional",
    [E.mhProposed],
    [...MH_CONDITIONS, "over the licensed 5-year depth; shown at 1 minute or coarser"],
  ),
  replay: right("conditional", [E.mhProposed], [...MH_CONDITIONS, "shown at 1 minute or coarser"]),
  display_personal: right(
    "conditional",
    [E.mhProposed],
    [...MH_CONDITIONS, "1 minute or coarser, inside FortaFlow only"],
  ),
  display_customer: right(
    "conditional",
    [E.mhProposed],
    [
      ...MH_CONDITIONS,
      "1 minute or coarser, inside FortaFlow only",
      "attribution next to charts",
      "users' ToS bar scraping/redistribution; bulk-extraction controls",
    ],
  ),
  export: right(
    "conditional",
    [E.mhProposed],
    [
      ...MH_CONDITIONS,
      "derived results only (statistics, equity curves, signals, reports, chart images); no machine-readable bars or series",
    ],
  ),
  redistribute: right("denied", [E.mhProposed]),
  ai_process: right(
    "conditional",
    [E.mhProposed],
    [...MH_CONDITIONS, "storage and training disabled at the model provider; no bulk bar output"],
  ),
});
const mhTerms = termsMatrix({
  userClass: fact(
    "Personal and commercial customer accounts; up to 500 active users/month (+$50/month to 2,000)",
    E.mhProposed,
  ),
  attribution: fact(
    "Visible 'Market data: Get Market History' next to price charts or on a reachable data-sources page",
    E.mhProposed,
  ),
  retention: fact(
    "Full-resolution storage while licensed; after termination data stays usable internally under the standard Data License",
    E.mhProposed,
  ),
  termination: fact("Stop showing price data to users; derived results remain", E.mhProposed),
  deletion: fact("No deletion obligation stated; standard Data License governs", E.mhProposed),
  rateLimits: fact(
    "150 million bars/month included; excess billed at the normal rate",
    E.mhProposed,
  ),
  minimumCommitment: fact(
    "None; billed monthly; cancel any time; 30 days' notice of fee changes",
    E.mhProposed,
  ),
  contractDuration: fact("Monthly rolling", E.mhProposed),
});
const MH_BLOCKERS = [
  "Proposed licence not accepted (owner decision; acceptance is out of scope for FFB-106)",
  "Territory / end-user geography not stated in the proposal",
  "Upstream SWFX rights asserted by the vendor only ('Our upstream agreements cover this use')",
  "Live payload field names and coverage not conformance-tested (no account activated)",
  "Personal-use FX entitlement P3D remains pending_review",
];
const mhMetal = (instrument: MvpInstrument, start: string): QualificationRecord =>
  rec({
    id: `mh-swfx-${instrument.toLowerCase()}`,
    provider: "Get Market History",
    product: "Display licence — Option B, expanded scope (commodities/global)",
    instrument,
    venue: "SWFX",
    coverageScope: "single_venue",
    productType: "vendor_cfd_quote",
    exactSymbol: fact(instrument, E.mhMetals),
    dataset: dataset({
      name: "commodities/global (1-minute bars)",
      measures: ["ORDER_BOOK_DEPTH"],
      priceConvention: fact(
        "Bid side of SWFX CFD quotes, not exchange prices or prints",
        E.mhProposed,
      ),
      quantityUnit: fact("volume = quoted size, not exchange-traded volume", E.mhProposed),
      capabilities: caps({ quotedSize: true }),
      capabilityEvidence: E.mhMetals,
      temporalClass: "intraday_historical",
      granularity: fact("1-minute bars; a minute with no quote has no bar", E.mhMetals),
      history: fact(`From ${start}; licensed depth up to 5 years`, E.mhMetals),
      updateFrequency: fact(
        "Quotes around the clock (UTC); daily bars on venue trading day with tz=venue",
        E.mhMetals,
      ),
    }),
    channel: "Market History REST API",
    rights: mhRights,
    terms: mhTerms,
    costIds: ["mh-option-b-expanded"],
    limitations: [
      "CFD quotes of one vendor venue: not COMEX GC/MGC or SI/SIL, not spot-metal market volume",
      "trade_count is not provided for commodities/global (FFB-105 classification)",
    ],
    status: "conditional",
    blockers: MH_BLOCKERS,
    checkedAt: LEDGER_AS_OF,
  });

const MH_EURUSD = rec({
  id: "mh-swfx-eurusd",
  provider: "Get Market History",
  product:
    "Display licence — Option B (fx/global); original $99 quote, now within the expanded $125 proposal",
  instrument: "EURUSD",
  venue: "SWFX",
  coverageScope: "single_venue",
  productType: "venue_spot",
  exactSymbol: unknownFact(),
  dataset: dataset({
    name: "fx/global (1-second bid bars)",
    measures: ["ORDER_BOOK_DEPTH", "QUOTE_ACTIVITY"],
    priceConvention: fact("Bid side of SWFX quotes (bid-only, not bid/ask)", E.mhProposed),
    quantityUnit: fact("volume = quoted size; trade_count = quote-update count", E.mhRegister),
    capabilities: caps({ quotedSize: true, quoteUpdates: true }),
    capabilityEvidence: E.mhRegister,
    temporalClass: "intraday_historical",
    granularity: fact("1-second bid bars", E.mhRegister),
    history: fact("Full 5-year Option B depth", E.mhQuote),
  }),
  channel: "Market History REST API",
  rights: mhRights,
  terms: mhTerms,
  costIds: ["mh-option-b", "mh-option-b-expanded"],
  limitations: ["One venue's bid quotes: not executed FX volume and not global OTC EURUSD"],
  status: "conditional",
  blockers: [
    ...MH_BLOCKERS,
    "Exact fx/global symbol for EUR/USD not stated in the correspondence read",
  ],
  checkedAt: LEDGER_AS_OF,
});

// ── CoinAPI / API BRICKS — FinFeed Currencies API ──────────────────────────────────────

const CA_CONDITIONS = [
  "account, API key and card verification are NOT authorised (owner approval required)",
  "binding Customer Agreement, Usage Policy and Commercial Use Policy reviewed",
  "users cannot access, download or reconstruct raw or near-raw data",
];
const caRights = rightsMatrix({
  ingest: right("conditional", [E.ca23, E.ca24a], CA_CONDITIONS),
  process: right("conditional", [E.ca23, E.ca24a], CA_CONDITIONS),
  store: right(
    "conditional",
    [E.ca23, E.ca24a],
    [...CA_CONDITIONS, "rights end on termination (§7.3)"],
  ),
  derive: right("conditional", [E.ca23, E.ca24a], CA_CONDITIONS),
  backtest: right("conditional", [E.ca24a], CA_CONDITIONS),
  replay: right("conditional", [E.ca24a], CA_CONDITIONS),
  display_personal: right("conditional", [E.ca24a], CA_CONDITIONS),
  display_customer: right(
    "conditional",
    [E.ca23, E.ca24a],
    [...CA_CONDITIONS, "one-minute charts and derived reports only"],
  ),
  export: right(
    "denied",
    [E.ca23],
    ["raw/near-raw download prohibited; derived-report export not separately confirmed"],
  ),
  redistribute: right("denied", [E.ca23]),
});
const caTerms = termsMatrix({
  retention: fact("No fixed retention period; rights end on termination", E.ca24a),
  termination: fact(
    "Rights end on the termination date; restrictions such as no redistribution continue (§7.3)",
    E.ca24a,
  ),
  userClass: fact(
    "Customer Agreement grants use 'for your internal business purposes only' (§1.2) — conflicts with the vendor's display statement; legal review needed",
    E.caTerms,
  ),
  minimumCommitment: fact(
    "Self-service subscriptions auto-renew unless cancelled (§2.2)",
    E.caTerms,
  ),
});
const caRecord = (
  instrument: MvpInstrument,
  symbol: string,
  ev1: EvidenceRef,
): QualificationRecord =>
  rec({
    id: `finfeed-ref-${instrument.toLowerCase()}`,
    provider: "API BRICKS LTD (CoinAPI / FinFeedAPI)",
    product: "FinFeedAPI Currencies API",
    instrument,
    venue: "FinFeed VWAP reference-rate composite",
    coverageScope: "vendor_composite",
    productType: "reference_rate",
    exactSymbol: fact(symbol, ev1),
    dataset: dataset({
      name: "Currencies API exchange rates and OHLC",
      priceConvention: fact(
        "VWAP-based reference rate (real-time: VWAP-24H); not trades, not bid/ask",
        E.ca24b,
      ),
      quantityUnit: fact("No volume", E.ca24b),
      capabilities: caps({ vwapReference: true }),
      capabilityEvidence: E.ca24b,
      temporalClass: "real_time",
      granularity: fact("OHLC periods 1SEC to 10DAY", E.ca24b),
    }),
    channel: "FinFeedAPI REST / WebSocket / JSON-RPC",
    rights: caRights,
    terms: caTerms,
    costIds: ["coinapi-self-service", "finfeed-currencies"],
    limitations: [
      "Reference price only: cannot supply any MAVI volume or activity measure, nor executable quotes",
    ],
    status: "conditional",
    blockers: [
      "Reference-rate only — no executed volume, quoted size or quote activity for MAVI",
      "Published §1.2 'internal business purposes only' vs vendor display statement: unresolved",
      "History depth per pair unknown (vendor suggests using credits; credits not authorised)",
      "FinFeed pricing not stated ('pricing is separate')",
    ],
    checkedAt: LEDGER_AS_OF,
  });

// ── Twelve Data ────────────────────────────────────────────────────────────────────────

const TD_CONDITIONS = [
  "Enterprise plan (from $1,099/month) — Venture insufficient per the 24 Nov reply",
  "additional approval for non-US price data (published pricing page)",
];
const tdRights = rightsMatrix({
  ingest: right("conditional", [E.td23, E.tdPricing], TD_CONDITIONS),
  process: right("conditional", [E.td23, E.tdPricing], TD_CONDITIONS),
  store: right("conditional", [E.td23, E.tdPricing], TD_CONDITIONS),
  derive: right("conditional", [E.td23, E.tdPricing], TD_CONDITIONS),
  display_customer: right("conditional", [E.td24, E.tdPricing], TD_CONDITIONS),
  display_personal: right("conditional", [E.tdPricing], TD_CONDITIONS),
  backtest: right(
    "pending_review",
    [E.td23, E.td24],
    [
      "23 Nov: Venture covers it; 24 Nov: Enterprise required — consolidated written position outstanding",
    ],
  ),
  replay: right("pending_review", [E.td23, E.td24], ["conflicting replies; Enterprise assumed"]),
  redistribute: right("denied", [E.tdPricing], ["needs a separate agreement"]),
});
const tdTerms = termsMatrix({
  territory: fact(
    "Published: non-US price data needs additional approval for commercial use (email of 23 Nov said 'No different terms' — conflict)",
    E.tdPricing,
  ),
  deletion: fact("Raw data deleted within 30 days of cancellation", E.td24),
  attribution: fact("Attribution guidelines apply", E.td24),
  rateLimits: fact(
    "Enterprise: 10,946–100,000 API credits/min; no overages (credits system)",
    E.tdPricing,
  ),
});
const tdRecord = (instrument: MvpInstrument, symbol: string, ev1: EvidenceRef, name: string) =>
  rec({
    id: `twelvedata-${instrument.toLowerCase()}`,
    provider: "Twelve Data",
    product: "Business plan (Enterprise) — FX/commodities time series",
    instrument,
    venue: "Twelve Data composite (source not disclosed)",
    coverageScope: "vendor_composite",
    productType: "reference_rate",
    exactSymbol: fact(symbol, ev1),
    dataset: dataset({
      name,
      priceConvention: fact("Catalogue names the series 'Spot' without a source or side", ev1),
      capabilities: NONE,
      capabilityEvidence: ev1,
      temporalClass: "real_time",
    }),
    channel: "Twelve Data REST / WebSocket",
    rights: tdRights,
    terms: tdTerms,
    costIds: ["twelvedata-venture", "twelvedata-enterprise"],
    limitations: ["No documented volume, quoted size or venue: price reference only for MAVI"],
    status: "conditional",
    blockers: [
      "Conflicting Venture/Enterprise answers (23 vs 24 Nov); 29 Nov follow-up unanswered",
      "Non-US price data needs additional approval (published) vs 'no different terms' (email)",
      "Source, side and volume semantics of FX/metal series undisclosed",
    ],
    checkedAt: LEDGER_AS_OF,
  });

// ── LMAX ───────────────────────────────────────────────────────────────────────────────

const LX_CONDITIONS = [
  "no direct redistribution; data cannot be reverse engineered to source",
  "instrument-level quote and executed licence (none yet); entity details required",
];
const lmaxRights = rightsMatrix({
  ingest: right("conditional", [E.lmax23], LX_CONDITIONS),
  process: right("conditional", [E.lmax23], LX_CONDITIONS),
  store: right(
    "conditional",
    [E.lmax23],
    [...LX_CONDITIONS, "standard 3-month retention; more flexible with historic T+1"],
  ),
  derive: right("conditional", [E.lmax23], LX_CONDITIONS),
  display_customer: right(
    "conditional",
    [E.lmax23],
    [...LX_CONDITIONS, "derived analytics and charts only"],
  ),
  alert: right("conditional", [E.lmax23], LX_CONDITIONS),
  redistribute: right("denied", [E.lmax23]),
});
const lmaxTerms = termsMatrix({
  retention: fact(
    "Standard 3-month retention; more flexible with a historic T+1 subscription",
    E.lmax23,
  ),
  minimumCommitment: fact(
    "Standard monthly recurring charge for the data subscribed; no other charges stated",
    E.lmax23,
  ),
});
const LX_BLOCKERS = [
  "Instrument coverage attachment and data dictionary not readable here (lmax.com PDFs unreachable)",
  "No instrument-level quote; 29 Nov follow-up unanswered",
  "Entity not incorporated; LMAX asked for entity details",
];
const lmaxRt = (instrument: MvpInstrument) =>
  rec({
    id: `lmax-rt-${instrument.toLowerCase()}`,
    provider: "LMAX Group",
    product: "LMAX Exchange real-time market data (Level 1 / Level 2 / ITCH)",
    instrument,
    venue: "LMAX Exchange CLOB (LD4, NY4, TY3, SG1)",
    coverageScope: "single_venue",
    productType: "venue_spot",
    exactSymbol: unknownFact(),
    dataset: dataset({
      name: "L1 top of book, L2 aggregated depth, ITCH full depth",
      fields: fact(["best bid", "best offer", "volumes", "aggregated depth by price"], E.lmaxPage),
      measures: ["ORDER_BOOK_DEPTH", "QUOTE_ACTIVITY"],
      priceConvention: fact("Firm limit-order prices from the venue's CLOB", E.lmaxPage),
      capabilities: caps({ bookDepth: true, quotedSize: true, quoteUpdates: true }),
      capabilityEvidence: E.lmaxPage,
      temporalClass: "real_time",
      publicationDelaySec: fact(0, E.lmaxPage),
      updateFrequency: fact("1 ms, 10 ms, 100 ms or custom", E.lmaxPage),
    }),
    channel: "FIX 4.2/4.4, Java/.NET, REST API; ITCH binary",
    rights: lmaxRights,
    terms: lmaxTerms,
    costIds: ["lmax-data"],
    limitations: ["One venue's book: not global OTC liquidity"],
    status: "blocked",
    blockers:
      instrument === "EURUSD"
        ? LX_BLOCKERS
        : [...LX_BLOCKERS, `${instrument} coverage on LMAX data products not confirmed`],
    checkedAt: LEDGER_AS_OF,
  });
const lmaxFlow = (instrument: MvpInstrument) =>
  rec({
    id: `lmax-flow-${instrument.toLowerCase()}`,
    provider: "LMAX Group",
    product: "LMAX Quant/Flow — Trade data",
    instrument,
    venue: "LMAX Exchange CLOBs (London, New York, Tokyo)",
    coverageScope: "single_venue",
    productType: "venue_spot",
    exactSymbol: unknownFact(),
    dataset: dataset({
      name: "Flow Trade data",
      fields: fact(["executed trade volume", "timestamp", "side", "venue", "ccy"], E.lmaxPage),
      measures: ["VENUE_TRADE_FLOW"],
      capabilities: caps({
        tradeQuantity: true,
        tradeGranularity: "unknown",
        aggressorSide: "unverified",
      }),
      capabilityEvidence: E.lmaxPage,
      temporalClass: "delayed_intraday",
      publicationDelaySec: instrument === "EURUSD" ? fact(300, E.lmaxPage) : unknownFact(),
    }),
    channel: "LMAX data delivery (format not confirmed)",
    rights: lmaxRights,
    terms: lmaxTerms,
    costIds: ["lmax-data"],
    limitations: [
      "Published delay: 5 minutes for majors, 30 minutes for EM currencies — never real-time scalping data",
      "'side' is not documented as aggressor side; no trade price listed",
    ],
    status: "blocked",
    blockers: [
      ...LX_BLOCKERS,
      "Side field meaning (aggressor vs reporting side) unverified",
      ...(instrument === "EURUSD"
        ? []
        : [`Whether ${instrument} is in Flow Trade data, and its delay class, is unconfirmed`]),
    ],
    checkedAt: LEDGER_AS_OF,
  });
const LMAX_PREMIUM_EURUSD = rec({
  id: "lmax-premium-plus-eurusd",
  provider: "LMAX Group",
  product: "LMAX Quant/Flow — Premium Plus",
  instrument: "EURUSD",
  venue: "LMAX Exchange CLOBs (London, New York, Tokyo)",
  coverageScope: "single_venue",
  productType: "venue_spot",
  exactSymbol: unknownFact(),
  dataset: dataset({
    name: "Premium Plus (8-hour aggregated flow per ccy)",
    fields: fact(
      [
        "institutional flow quantity",
        "professional flow quantity",
        "passive/aggressive split",
        "positioning",
      ],
      E.lmaxPage,
    ),
    measures: ["VENUE_TRADE_FLOW"],
    capabilities: caps({
      tradeQuantity: true,
      tradeGranularity: "aggregated",
      aggressorSide: "unverified",
      positioning: true,
    }),
    capabilityEvidence: E.lmaxPage,
    temporalClass: "aggregated_intraday",
    granularity: fact("8-hour aggregation per currency, delivered after each 8 hours", E.lmaxPage),
  }),
  channel: "LMAX data delivery (format not confirmed)",
  rights: lmaxRights,
  terms: lmaxTerms,
  costIds: ["lmax-data"],
  limitations: ["Per-currency 8-hour aggregates: cannot support intraday CVD/footprint"],
  status: "blocked",
  blockers: [...LX_BLOCKERS, "Passive/aggressive definition not read"],
  checkedAt: LEDGER_AS_OF,
});
const lmaxHist = (instrument: MvpInstrument) =>
  rec({
    id: `lmax-hist-${instrument.toLowerCase()}`,
    provider: "LMAX Group",
    product: "LMAX historical market data (intraday and T+1 delivery)",
    instrument,
    venue: "LMAX Exchange CLOB",
    coverageScope: "single_venue",
    productType: "venue_spot",
    exactSymbol: unknownFact(),
    dataset: dataset({
      name: "Historical L1/L2/L3/ITCH",
      measures: ["ORDER_BOOK_DEPTH", "QUOTE_ACTIVITY"],
      capabilities: caps({ bookDepth: true, quotedSize: true, quoteUpdates: true }),
      capabilityEvidence: E.lmaxPage,
      temporalClass: "intraday_historical",
      history: fact(
        "10+ years (800 TB) across the venue; per-instrument depth not stated",
        E.lmaxPage,
      ),
    }),
    channel: "Historical delivery (intraday and T+1)",
    rights: lmaxRights,
    terms: lmaxTerms,
    costIds: ["lmax-data"],
    status: "blocked",
    blockers:
      instrument === "EURUSD"
        ? LX_BLOCKERS
        : [...LX_BLOCKERS, `${instrument} historical coverage unconfirmed`],
    checkedAt: LEDGER_AS_OF,
  });

// ── CME Group / COMEX ──────────────────────────────────────────────────────────────────

const cmeRights = rightsMatrix(
  Object.fromEntries(
    (
      [
        "ingest",
        "process",
        "store",
        "derive",
        "backtest",
        "replay",
        "display_customer",
        "alert",
        "export",
        "ai_process",
      ] as const
    ).map((op) => [op, right("pending_review", [E.cmeAuto, E.cme24])]),
  ),
);
const cmeTerms = termsMatrix({
  territory: fact(
    "Nigerian-incorporated companies accepted for Derived Data License Agreements; not licensable to individuals",
    E.cme24,
  ),
  userClass: fact("Likely 'Retail Pre and Post Trade' classification (preliminary)", E.cme24),
});
const CME_BLOCKERS = [
  "CME licenses institutions only; the legal entity is not incorporated (KYC, UBO, Derived Data Scope of Use form pending)",
  "Exact real-time/DataMine SKU, fields and history not selected or verified with CME",
  "Non-display Category C fee read only from a search snippet of the official fee list",
];
const cmeFuture = (
  instrument: MvpInstrument,
  root: string,
  dcm: "CME" | "COMEX",
  path: string,
  specNote: string,
): QualificationRecord => {
  const spec = cmeSpec(path, specNote);
  return rec({
    id: `cme-${root.toLowerCase()}-${instrument.toLowerCase()}`,
    provider: "CME Group",
    product: `${root} futures market data (CME Globex real-time / DataMine historical; SKU not selected)`,
    instrument,
    venue: `${dcm} (CME Globex)`,
    coverageScope: "exchange_contract",
    productType: "futures",
    exactSymbol: fact(`${root} (CME Globex product code)`, spec),
    dataset: dataset({
      name: `${root} futures trades, book and statistics (exact SKU unverified)`,
      measures: ["EXECUTED_TRADE_VOLUME", "ORDER_BOOK_DEPTH", "OPEN_INTEREST"],
      priceConvention: fact(specNote, spec),
      quantityUnit: fact("contracts", spec),
      capabilities: caps({
        tradePrice: true,
        tradeQuantity: true,
        tradeGranularity: "unknown",
        aggressorSide: "unverified",
        bookDepth: true,
        openInterest: true,
      }),
      capabilityEvidence: null,
      temporalClass: "real_time",
    }),
    channel: "CME Globex market data platform / DataMine (not selected)",
    rights: cmeRights,
    terms: cmeTerms,
    costIds: ["cme-derived-data", "cme-non-display-c"],
    limitations: [
      "Exchange futures activity on one contract: never global OTC spot volume for the pair",
      "Contract specifications verified on CME's page; dataset fields/SKU not",
    ],
    status: "blocked",
    blockers: CME_BLOCKERS,
    checkedAt: LEDGER_AS_OF,
  });
};

const CME_TAPE = rec({
  id: "cme-fx-tape-plus-eurusd",
  provider: "CME Group",
  product: "FX Tape+",
  instrument: "EURUSD",
  venue: "FX Tape+ (four CME Group CLOBs)",
  venueSet: ["CME FX futures", "EBS Market", "FX Link", "FX Spot+"],
  coverageScope: "venue_set",
  productType: "consolidated_venue_tape",
  exactSymbol: fact(
    "EURUSD (one of 10 pair identifiers in client documentation)",
    E.cmeTapeRegister,
  ),
  dataset: dataset({
    name: "FX Tape+ reference prices and traded rates",
    capabilities: NONE,
    capabilityEvidence: null,
    temporalClass: "real_time",
    updateFrequency: fact("~250 ms reference intervals (client documentation)", E.cmeTapeRegister),
    history: fact(
      "DataMine catalogue entry 30 Mar–20 Oct 2026 (776 files) when checked; product page says DataMine 'coming soon'",
      E.cmeTapeRegister,
    ),
  }),
  channel: "WebSocket API (JSON) real-time; DataMine historical",
  rights: cmeRights,
  terms: cmeTerms,
  costIds: ["cme-derived-data"],
  limitations: [
    "Four specified CLOBs only — NOT a complete global OTC FX tape",
    "Pair availability varies by CLOB (e.g. USDZAR not on EBS; USDCNH not on FX Spot+)",
    "Volume/trade fields not documented on the public page",
  ],
  status: "blocked",
  blockers: [...CME_BLOCKERS, "Pair × CLOB × field coverage for EURUSD not verified with CME"],
  checkedAt: LEDGER_AS_OF,
});

const CME_FX55 = rec({
  id: "cme-historical-fx-55-eurusd",
  provider: "CME Group",
  product: "Historical FX price series (55 pairs) — separate from FX Tape+",
  instrument: "EURUSD",
  venue: "CME Group historical FX pricing product",
  coverageScope: "vendor_composite",
  productType: "reference_rate",
  exactSymbol: unknownFact(),
  dataset: dataset({
    name: "Historical FX prices (55 pairs)",
    priceConvention: fact("Price series only", E.cmeTapeRegister),
    capabilities: NONE,
    capabilityEvidence: E.cmeTapeRegister,
    temporalClass: "intraday_historical",
  }),
  channel: "DataMine (not selected)",
  rights: cmeRights,
  terms: cmeTerms,
  limitations: ["55-pair price coverage is NOT 55-pair FX Tape+ executed-volume coverage"],
  status: "blocked",
  blockers: [...CME_BLOCKERS, "Product name, fields and history not verified"],
  checkedAt: LEDGER_AS_OF,
});

// ── LBMA / Nasdaq, ICE IBA, CFTC ───────────────────────────────────────────────────────

const lbmaRecord = (instrument: MvpInstrument, metal: string) =>
  rec({
    id: `lbma-trade-data-${instrument.toLowerCase()}`,
    provider: "Nasdaq (LBMA Trade Data, owned by LBMA)",
    product: "LBMA Trade Data — daily and weekly reporting",
    instrument,
    venue: "Loco London / Loco Zurich OTC (LBMA member reports)",
    coverageScope: "member_reports",
    productType: "otc_trade_report",
    exactSymbol: unknownFact(),
    dataset: dataset({
      name: `LBMA Trade Data — ${metal}`,
      fields: fact(
        ["traded volume", "open volume", "asset class: spot, swaps/forwards, options, LLD"],
        E.lbmaPage,
      ),
      measures: ["AGGREGATED_TURNOVER"],
      capabilities: caps({ turnover: true, tradeGranularity: "aggregated" }),
      capabilityEvidence: E.lbmaPage,
      temporalClass: "daily_t_plus_1",
      granularity: fact(
        "Daily T+1 aggregates; weekly reports add deferred and holiday trades",
        E.lbmaPage,
      ),
    }),
    channel: "Nasdaq subscription; Bloomberg / LSEG distribution",
    costIds: [],
    limitations: [
      "Aggregated member reports: not intraday transactions",
      "'Open volume' sums unmatured trades without netting — not open interest",
    ],
    status: "context_only",
    blockers: [
      "No Nasdaq product, pricing or licence response",
      "Rights for derived display unknown",
    ],
    checkedAt: LEDGER_AS_OF,
  });

const iceRights = rightsMatrix({
  display_customer: right("denied", [E.ice23], ["public dissemination not permitted"]),
  redistribute: right(
    "denied",
    [E.ice23],
    ["needs redistribution licence, monthly reporting and per-client pre-approval"],
  ),
});
const iceRecord = (instrument: MvpInstrument, name: string) =>
  rec({
    id: `ice-iba-lbma-price-${instrument.toLowerCase()}`,
    provider: "ICE Benchmark Administration",
    product: name,
    instrument,
    venue: "ICE Benchmark Administration auction",
    coverageScope: "benchmark_administrator",
    productType: "benchmark",
    exactSymbol: unknownFact(),
    dataset: dataset({
      name,
      priceConvention: fact("Benchmark price administered by IBA", E.ice23),
      capabilities: NONE,
      capabilityEvidence: E.ice23,
      temporalClass: "scheduled_benchmark",
    }),
    channel: "IBA licence (not obtained)",
    rights: iceRights,
    limitations: ["A benchmark price, not intraday transaction volume"],
    status: "context_only",
    blockers: [
      "Customer display and third-party dissemination denied without a direct IBA licence structure",
    ],
    checkedAt: LEDGER_AS_OF,
  });

const cftcRecord = (instrument: MvpInstrument, contract: string) =>
  rec({
    id: `cftc-cot-${contract.toLowerCase()}-${instrument.toLowerCase()}`,
    provider: "U.S. Commodity Futures Trading Commission",
    product: "Commitments of Traders (Futures Only / Futures and Options Combined)",
    instrument,
    venue: `CFTC report for ${contract}`,
    coverageScope: "regulatory_report",
    productType: "positioning_report",
    exactSymbol: unknownFact(),
    dataset: dataset({
      name: "Commitments of Traders",
      capabilities: caps({ positioning: true }),
      capabilityEvidence: E.cftc,
      temporalClass: "weekly",
      granularity: fact("Tuesday positions, usually released Friday 3:30 p.m. ET", E.cftc),
      updateFrequency: fact(
        "Weekly; 2026 schedule lists weekly releases (holiday-delayed dates marked)",
        E.cftc,
      ),
    }),
    channel: "cftc.gov public reports",
    releasePolicy: "actual_release_timestamp",
    limitations: [
      "Delayed futures positioning context — not intraday volume",
      "Announced semiweekly publication is treated as planned until the live schedule shows it; the published 2026 schedule is weekly",
    ],
    status: "context_only",
    blockers: [
      "Reuse/display terms of CFTC public reports not verified",
      "Exact COT market name for the contract not verified",
    ],
    checkedAt: LEDGER_AS_OF,
  });

// ── Actual broker MT5 (intended broker unconfirmed) ───────────────────────────────────

const mt5Record = (instrument: MvpInstrument) =>
  rec({
    id: `mt5-broker-${instrument.toLowerCase()}`,
    provider:
      "Intended MT5 broker — not confirmed (Tickmill ticket 51742116690 is the only read-only enquiry)",
    product: "MT5 symbol data from the owner's terminal (CopyRates / CopyTicks / SymbolInfo)",
    instrument,
    venue: "Broker MT5 server (exact server not supplied)",
    coverageScope: "broker_server",
    productType: "broker_cfd",
    exactSymbol: unknownFact(),
    broker: { brokerId: "unconfirmed", server: unknownFact(), symbolProperties: unknownFact() },
    dataset: dataset({
      name: "MqlRates / MqlTick history",
      fields: fact(
        ["tick_volume", "real_volume", "spread", "bid", "ask", "last", "flags"],
        E.mql5Rates,
      ),
      measures: ["BROKER_TICK_ACTIVITY"],
      quantityUnit: fact(
        "tick_volume = tick count; real_volume = 'Trade volume' (meaning per broker unvalidated)",
        E.mql5Rates,
      ),
      capabilities: caps({ brokerTicks: true, quoteUpdates: true }),
      capabilityEvidence: E.mql5Tick,
      temporalClass: "intraday_historical",
    }),
    channel: "Owner's local MT5 terminal (read-only export)",
    rights: rightsMatrix({
      ingest: right("pending_review", [E.tickmill]),
      store: right("pending_review", [E.tickmill]),
      process: right("pending_review", [E.tickmill]),
    }),
    limitations: [
      "tick_volume is broker tick activity, never executed volume",
      "real_volume is not executed market volume unless validated for broker × server × symbol × timeframe",
      "TICK_FLAG_BUY/SELL mark 'a buy/sell deal' tick — not documented as aggressor side for broker CFDs",
    ],
    status: "blocked",
    blockers: [
      "Owner has not confirmed the intended broker, exact server or exact symbol",
      "SymbolInfo export (contract size, tick size/value, digits, volume min/max/step, currencies, sessions, swaps) not supplied",
      "tick_volume / real_volume population not profiled on the actual server",
      "Broker's written permission for read-only data transfer/storage outstanding",
    ],
    checkedAt: LEDGER_AS_OF,
  });

// ── Costs ──────────────────────────────────────────────────────────────────────────────

const noComponents = (over: Partial<CostQuote["components"]> = {}): CostQuote["components"] => ({
  minimum: null,
  realTime: null,
  historical: null,
  derivedNonDisplay: null,
  users: null,
  concurrency: null,
  support: null,
  retention: null,
  termination: null,
  ...over,
});

export const COSTS: CostQuote[] = [
  {
    id: "mh-option-b",
    provider: "Get Market History",
    product: "Display licence Option B (crypto spot, crypto perps, major FX)",
    amount: "99",
    currency: "USD",
    period: "month",
    basis: "vendor_quote",
    quotedAt: "2026-11-22",
    scope:
      "Up to 5 years history; Growth plan 100M bars/month; display licence; owner's preferred baseline (24 Nov)",
    accepted: false,
    supersedes: null,
    components: noComponents({
      minimum: "none; monthly; cancel any time",
      users: "500 MAU included; 2,000 for +$50/month",
      historical: "5-year depth",
    }),
    evidence: E.mhQuote,
  },
  {
    id: "mh-option-b-expanded",
    provider: "Get Market History",
    product: "Display licence Option B, expanded scope (adds metals, energy, indices)",
    amount: "125",
    currency: "USD",
    period: "month",
    basis: "proposed_agreement",
    quotedAt: "2026-11-30",
    scope:
      "As Option B plus commodities/global and indices/global from SWFX; 150M bars/month; no fee before production (≤25 testers)",
    accepted: false,
    supersedes: "mh-option-b",
    components: noComponents({
      minimum: "none; monthly; cancel any time",
      users: "500 MAU included; 2,000 for +$50/month",
      historical: "5-year depth",
      termination: "stop display; derived results retained",
    }),
    evidence: E.mhProposed,
  },
  {
    id: "coinapi-self-service",
    provider: "API BRICKS LTD (CoinAPI)",
    product: "CoinAPI self-service plans (crypto)",
    amount: "79",
    currency: "USD",
    period: "month",
    basis: "vendor_quote",
    quotedAt: "2026-11-24",
    scope:
      "Startup $79; Streamer $249; Pro $599 per month or pay-as-you-go; usage-based, not per user",
    accepted: false,
    supersedes: null,
    components: noComponents({ users: "not priced per user" }),
    evidence: E.ca24a,
  },
  {
    id: "finfeed-currencies",
    provider: "API BRICKS LTD (FinFeedAPI)",
    product: "FinFeedAPI Currencies API",
    amount: null,
    currency: "USD",
    period: "unknown",
    basis: "vendor_quote",
    quotedAt: "2026-11-24",
    scope: "Vendor: 'pricing is separate' — no figure obtained",
    accepted: false,
    supersedes: null,
    components: noComponents(),
    evidence: E.ca24a,
  },
  {
    id: "twelvedata-venture",
    provider: "Twelve Data",
    product: "Venture (business)",
    amount: "149",
    currency: "USD",
    period: "month",
    basis: "published_price",
    quotedAt: "2026-11-30",
    scope:
      "610 credits/min; tiers $149/$299/$499 monthly; insufficient for the combined workflow per the 24 Nov reply",
    accepted: false,
    supersedes: null,
    components: noComponents({ concurrency: "500 WS credits at the $149 tier" }),
    evidence: E.tdPricing,
  },
  {
    id: "twelvedata-enterprise",
    provider: "Twelve Data",
    product: "Enterprise (business)",
    amount: "1099",
    currency: "USD",
    period: "month",
    basis: "published_price",
    quotedAt: "2026-11-30",
    scope:
      "From $1,099/month ($912 billed yearly); 10,946–100,000 credits/min; 20% startup discount eligibility unknown",
    accepted: false,
    supersedes: null,
    components: noComponents({ retention: "raw data deleted within 30 days of cancellation" }),
    evidence: E.tdPricing,
  },
  {
    id: "lmax-data",
    provider: "LMAX Group",
    product: "LMAX market and Flow data",
    amount: null,
    currency: "USD",
    period: "month",
    basis: "vendor_quote",
    quotedAt: "2026-11-23",
    scope: "Monthly recurring charge depends on granularity; no figure supplied",
    accepted: false,
    supersedes: null,
    components: noComponents({ retention: "3 months standard" }),
    evidence: E.lmax23,
  },
  {
    id: "cme-derived-data",
    provider: "CME Group",
    product: "Derived Data License (Retail Pre and Post Trade, preliminary)",
    amount: "12500",
    currency: "USD",
    period: "quarter",
    basis: "preliminary_indication",
    quotedAt: "2026-11-24",
    scope:
      "Minimum per DCM (CME, COMEX, NYMEX, CBOT); variable; 6E needs CME, GC/MGC/SI/SIL need COMEX → at least $25,000/quarter for both",
    accepted: false,
    supersedes: null,
    components: noComponents({
      minimum: "$12,500 per quarter per DCM",
      derivedNonDisplay: "variable fee by use case",
    }),
    evidence: E.cme24,
  },
  {
    id: "cme-non-display-c",
    provider: "CME Group",
    product: "Non-Display Category C (C2 Research and Analysis)",
    amount: "363",
    currency: "USD",
    period: "unknown",
    basis: "search_snippet",
    quotedAt: "2026-11-30",
    scope:
      "Basic (1 application) licensee group; Premium $486; Enterprise $609 — from a snippet of the June 2026 fee list; period and per-exchange basis not readable",
    accepted: false,
    supersedes: null,
    components: noComponents({ derivedNonDisplay: "separate from the Derived Data License" }),
    evidence: E.cmeFees,
  },
];

// ── Ledger ─────────────────────────────────────────────────────────────────────────────

export const MAVI_QUALIFICATION_LEDGER: QualificationLedger = {
  version: QUALIFICATION_LEDGER_VERSION,
  asOf: LEDGER_AS_OF,
  records: [
    MH_EURUSD,
    mhMetal("XAUUSD", "2003-05-05"),
    mhMetal("XAGUSD", "2003-08-08"),
    caRecord("EURUSD", "EUR/USD", E.finfeed),
    caRecord("XAUUSD", "XAU/USD", E.ca24b),
    caRecord("XAGUSD", "XAG/USD", E.ca24b),
    tdRecord("EURUSD", "EUR/USD", E.td23, "Forex time series"),
    tdRecord("XAUUSD", "XAU/USD", E.tdCatalogue, "Commodities: Gold Spot"),
    tdRecord("XAGUSD", "XAG/USD", E.tdCatalogue, "Commodities: Silver Spot"),
    lmaxRt("EURUSD"),
    lmaxRt("XAUUSD"),
    lmaxRt("XAGUSD"),
    lmaxFlow("EURUSD"),
    lmaxFlow("XAUUSD"),
    lmaxFlow("XAGUSD"),
    LMAX_PREMIUM_EURUSD,
    lmaxHist("EURUSD"),
    lmaxHist("XAUUSD"),
    lmaxHist("XAGUSD"),
    cmeFuture(
      "EURUSD",
      "6E",
      "CME",
      "fx/g10/euro-fx/specs",
      "USD and cents per EUR; 125,000 EUR; tick 0.00005 = $6.25",
    ),
    CME_TAPE,
    CME_FX55,
    cmeFuture(
      "XAUUSD",
      "GC",
      "COMEX",
      "metals/precious/gold/specs",
      "USD and cents per troy oz; 100 oz; tick 0.10 = $10.00",
    ),
    cmeFuture(
      "XAUUSD",
      "MGC",
      "COMEX",
      "metals/precious/e-micro-gold/specs",
      "USD and cents per troy oz; 10 oz; tick 0.10 = $1.00",
    ),
    cmeFuture(
      "XAGUSD",
      "SI",
      "COMEX",
      "metals/precious/silver/specs",
      "USD and cents per troy oz; 5,000 oz; tick 0.005 = $25.00",
    ),
    cmeFuture(
      "XAGUSD",
      "SIL",
      "COMEX",
      "metals/precious/1000-oz-silver/specs",
      "USD and cents per troy oz; 1,000 oz; tick 0.005 = $5.00",
    ),
    lbmaRecord("XAUUSD", "gold"),
    lbmaRecord("XAGUSD", "silver"),
    iceRecord("XAUUSD", "LBMA Gold Price"),
    iceRecord("XAGUSD", "LBMA Silver Price"),
    cftcRecord("EURUSD", "6E"),
    cftcRecord("XAUUSD", "GC"),
    cftcRecord("XAGUSD", "SI"),
    mt5Record("EURUSD"),
    mt5Record("XAUUSD"),
    mt5Record("XAGUSD"),
  ],
  costs: COSTS,
};
