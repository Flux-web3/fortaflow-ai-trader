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
// Contract sizes below are `verified` against the MAVI Product & Technical Specification
// (Notion, 25 Nov 2026), which cites CME Group's published specifications. CME's own pages
// could not be reached from this build environment (DNS failure), so every other field —
// quotation, tick size, session hours, listed months, last-trade rules — is `unverified`
// and must be confirmed against CME before use (FFB-106 / FFB-133).

const MAVI_SPEC_REF =
  "MAVI Product & Technical Specification §2 (Notion 41e1ae14…210b), citing CME specs";
const UNVERIFIED_REF = "CME product page not reachable from build; to verify in FFB-106";

export interface ReferenceProductTemplate {
  root: string; // product code as published
  venueId: "cme" | "comex";
  base: string;
  quote: string;
  contractSize: Sourced<Decimal>;
  contractSizeUnit: string;
  quotation: Sourced<Quotation>;
  /** No tick size is asserted: it must be supplied per contract from a verified source. */
  session: Sourced<SessionSpec>;
}

const exchangeSession = (desc: string): Sourced<SessionSpec> => ({
  value: { timezone: "America/Chicago", tradingDayStartHour: 17, description: desc },
  provenance: "unverified",
  ref: UNVERIFIED_REF,
});

export const REFERENCE_PRODUCTS: Readonly<
  Record<"6E" | "GC" | "MGC" | "SI" | "SIL", ReferenceProductTemplate>
> = Object.freeze({
  "6E": {
    root: "6E",
    venueId: "cme",
    base: "EUR",
    quote: "USD",
    contractSize: { value: decimal("125000"), provenance: "verified", ref: MAVI_SPEC_REF },
    contractSizeUnit: "EUR",
    quotation: {
      value: { priceCurrency: "USD", pricedUnit: "EUR" },
      provenance: "unverified",
      ref: UNVERIFIED_REF,
    },
    session: exchangeSession("CME Globex FX futures session (unverified)"),
  },
  GC: {
    root: "GC",
    venueId: "comex",
    base: "XAU",
    quote: "USD",
    contractSize: { value: decimal("100"), provenance: "verified", ref: MAVI_SPEC_REF },
    contractSizeUnit: "troy_oz",
    quotation: {
      value: { priceCurrency: "USD", pricedUnit: "troy_oz" },
      provenance: "unverified",
      ref: UNVERIFIED_REF,
    },
    session: exchangeSession("COMEX metals Globex session (unverified)"),
  },
  MGC: {
    root: "MGC",
    venueId: "comex",
    base: "XAU",
    quote: "USD",
    contractSize: { value: decimal("10"), provenance: "verified", ref: MAVI_SPEC_REF },
    contractSizeUnit: "troy_oz",
    quotation: {
      value: { priceCurrency: "USD", pricedUnit: "troy_oz" },
      provenance: "unverified",
      ref: UNVERIFIED_REF,
    },
    session: exchangeSession("COMEX metals Globex session (unverified)"),
  },
  SI: {
    root: "SI",
    venueId: "comex",
    base: "XAG",
    quote: "USD",
    contractSize: { value: decimal("5000"), provenance: "verified", ref: MAVI_SPEC_REF },
    contractSizeUnit: "troy_oz",
    quotation: {
      value: { priceCurrency: "USD", pricedUnit: "troy_oz" },
      provenance: "unverified",
      ref: UNVERIFIED_REF,
    },
    session: exchangeSession("COMEX metals Globex session (unverified)"),
  },
  SIL: {
    root: "SIL",
    venueId: "comex",
    base: "XAG",
    quote: "USD",
    contractSize: { value: decimal("1000"), provenance: "verified", ref: MAVI_SPEC_REF },
    contractSizeUnit: "troy_oz",
    quotation: {
      value: { priceCurrency: "USD", pricedUnit: "troy_oz" },
      provenance: "unverified",
      ref: UNVERIFIED_REF,
    },
    session: exchangeSession("COMEX metals Globex session (unverified)"),
  },
});
