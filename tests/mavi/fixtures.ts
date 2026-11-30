/**
 * FFB-105 golden fixtures for EURUSD, XAUUSD and XAGUSD.
 *
 * LABELLING (read before reusing a value):
 *  - Futures contract SIZES (6E 125,000 EUR; GC 100 oz; MGC 10 oz; SI 5,000 oz; SIL 1,000 oz)
 *    are `verified` against the MAVI specification, which cites CME (see references.ts).
 *  - Futures tick sizes, contract months and last-trade times here are ILLUSTRATIVE
 *    (`synthetic`): CME pages were unreachable from the build, and real expiries must come
 *    from the exchange calendar (FFB-106/FFB-107).
 *  - Every broker contract (lot size, tick, min/max/step) is SYNTHETIC: "Example Broker" is
 *    not a real broker. Real values must come from the exact broker server's specification.
 *  - The SWFX (Market History) instruments reflect the provider's 25 Nov 2026 email
 *    description (bid-side CFD quotes); their contract fields are `unverified`.
 */
import { decimal, type Decimal } from "../../src/lib/vie/decimal";
import {
  defineMaviInstrument,
  type MaviInstrument,
  type MaviInstrumentInput,
  type SessionSpec,
  type Sourced,
} from "../../src/lib/mavi/instrument";
import { REFERENCE_PRODUCTS } from "../../src/lib/mavi/references";

export const T0 = Date.UTC(2026, 0, 1);
export const SYMBOL_MAP = "smap-fixture-1";

const syn = <T>(
  value: T,
  ref = "synthetic fixture (Example Broker, not a real broker)",
): Sourced<T> => ({
  value,
  provenance: "synthetic",
  ref,
});
const nySession: SessionSpec = {
  timezone: "America/New_York",
  tradingDayStartHour: 17,
  description: "FX day rolls 17:00 New York",
};

function broker(
  symbol: string,
  base: string,
  o: {
    serverId?: string;
    contractSize: string;
    sizeUnit: string;
    tick: string;
    precision: number;
    min?: string;
    step?: string;
    max?: string;
    from?: number;
    to?: number | null;
    spec?: string;
  },
): MaviInstrument {
  const input: MaviInstrumentInput = {
    sourceId: "mt5",
    providerId: "synthetic:example-broker",
    venueId: "broker:example",
    venueKind: "broker",
    sourceSymbol: symbol,
    venueInstrumentId: symbol,
    productType: "broker_cfd",
    broker: { brokerId: "example", serverId: o.serverId ?? "example-live01" },
    base,
    quote: "USD",
    settlementCurrency: "USD",
    contractType: "spot_cfd",
    contractSize: syn(decimal(o.contractSize)),
    contractSizeUnit: o.sizeUnit,
    quotation: syn({ priceCurrency: "USD", pricedUnit: o.sizeUnit === "EUR" ? "EUR" : "troy_oz" }),
    tickSize: syn(decimal(o.tick)),
    pricePrecision: o.precision,
    quantity: {
      unit: "lots",
      min: syn(decimal(o.min ?? "0.01")),
      max: syn(decimal(o.max ?? "50")),
      step: syn(decimal(o.step ?? "0.01")),
    },
    session: syn(nySession),
    expiry: null,
    effectiveFromMs: o.from ?? T0,
    effectiveToMs: o.to ?? null,
    symbolMapVersion: SYMBOL_MAP,
    specVersion: o.spec ?? `example-${symbol.toLowerCase()}-v1`,
    entitlement: { status: "synthetic_only", entitlementId: "ent-synthetic" },
    notes: ["Synthetic broker contract for tests; not a real broker specification."],
  };
  return defineMaviInstrument(input);
}

/** Broker EURUSD: 1 lot = 100,000 EUR (synthetic), 5-decimal quotes. */
export const BROKER_EURUSD = broker("EURUSD", "EUR", {
  contractSize: "100000",
  sizeUnit: "EUR",
  tick: "0.00001",
  precision: 5,
});

/**
 * Broker XAUUSD with an effective-dated contract change: 100 oz/lot until 2026-07-01, then
 * 10 oz/lot (an illustrative broker contract change — AC-9).
 */
export const XAU_CHANGE_MS = Date.UTC(2026, 6, 1);
export const BROKER_XAUUSD_V1 = broker("XAUUSD", "XAU", {
  contractSize: "100",
  sizeUnit: "troy_oz",
  tick: "0.01",
  precision: 2,
  to: XAU_CHANGE_MS,
  spec: "example-xauusd-v1",
});
export const BROKER_XAUUSD_V2 = broker("XAUUSD", "XAU", {
  contractSize: "10",
  sizeUnit: "troy_oz",
  tick: "0.01",
  precision: 2,
  from: XAU_CHANGE_MS,
  spec: "example-xauusd-v2",
});

/** Broker XAGUSD: 5,000 oz/lot (synthetic), 3-decimal quotes. */
export const BROKER_XAGUSD = broker("XAGUSD", "XAG", {
  contractSize: "5000",
  sizeUnit: "troy_oz",
  tick: "0.001",
  precision: 3,
});

/** Same symbol, different broker server: a different instrument (collision fixture). */
export const OTHER_SERVER_XAUUSD = broker("XAUUSD", "XAU", {
  serverId: "example-demo02",
  contractSize: "1",
  sizeUnit: "troy_oz",
  tick: "0.01",
  precision: 2,
  spec: "example-demo-xauusd-v1",
});

/** SWFX (via Market History) spot CFD quotes, per the provider's 25 Nov 2026 description. */
function swfx(symbol: string, base: string): MaviInstrument {
  const unverified = <T>(value: T): Sourced<T> => ({
    value,
    provenance: "unverified",
    ref: "Market History email 25 Nov 2026",
  });
  return defineMaviInstrument({
    sourceId: "swfx",
    providerId: "market_history",
    venueId: "swfx",
    venueKind: "vendor_reference",
    sourceSymbol: symbol,
    venueInstrumentId: symbol,
    productType: "venue_spot",
    broker: null,
    base,
    quote: "USD",
    settlementCurrency: "USD",
    contractType: "spot_cfd",
    contractSize: unverified(decimal("1")),
    contractSizeUnit: "troy_oz",
    quotation: unverified({ priceCurrency: "USD", pricedUnit: "troy_oz" }),
    tickSize: unverified(decimal("0.001")),
    pricePrecision: 3,
    quantity: {
      unit: "troy_oz",
      min: unverified(decimal("0.001")),
      max: null,
      step: unverified(decimal("0.001")),
    },
    session: unverified({
      timezone: "UTC",
      tradingDayStartHour: 0,
      description: "quotes around the clock (provider)",
    }),
    expiry: null,
    effectiveFromMs: T0,
    effectiveToMs: null,
    symbolMapVersion: SYMBOL_MAP,
    specVersion: `swfx-${symbol.toLowerCase()}-v1`,
    // Personal-use FX/metals rights are pending review; commercial Option B is not accepted.
    entitlement: { status: "pending_review", entitlementId: null },
    notes: ["Vendor description only; bid side of SWFX CFD quotes; volume is quoted volume."],
  });
}
export const SWFX_XAUUSD = swfx("XAUUSD", "XAU");

/**
 * One futures contract month from a CME-verified reference template (FFB-106). Contract
 * size, quotation, tick and session come from the template (`verified`). The last-trade
 * instant is derived by hand from CME's published termination rule and is `unverified`:
 * the exchange holiday calendar is not modelled, and MGC/SIL publish no time of day.
 */
export function future(
  root: keyof typeof REFERENCE_PRODUCTS,
  monthCode: string,
  contractMonth: string,
  lastTradeIso: string,
  precision: number,
  lastTradeNote = "derived from the CME termination rule; holiday calendar not verified",
): MaviInstrument {
  const t = REFERENCE_PRODUCTS[root];
  const illustrative = <T>(value: T): Sourced<T> => ({
    value,
    provenance: "synthetic",
    ref: "illustrative fixture value (CME publishes no lot limits for this use)",
  });
  return defineMaviInstrument({
    sourceId: "cme_globex",
    providerId: "synthetic:cme-reference-fixture",
    venueId: t.venueId,
    venueKind: "exchange",
    sourceSymbol: root,
    venueInstrumentId: `${root}${monthCode}`,
    productType: "futures",
    broker: null,
    base: t.base,
    quote: t.quote,
    settlementCurrency: t.quote,
    contractType: "linear_future",
    contractSize: t.contractSize,
    contractSizeUnit: t.contractSizeUnit,
    quotation: t.quotation,
    tickSize: { ...t.minimumTick, value: t.minimumTick.value.tick },
    pricePrecision: precision,
    quantity: {
      unit: "contracts",
      min: illustrative(decimal("1")),
      max: null,
      step: illustrative(decimal("1")),
    },
    session: t.session,
    expiry: {
      value: { contractMonth, lastTradeMs: Date.parse(lastTradeIso) },
      provenance: "unverified",
      ref: `${t.terminationRule.value} — ${lastTradeNote}`,
    },
    effectiveFromMs: T0,
    effectiveToMs: null,
    symbolMapVersion: SYMBOL_MAP,
    specVersion: `cme-${root.toLowerCase()}-${contractMonth}-v1`,
    entitlement: { status: "synthetic_only", entitlementId: "ent-synthetic" },
    notes: [
      "Contract size, quotation, tick and session verified on CME's specification page (FFB-106).",
      "Provider is a synthetic fixture: no CME data or licence is involved.",
    ],
  });
}

// Last-trade instants per CME rules (CT → UTC: CST = UTC−6, CDT = UTC−5 from 14 Mar 2027).
// 6E: 9:16 CT two business days before the third Wednesday. GC: 12:30 CT, SI: 12:25 CT on the
// third last business day. MGC/SIL: third last business day; time not published — GC/SI time
// assumed.
const NO_TIME =
  "derived from the CME termination rule; time of day not published (GC/SI time assumed)";
export const E6_DEC26 = future("6E", "Z6", "2026-12", "2026-12-14T15:16:00Z", 5);
export const E6_MAR27 = future("6E", "H7", "2027-03", "2027-03-15T14:16:00Z", 5);
export const GC_DEC26 = future("GC", "Z6", "2026-12", "2026-12-29T18:30:00Z", 1);
export const GC_FEB27 = future("GC", "G7", "2027-02", "2027-02-24T18:30:00Z", 1);
export const MGC_DEC26 = future("MGC", "Z6", "2026-12", "2026-12-29T18:30:00Z", 1, NO_TIME);
export const SI_DEC26 = future("SI", "Z6", "2026-12", "2026-12-29T18:25:00Z", 3);
export const SI_MAR27 = future("SI", "H7", "2027-03", "2027-03-29T17:25:00Z", 3);
export const SIL_DEC26 = future("SIL", "Z6", "2026-12", "2026-12-29T18:25:00Z", 3, NO_TIME);

export const ALL_FIXTURES: readonly MaviInstrument[] = [
  BROKER_EURUSD,
  BROKER_XAUUSD_V1,
  BROKER_XAUUSD_V2,
  BROKER_XAGUSD,
  OTHER_SERVER_XAUUSD,
  SWFX_XAUUSD,
  E6_DEC26,
  E6_MAR27,
  GC_DEC26,
  GC_FEB27,
  MGC_DEC26,
  SI_DEC26,
  SI_MAR27,
  SIL_DEC26,
];

export const d = (s: string): Decimal => decimal(s);
