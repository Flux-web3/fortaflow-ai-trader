/**
 * FFB-105 — canonical MAVI instrument identity (contract "mavi-ic-1").
 *
 * MAVI needs identities the crypto VIE contract does not have: a broker's own spot/CFD symbol
 * on a named server, exchange futures with expiries and multipliers, venue/vendor spot
 * references. They are defined here, as a separate versioned contract, so the crypto VIE
 * contract (`vie/instrument.ts`, FFB-092) is not changed (FFB-105 AC-13). Shared primitives
 * are reused rather than copied: exact `Decimal`s and the entitlement status vocabulary.
 *
 * RULES
 *  - Identity is the full tuple (source, venue, broker server, product, venue instrument,
 *    contract month), never a ticker. "XAUUSD" on two brokers, or on SWFX, are three
 *    instruments; COMEX GC Dec-2026 and Feb-2027 are two.
 *  - Nothing is inferred from a name. Every contract field is supplied and carries its own
 *    provenance: `verified` (from the cited source), `unverified` (believed, not checked in
 *    this build) or `synthetic` (illustrative fixture). Consumers can see which.
 *  - Unknown or unsupported contract types fail closed.
 *  - Versions are effective-dated; a contract change is a new version, never an edit.
 */
import { compareDecimal, decimal, isPositive, type Decimal } from "../vie/decimal";
import type { EntitlementStatus } from "../vie/entitlements";
import { fractionDigits, isMultipleOf } from "./decimalMath";

export const MAVI_INSTRUMENT_CONTRACT_VERSION = "mavi-ic-1";

/** What kind of market the source is. Determines which product types are meaningful. */
export const VENUE_KINDS = [
  "broker",
  "exchange",
  "venue",
  "vendor_reference",
  "otc_report",
] as const;
export type VenueKind = (typeof VENUE_KINDS)[number];

export const MAVI_PRODUCT_TYPES = [
  "broker_cfd", // a broker's own spot/CFD instrument (MT5 symbol on a named server)
  "venue_spot", // spot traded/quoted on a named venue/ECN (e.g. a CLOB or a vendor's venue)
  "futures", // exchange-listed future with a contract month
  "otc_report", // reported OTC statistics (e.g. T+1 trade reporting)
] as const;
export type MaviProductType = (typeof MAVI_PRODUCT_TYPES)[number];

/** How a quantity of one unit of the instrument is expressed. */
export const QUANTITY_UNITS = ["lots", "contracts", "base_units", "troy_oz"] as const;
export type QuantityUnit = (typeof QUANTITY_UNITS)[number];

/**
 * Contract types whose turnover/notional is implemented. Anything else (inverse futures,
 * options, quanto, …) is representable only as `unsupported` and fails closed.
 */
export const CONTRACT_TYPES = ["spot_cfd", "spot", "linear_future", "unsupported"] as const;
export type ContractType = (typeof CONTRACT_TYPES)[number];

export type FieldProvenance = "verified" | "unverified" | "synthetic";

export interface Sourced<T> {
  value: T;
  provenance: FieldProvenance;
  /** Where the value comes from (document, page, broker server response). */
  ref: string;
}

/**
 * Price quotation: the price is `priceCurrency` per one `pricedUnit` of the base. EURUSD and
 * 6E are "USD per EUR"; GC/XAUUSD are "USD per troy_oz"; 6J would be "USD per JPY" while a
 * USDJPY broker quote is "JPY per USD" — the opposite direction, which `invert` must handle.
 */
export interface Quotation {
  priceCurrency: string;
  pricedUnit: string;
}

export interface SessionSpec {
  /** IANA timezone the trading day is defined in. */
  timezone: string;
  /** Local hour at which a new trading day starts (e.g. 17 for the NY FX roll). */
  tradingDayStartHour: number;
  /** Human description; not executable. */
  description: string;
}

export interface ExpirySpec {
  /** "YYYY-MM". */
  contractMonth: string;
  /** Last trading instant (UTC ms). */
  lastTradeMs: number;
}

export interface MaviInstrument {
  contractVersion: typeof MAVI_INSTRUMENT_CONTRACT_VERSION;
  /** Derived from the identity tuple; see `maviInstrumentId`. */
  id: string;
  sourceId: string; // the data source / platform, e.g. "mt5", "cme_globex", "swfx"
  providerId: string; // who delivers it, e.g. "broker:example", "market_history", "cme_datamine"
  venueId: string; // e.g. "comex", "cme", "swfx", "broker:example-live-01"
  venueKind: VenueKind;
  /** Exact symbol as the source publishes it (case-sensitive, suffixes kept). */
  sourceSymbol: string;
  /** Venue's own instrument id (often equal to the symbol; futures add the month code). */
  venueInstrumentId: string;
  productType: MaviProductType;
  /** Broker identity; required for broker_cfd, null otherwise. */
  broker: { brokerId: string; serverId: string } | null;
  base: string; // "EUR", "XAU", "XAG"
  quote: string; // "USD"
  settlementCurrency: string;
  contractType: ContractType;
  /** Base units per one quantity unit (6E: 125000 EUR; GC: 100 troy oz; broker lot: as stated). */
  contractSize: Sourced<Decimal>;
  contractSizeUnit: string; // "EUR", "troy_oz", "XAU_oz"
  quotation: Sourced<Quotation>;
  tickSize: Sourced<Decimal>;
  pricePrecision: number;
  quantity: {
    unit: QuantityUnit;
    min: Sourced<Decimal>;
    max: Sourced<Decimal> | null;
    step: Sourced<Decimal>;
  };
  session: Sourced<SessionSpec>;
  expiry: Sourced<ExpirySpec> | null;
  effectiveFromMs: number;
  effectiveToMs: number | null;
  symbolMapVersion: string;
  specVersion: string;
  entitlement: { status: EntitlementStatus; entitlementId: string | null };
  notes: string[];
}

export class MaviInstrumentError extends Error {
  override name = "MaviInstrumentError";
}

export class UnsupportedMaviContract extends Error {
  constructor(
    readonly instrumentId: string,
    reason: string,
  ) {
    super(`${instrumentId}: ${reason}`);
    this.name = "UnsupportedMaviContract";
  }
}

const TOKEN = /^[a-z][a-z0-9_.:-]{0,63}$/;
const SYMBOL = /^[A-Za-z0-9][A-Za-z0-9_.\-#+]{0,39}$/;
const CCY = /^[A-Z]{3,5}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The identity tuple, in a fixed order. Two instruments are the same only if all match. */
export function maviInstrumentId(i: {
  sourceId: string;
  venueId: string;
  broker: { serverId: string } | null;
  productType: MaviProductType;
  venueInstrumentId: string;
  expiry: { value: { contractMonth: string } } | null;
}): string {
  return [
    "mavi",
    i.sourceId,
    i.venueId,
    i.broker ? i.broker.serverId : "-",
    i.productType,
    i.venueInstrumentId,
    i.expiry ? i.expiry.value.contractMonth : "-",
  ].join("|");
}

export type MaviInstrumentInput = Omit<MaviInstrument, "id" | "contractVersion">;

const PRODUCT_FOR_KIND: Record<VenueKind, readonly MaviProductType[]> = {
  broker: ["broker_cfd"],
  exchange: ["futures"],
  venue: ["venue_spot"],
  vendor_reference: ["venue_spot"],
  otc_report: ["otc_report"],
};

/** Builds and validates one instrument version. Every rule fails closed with a reason. */
export function defineMaviInstrument(input: MaviInstrumentInput): MaviInstrument {
  const where = `${input.sourceId}:${input.venueId}:${input.sourceSymbol}`;
  const fail = (msg: string): never => {
    throw new MaviInstrumentError(`${where}: ${msg}`);
  };
  for (const [k, v] of [
    ["sourceId", input.sourceId],
    ["venueId", input.venueId],
    ["symbolMapVersion", input.symbolMapVersion],
    ["specVersion", input.specVersion],
  ] as const) {
    if (!TOKEN.test(v)) fail(`${k} ${JSON.stringify(v)} is not a valid token`);
  }
  if (!input.providerId) fail("providerId is required");
  if (!SYMBOL.test(input.sourceSymbol)) fail(`source symbol ${JSON.stringify(input.sourceSymbol)}`);
  if (!SYMBOL.test(input.venueInstrumentId))
    fail(`venue instrument id ${JSON.stringify(input.venueInstrumentId)}`);
  if (!(VENUE_KINDS as readonly string[]).includes(input.venueKind))
    fail(`venue kind ${input.venueKind}`);
  if (!(MAVI_PRODUCT_TYPES as readonly string[]).includes(input.productType))
    fail(`product type ${input.productType}`);
  if (!PRODUCT_FOR_KIND[input.venueKind].includes(input.productType)) {
    fail(`${input.productType} is not a product a ${input.venueKind} source offers`);
  }
  if (!(CONTRACT_TYPES as readonly string[]).includes(input.contractType))
    fail(`contract type ${input.contractType}`);
  for (const c of [input.base, input.quote, input.settlementCurrency]) {
    if (!CCY.test(c)) fail(`currency/asset code ${JSON.stringify(c)}`);
  }
  if (input.base === input.quote) fail("base equals quote");

  // Broker identity is mandatory for a broker instrument and forbidden otherwise.
  if (input.productType === "broker_cfd") {
    if (!input.broker || !input.broker.brokerId || !input.broker.serverId) {
      fail("a broker instrument needs the broker and the exact server");
    }
  } else if (input.broker) fail("only broker instruments carry a broker identity");

  // Contract type must match the product.
  const contractForProduct: Record<MaviProductType, readonly ContractType[]> = {
    broker_cfd: ["spot_cfd", "unsupported"],
    venue_spot: ["spot", "spot_cfd", "unsupported"],
    futures: ["linear_future", "unsupported"],
    otc_report: ["spot", "unsupported"],
  };
  if (!contractForProduct[input.productType].includes(input.contractType)) {
    fail(`contract type ${input.contractType} does not fit product ${input.productType}`);
  }

  // Futures need a contract month and last-trade time; non-futures must not have one.
  if (input.productType === "futures") {
    if (!input.expiry) fail("a future needs its contract month and last trading time");
    else {
      if (!MONTH.test(input.expiry.value.contractMonth))
        fail(`contract month ${input.expiry.value.contractMonth}`);
      if (!Number.isFinite(input.expiry.value.lastTradeMs)) fail("last trading time");
    }
  } else if (input.expiry) fail("only futures carry an expiry");

  // Numeric contract fields.
  for (const [k, s] of [
    ["contractSize", input.contractSize],
    ["tickSize", input.tickSize],
    ["quantity.min", input.quantity.min],
    ["quantity.step", input.quantity.step],
  ] as const) {
    decimal(s.value);
    if (!isPositive(s.value)) fail(`${k} must be positive`);
    if (!s.ref) fail(`${k} has no source reference`);
  }
  if (input.quantity.max) {
    decimal(input.quantity.max.value);
    if (compareDecimal(input.quantity.max.value, input.quantity.min.value) < 0)
      fail("quantity max below min");
  }
  if (!isMultipleOf(input.quantity.min.value, input.quantity.step.value))
    fail("quantity min is not a multiple of the step");
  if (!(QUANTITY_UNITS as readonly string[]).includes(input.quantity.unit))
    fail(`quantity unit ${input.quantity.unit}`);
  if (
    !Number.isInteger(input.pricePrecision) ||
    input.pricePrecision < 0 ||
    input.pricePrecision > 12
  ) {
    fail("price precision");
  }
  if (fractionDigits(input.tickSize.value) > input.pricePrecision) {
    fail("tick size has more decimals than the price precision");
  }
  if (!input.quotation.value.priceCurrency || !input.quotation.value.pricedUnit) fail("quotation");
  if (input.quotation.value.priceCurrency !== input.quote) {
    fail(
      `price is quoted in ${input.quotation.value.priceCurrency} but the quote currency is ${input.quote}`,
    );
  }

  // Session.
  const s = input.session.value;
  if (
    !s.timezone ||
    !Number.isInteger(s.tradingDayStartHour) ||
    s.tradingDayStartHour < 0 ||
    s.tradingDayStartHour > 23
  ) {
    fail("session timezone / trading-day start");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: s.timezone });
  } catch {
    fail(`unknown timezone ${s.timezone}`);
  }

  // Effective dating.
  if (!Number.isFinite(input.effectiveFromMs)) fail("effectiveFrom");
  if (input.effectiveToMs !== null && !(input.effectiveToMs > input.effectiveFromMs)) {
    fail("effectiveTo must be after effectiveFrom");
  }

  // A broker contract can never be "verified" from anything but that broker's own spec.
  if (input.productType === "broker_cfd" && input.contractSize.provenance === "verified") {
    if (!/broker|server|mt5/i.test(input.contractSize.ref)) {
      fail("a verified broker contract size must cite the broker's own specification");
    }
  }

  const id = maviInstrumentId(input);
  return Object.freeze({ ...input, id, contractVersion: MAVI_INSTRUMENT_CONTRACT_VERSION });
}

/** Fields that are not `verified`, so a consumer can label a result indicative. */
export function unverifiedFields(i: MaviInstrument): string[] {
  const fields: [string, FieldProvenance][] = [
    ["contractSize", i.contractSize.provenance],
    ["quotation", i.quotation.provenance],
    ["tickSize", i.tickSize.provenance],
    ["quantity.min", i.quantity.min.provenance],
    ["quantity.step", i.quantity.step.provenance],
    ["session", i.session.provenance],
  ];
  if (i.quantity.max) fields.push(["quantity.max", i.quantity.max.provenance]);
  if (i.expiry) fields.push(["expiry", i.expiry.provenance]);
  return fields.filter(([, p]) => p !== "verified").map(([f]) => f);
}

/**
 * The effective-dated registry. Versions of one identity may not overlap in time; resolution
 * is by the full identity and an instant, never by symbol.
 */
export class MaviRegistry {
  private readonly versions = new Map<string, MaviInstrument[]>();

  constructor(instruments: readonly MaviInstrument[]) {
    for (const inst of instruments) {
      const list = this.versions.get(inst.id) ?? [];
      for (const other of list) {
        const aEnd = inst.effectiveToMs ?? Number.POSITIVE_INFINITY;
        const bEnd = other.effectiveToMs ?? Number.POSITIVE_INFINITY;
        if (inst.effectiveFromMs < bEnd && other.effectiveFromMs < aEnd) {
          throw new MaviInstrumentError(
            `${inst.id}: overlapping effective versions ${other.specVersion} / ${inst.specVersion}`,
          );
        }
      }
      list.push(inst);
      list.sort((a, b) => a.effectiveFromMs - b.effectiveFromMs);
      this.versions.set(inst.id, list);
    }
  }

  /** The version in effect at `atMs`, or null (never the nearest one). */
  resolve(id: string, atMs: number): MaviInstrument | null {
    for (const v of this.versions.get(id) ?? []) {
      if (atMs >= v.effectiveFromMs && (v.effectiveToMs === null || atMs < v.effectiveToMs))
        return v;
    }
    return null;
  }

  /**
   * Every identity publishing this exact symbol. More than one means the symbol alone does
   * not identify an instrument (a same-symbol collision); callers must disambiguate.
   */
  candidatesForSymbol(sourceSymbol: string): string[] {
    const ids = new Set<string>();
    for (const [id, list] of this.versions)
      if (list.some((v) => v.sourceSymbol === sourceSymbol)) ids.add(id);
    return [...ids].sort();
  }

  ids(): string[] {
    return [...this.versions.keys()].sort();
  }
}

/** Two identities are the same instrument only if every identity field matches. */
export const sameInstrument = (
  a: Pick<MaviInstrument, "id">,
  b: Pick<MaviInstrument, "id">,
): boolean => a.id === b.id;

/** Throws unless the contract type has an implemented notional method. */
export function requireSupportedContract(i: MaviInstrument): void {
  if (i.contractType === "unsupported") {
    throw new UnsupportedMaviContract(
      i.id,
      "this contract type has no implemented conversion and fails closed",
    );
  }
}
