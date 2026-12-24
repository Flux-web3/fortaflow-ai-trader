/**
 * FFB-105 — MAVI MVP scope guard, cross-market reference mappings, and reference-product
 * templates.
 *
 * A broker XAUUSD and COMEX GC are different instruments with different contracts, sessions
 * and prices (basis). A mapping records that one is a *reference* for the other; it never
 * merges their series or makes their quantities interchangeable (AC-10).
 */
import { decimal, type Decimal } from "../vie/decimal";
import type { MaviInstrument, MaviRegistry, Sourced, SessionSpec, Quotation } from "./instrument";

/** The approved MAVI MVP instrument set (MAVI Scope Decision, 20–24 Nov 2026). */
export const MAVI_MVP_PAIRS = [
  { pair: "EURUSD", base: "EUR", quote: "USD" },
  { pair: "XAUUSD", base: "XAU", quote: "USD" },
  { pair: "XAGUSD", base: "XAG", quote: "USD" },
] as const;

export class ScopeError extends Error {
  override name = "ScopeError";
}

/**
 * Refuses anything outside EURUSD/XAUUSD/XAGUSD economics. Additional FX pairs, other metals,
 * energy, indices and agriculture are P2/Conditional and are not admitted by this contract.
 */
export function assertMaviScope(i: Pick<MaviInstrument, "base" | "quote" | "id">): void {
  if (!MAVI_MVP_PAIRS.some((p) => p.base === i.base && p.quote === i.quote)) {
    throw new ScopeError(
      `${i.id}: ${i.base}/${i.quote} is outside the MAVI MVP (EURUSD, XAUUSD, XAGUSD)`,
    );
  }
}

export type ReferenceRelation = "futures_reference" | "venue_reference";

export interface ReferenceMapping {
  id: string;
  /** The user-facing instrument (a broker symbol or a venue spot instrument). */
  subjectInstrumentId: string;
  /** Reference identities: one venue instrument, or the contract months of one futures root. */
  referenceInstrumentIds: string[];
  relation: ReferenceRelation;
  /** Price relationship that must be preserved, never assumed away. */
  basis: "futures_vs_spot" | "venue_vs_broker";
  /** The only permitted interpretation of the pair. */
  permittedUse: "activity_confirmation_or_divergence_only";
  mappingVersion: string;
  notes: string[];
}

export class ReferenceError extends Error {
  override name = "ReferenceError";
}

/**
 * Validates a mapping against the registry at `atMs`: both sides exist and differ, the
 * economics (base/quote) match, the relation fits the product types, and futures references
 * stay one product root. Raw quantities are never combined across a mapping.
 */
export function validateReference(
  m: ReferenceMapping,
  registry: MaviRegistry,
  atMs: number,
): string[] {
  const out: string[] = [];
  const subject = registry.resolve(m.subjectInstrumentId, atMs);
  if (!subject) return [`subject ${m.subjectInstrumentId} is not in effect at that time`];
  if (!m.referenceInstrumentIds.length) out.push("no reference instruments");
  const refs = m.referenceInstrumentIds.map((id) => ({ id, inst: registry.resolve(id, atMs) }));
  for (const { id, inst } of refs) {
    if (!inst) {
      // A futures contract month may legitimately not be listed yet / already expired.
      continue;
    }
    if (inst.id === subject.id) out.push("a reference cannot be the subject itself");
    if (inst.base !== subject.base || inst.quote !== subject.quote) {
      out.push(
        `${id}: ${inst.base}/${inst.quote} does not reference ${subject.base}/${subject.quote}`,
      );
    }
    if (m.relation === "futures_reference" && inst.productType !== "futures") {
      out.push(`${id}: a futures reference must be a futures contract`);
    }
    if (m.relation === "venue_reference" && inst.productType !== "venue_spot") {
      out.push(`${id}: a venue reference must be a venue spot instrument`);
    }
  }
  if (refs.every((r) => r.inst === null))
    out.push("no reference instrument is in effect at that time");
  const roots = new Set(
    refs.filter((r) => r.inst).map((r) => `${r.inst!.venueId}|${r.inst!.sourceSymbol}`),
  );
  if (roots.size > 1)
    out.push("a mapping must not mix products (e.g. GC and MGC are separate mappings)");
  if (m.relation === "futures_reference" && m.basis !== "futures_vs_spot")
    out.push("futures reference basis must be futures_vs_spot");
  if (m.permittedUse !== "activity_confirmation_or_divergence_only")
    out.push("unsupported permitted use");
  try {
    assertMaviScope(subject);
  } catch (e) {
    out.push((e as Error).message);
  }
  return out;
}

/** Series keys stay per-instrument: a mapping can never produce one merged series. */
export function seriesKey(instrumentId: string, measureType: string, unit: string): string {
  return `${instrumentId}#${measureType}#${unit}`;
}

// ── Reference-product templates ────────────────────────────────────────────────────────
//
// FFB-106: every field below was read on CME Group's own contract-specification page on
// 30 Nov 2026 (fetched through a rendering proxy because cmegroup.com does not resolve from
// this build environment). The page URL is the `ref`. What CME publishes as a *rule* — the
// listing cycle and the termination of trading — is recorded as text; a concrete last-trade
// date derived from it is NOT verified, because the exchange holiday calendar is not modelled.

const CME_READ = "read 2026-11-30";
const cmeRef = (path: string): string => `https://www.cmegroup.com/markets/${path} (${CME_READ})`;

export interface ReferenceProductTemplate {
  root: string; // CME Globex product code as published
  venueId: "cme" | "comex";
  base: string;
  quote: string;
  contractSize: Sourced<Decimal>;
  contractSizeUnit: string;
  quotation: Sourced<Quotation>;
  /** Outright minimum price fluctuation on CME Globex, and its value per contract in USD. */
  minimumTick: Sourced<{ tick: Decimal; valueUsd: Decimal }>;
  session: Sourced<SessionSpec>;
  /** Published rules, verbatim in substance. Concrete dates derived from them are unverified. */
  listingRule: Sourced<string>;
  terminationRule: Sourced<string>;
  settlement: Sourced<"deliverable">;
  rulebookChapter: string | null;
}

const verified = <T>(value: T, path: string): Sourced<T> => ({
  value,
  provenance: "verified",
  ref: cmeRef(path),
});

const METALS_SESSION =
  "CME Globex Sun–Fri 5:00 p.m.–4:00 p.m. CT, 60-minute break daily from 4:00 p.m. CT";

const template = (
  t: Omit<
    ReferenceProductTemplate,
    | "contractSize"
    | "contractSizeUnit"
    | "quotation"
    | "minimumTick"
    | "session"
    | "listingRule"
    | "terminationRule"
    | "settlement"
  > & {
    path: string;
    size: string;
    sizeUnit: string;
    pricedUnit: string;
    tick: string;
    tickValueUsd: string;
    sessionText: string;
    listing: string;
    termination: string;
  },
): ReferenceProductTemplate => ({
  root: t.root,
  venueId: t.venueId,
  base: t.base,
  quote: t.quote,
  contractSize: verified(decimal(t.size), t.path),
  contractSizeUnit: t.sizeUnit,
  quotation: verified({ priceCurrency: "USD", pricedUnit: t.pricedUnit }, t.path),
  minimumTick: verified({ tick: decimal(t.tick), valueUsd: decimal(t.tickValueUsd) }, t.path),
  session: verified(
    { timezone: "America/Chicago", tradingDayStartHour: 17, description: t.sessionText },
    t.path,
  ),
  listingRule: verified(t.listing, t.path),
  terminationRule: verified(t.termination, t.path),
  settlement: verified("deliverable", t.path),
  rulebookChapter: t.rulebookChapter,
});

export const REFERENCE_PRODUCTS: Readonly<
  Record<"6E" | "GC" | "MGC" | "SI" | "SIL", ReferenceProductTemplate>
> = Object.freeze({
  "6E": template({
    root: "6E",
    venueId: "cme",
    base: "EUR",
    quote: "USD",
    path: "fx/g10/euro-fx/specs",
    size: "125000",
    sizeUnit: "EUR",
    pricedUnit: "EUR",
    tick: "0.00005",
    tickValueUsd: "6.25",
    sessionText:
      "CME Globex Sun–Fri 5:00 p.m.–4:00 p.m. CT, 60-minute break daily from 4:00 p.m. CT",
    listing:
      "Quarterly (Mar, Jun, Sep, Dec) for 20 consecutive quarters; serial contracts for 16 months",
    termination: "9:16 a.m. CT, 2 business days prior to the third Wednesday of the contract month",
    rulebookChapter: null,
  }),
  GC: template({
    root: "GC",
    venueId: "comex",
    base: "XAU",
    quote: "USD",
    path: "metals/precious/gold/specs",
    size: "100",
    sizeUnit: "troy_oz",
    pricedUnit: "troy_oz",
    tick: "0.1",
    tickValueUsd: "10",
    sessionText: METALS_SESSION,
    listing: "Monthly for 26 consecutive months; any Jun and Dec in the nearest 72 months",
    termination: "12:30 p.m. CT on the third last business day of the contract month",
    rulebookChapter: "COMEX 113",
  }),
  MGC: template({
    root: "MGC",
    venueId: "comex",
    base: "XAU",
    quote: "USD",
    path: "metals/precious/e-micro-gold/specs",
    size: "10",
    sizeUnit: "troy_oz",
    pricedUnit: "troy_oz",
    tick: "0.1",
    tickValueUsd: "1",
    sessionText: METALS_SESSION,
    listing: "Any Feb, Apr, Jun, Aug, Oct and Dec in the nearest 24 months",
    termination: "Third last business day of the contract month (time not stated on the page)",
    rulebookChapter: "COMEX 120",
  }),
  SI: template({
    root: "SI",
    venueId: "comex",
    base: "XAG",
    quote: "USD",
    path: "metals/precious/silver/specs",
    size: "5000",
    sizeUnit: "troy_oz",
    pricedUnit: "troy_oz",
    tick: "0.005",
    tickValueUsd: "25",
    sessionText: METALS_SESSION,
    listing: "Monthly for 26 consecutive months; any Jul and Dec in the nearest 60 months",
    termination: "12:25 p.m. CT on the third last business day of the contract month",
    rulebookChapter: "COMEX 112",
  }),
  SIL: template({
    root: "SIL",
    venueId: "comex",
    base: "XAG",
    quote: "USD",
    path: "metals/precious/1000-oz-silver/specs",
    size: "1000",
    sizeUnit: "troy_oz",
    pricedUnit: "troy_oz",
    tick: "0.005",
    tickValueUsd: "5",
    sessionText: METALS_SESSION,
    listing:
      "Monthly for 3 consecutive months; any Jan, Mar, May, Jul, Sep and Dec within the nearest 12 months",
    termination: "Third last business day of the contract month (time not stated on the page)",
    rulebookChapter: "COMEX 121",
  }),
});
