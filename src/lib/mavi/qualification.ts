/**
 * FFB-106 — MAVI provider qualification ledger: contract, validator and derived views.
 *
 * What this is: a machine-checkable record of what each candidate source *can* supply for
 * EURUSD, XAUUSD and XAGUSD, and what FortaFlow is *permitted* to do with it, operation by
 * operation, with the written evidence behind every statement.
 *
 * What this is not: an entitlement system. Nothing here grants access, enables an adapter,
 * or produces a `vie/entitlements` record. The runtime gate stays the VIE entitlement
 * registry (deny by default); a qualification `approved` is a prerequisite a human reviews
 * before writing such a record — never an automatic one. There is no function that turns a
 * ledger record into an entitlement, and a test asserts no runtime module imports this file.
 *
 * Reuse: operations are exactly the VIE `OPERATIONS` vocabulary (no second list); measure
 * semantics are the FFB-105 `MEASURE_TYPES`.
 */
import { OPERATIONS, type Operation } from "../vie/entitlements";
import type { MeasureType } from "./measures";
import { MAVI_MVP_PAIRS } from "./references";

export const QUALIFICATION_LEDGER_VERSION = "mavi-qual-1";

// ── Vocabulary ───────────────────────────────────────────────────────────────────────────

/** Explicit per-operation states (FFB-106 Part 4). Only `approved` permits anything. */
export const RIGHT_STATES = [
  "approved",
  "denied",
  "conditional",
  "pending_review",
  "unknown",
  "expired",
  "revoked",
] as const;
export type RightState = (typeof RIGHT_STATES)[number];

/**
 * Kinds of evidence. Only an executed contract can support `approved`. A proposed agreement
 * or vendor statement can support at most `conditional`; an API key or a sample download
 * supports nothing (AC-14).
 */
export const EVIDENCE_KINDS = [
  "executed_contract",
  "proposed_agreement",
  "published_terms",
  "vendor_statement",
  "vendor_quote",
  "preliminary_indication",
  "public_documentation",
  "search_snippet",
  "owner_decision",
  "internal_record",
  "synthetic_fixture",
  "api_access",
  "sample_download",
] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

/** Evidence that is written and attributable (can support conditional/denied). */
const WRITTEN: readonly EvidenceKind[] = [
  "executed_contract",
  "proposed_agreement",
  "published_terms",
  "vendor_statement",
  "vendor_quote",
  "preliminary_indication",
];

export interface EvidenceRef {
  kind: EvidenceKind;
  /** Message id, URL or document anchor. */
  ref: string;
  /** ISO date (YYYY-MM-DD) of the statement or of when it was read. */
  date: string;
  note?: string;
}

/** A fact the ledger asserts. `value: null` means unknown — never a default. */
export interface Fact<T> {
  value: T | null;
  evidence: EvidenceRef | null;
}

/** The MAVI MVP instruments, derived from the FFB-105 scope list (one source of truth). */
export const MVP_INSTRUMENTS = MAVI_MVP_PAIRS.map((m) => m.pair);
export type MvpInstrument = (typeof MAVI_MVP_PAIRS)[number]["pair"];

export const SOURCE_PRODUCT_TYPES = [
  "broker_cfd",
  "venue_spot",
  "vendor_cfd_quote",
  "futures",
  "consolidated_venue_tape",
  "reference_rate",
  "benchmark",
  "otc_trade_report",
  "positioning_report",
] as const;
export type SourceProductType = (typeof SOURCE_PRODUCT_TYPES)[number];

/** A source never claims global/complete market coverage (AC-2): there is no such value. */
export const COVERAGE_SCOPES = [
  "broker_server",
  "single_venue",
  "venue_set",
  "vendor_composite",
  "exchange_contract",
  "member_reports",
  "regulatory_report",
  "benchmark_administrator",
] as const;
export type CoverageScope = (typeof COVERAGE_SCOPES)[number];

export const TEMPORAL_CLASSES = [
  "real_time",
  "delayed_intraday",
  "intraday_historical",
  "aggregated_intraday",
  "daily_t_plus_1",
  "weekly",
  "scheduled_benchmark",
] as const;
export type TemporalClass = (typeof TEMPORAL_CLASSES)[number];
/** Classes that are context, not intraday feeds (AC-10). */
export const CONTEXT_CLASSES: readonly TemporalClass[] = [
  "daily_t_plus_1",
  "weekly",
  "scheduled_benchmark",
];

export type AggressorSide = "verified" | "unverified" | "absent";
export type TradeGranularity = "per_trade" | "interval" | "aggregated" | "none" | "unknown";

/** What the dataset technically carries, independent of rights. */
export interface Capabilities {
  tradePrice: boolean;
  tradeQuantity: boolean;
  tradeGranularity: TradeGranularity;
  /** A side field exists AND it is documented and fixture-validated as aggressor (AC-5). */
  aggressorSide: AggressorSide;
  bookDepth: boolean;
  quotedSize: boolean;
  quoteUpdates: boolean;
  brokerTicks: boolean;
  vwapReference: boolean;
  openInterest: boolean;
  turnover: boolean;
  positioning: boolean;
}

export interface Dataset {
  /** Exact product/dataset name as the source publishes it. */
  name: string;
  fields: Fact<string[]>;
  /** FFB-105 typed measures this dataset could populate (technically). */
  measures: MeasureType[];
  priceConvention: Fact<string>;
  quantityUnit: Fact<string>;
  capabilities: Capabilities;
  /**
   * The source for the capability claims above. Null means they are expected but NOT verified
   * against the dataset's own documentation: features then report as potential, never supported.
   */
  capabilityEvidence: EvidenceRef | null;
  temporalClass: TemporalClass;
  /** Publication delay in seconds; 0 only for genuinely real-time data. */
  publicationDelaySec: Fact<number>;
  granularity: Fact<string>;
  history: Fact<string>;
  updateFrequency: Fact<string>;
}

export const TERM_KEYS = [
  "territory",
  "userClass",
  "attribution",
  "retention",
  "termination",
  "deletion",
  "rateLimits",
  "minimumCommitment",
  "contractDuration",
] as const;
export type TermKey = (typeof TERM_KEYS)[number];

export interface RightEntry {
  state: RightState;
  evidence: EvidenceRef[];
  /** For conditional/approved: what must hold. */
  conditions: string[];
  /** ISO date after which an approval no longer applies. */
  expiresAt: string | null;
}

export const QUALIFICATION_STATUSES = [
  "blocked",
  "conditional",
  "context_only",
  "rejected",
  "qualified",
] as const;
export type QualificationStatus = (typeof QUALIFICATION_STATUSES)[number];

export interface BrokerProvenance {
  brokerId: string;
  /** The exact MT5 server name; null until the owner supplies it. */
  server: Fact<string>;
  /** Evidence that the symbol properties were exported from that server. */
  symbolProperties: Fact<Record<string, string>>;
}

export interface QualificationRecord {
  id: string;
  provider: string;
  product: string;
  instrument: MvpInstrument;
  venue: string;
  /** Members of the venue set for `venue_set` scope (e.g. FX Tape+'s four CLOBs). */
  venueSet: string[] | null;
  coverageScope: CoverageScope;
  productType: SourceProductType;
  exactSymbol: Fact<string>;
  dataset: Dataset;
  channel: string;
  rights: Record<Operation, RightEntry>;
  terms: Record<TermKey, Fact<string>>;
  costIds: string[];
  broker: BrokerProvenance | null;
  /** Release-timestamp policy for scheduled publications (AC-11). */
  releasePolicy: "actual_release_timestamp" | "not_scheduled";
  limitations: string[];
  status: QualificationStatus;
  blockers: string[];
  checkedAt: string;
}

export const COST_COMPONENTS = [
  "minimum",
  "realTime",
  "historical",
  "derivedNonDisplay",
  "users",
  "concurrency",
  "support",
  "retention",
  "termination",
] as const;
export type CostComponent = (typeof COST_COMPONENTS)[number];

export const COST_BASES = [
  "published_price",
  "vendor_quote",
  "proposed_agreement",
  "preliminary_indication",
  "search_snippet",
  "executed",
] as const;
export type CostBasis = (typeof COST_BASES)[number];

export interface CostQuote {
  id: string;
  provider: string;
  product: string;
  /** Decimal string; null when the vendor gave no figure. */
  amount: string | null;
  currency: string;
  period: "month" | "quarter" | "year" | "one_off" | "unknown";
  basis: CostBasis;
  quotedAt: string;
  scope: string;
  /** Not accepted unless an executed contract says so. */
  accepted: boolean;
  supersedes: string | null;
  components: Record<CostComponent, string | null>;
  evidence: EvidenceRef;
}

export interface QualificationLedger {
  version: typeof QUALIFICATION_LEDGER_VERSION;
  asOf: string;
  records: QualificationRecord[];
  costs: CostQuote[];
}

// ── Builders ─────────────────────────────────────────────────────────────────────────────

export const unknownFact = <T>(): Fact<T> => ({ value: null, evidence: null });
export const fact = <T>(value: T, evidence: EvidenceRef): Fact<T> => ({ value, evidence });

/** Every operation starts `unknown`; callers override the ones they have evidence for. */
export function rightsMatrix(
  overrides: Partial<Record<Operation, RightEntry>>,
): Record<Operation, RightEntry> {
  const out = {} as Record<Operation, RightEntry>;
  for (const op of OPERATIONS) {
    out[op] = overrides[op] ?? { state: "unknown", evidence: [], conditions: [], expiresAt: null };
  }
  return out;
}

export const right = (
  state: RightState,
  evidence: EvidenceRef[],
  conditions: string[] = [],
  expiresAt: string | null = null,
): RightEntry => ({ state, evidence, conditions, expiresAt });

export function termsMatrix(
  overrides: Partial<Record<TermKey, Fact<string>>>,
): Record<TermKey, Fact<string>> {
  const out = {} as Record<TermKey, Fact<string>>;
  for (const k of TERM_KEYS) out[k] = overrides[k] ?? unknownFact<string>();
  return out;
}

// ── Evidence transitions (AC-13, AC-14) ─────────────────────────────────────────────────

/**
 * The state a single new piece of evidence can move an operation to. Deterministic and
 * conservative:
 * - an API key or sample download changes nothing (AC-14);
 * - unwritten or synthetic evidence changes nothing;
 * - written evidence that refuses → denied;
 * - written evidence that grants → conditional, unless it is an executed contract;
 * - only an executed contract that grants → approved; revoked/expired need a new contract.
 */
export function stateAfterEvidence(
  current: RightState,
  evidence: EvidenceRef,
  grants: boolean,
): RightState {
  if (!WRITTEN.includes(evidence.kind)) return current;
  if (!grants) return "denied";
  if (evidence.kind === "executed_contract") return "approved";
  if (current === "revoked" || current === "expired") return current;
  if (current === "approved") return current;
  return "conditional";
}

/** The state in force at `asOf`: an approval past its expiry reads as expired. */
export function effectiveRight(entry: RightEntry, asOf: string): RightState {
  if (entry.state === "approved" && entry.expiresAt !== null && entry.expiresAt <= asOf) {
    return "expired";
  }
  return entry.state;
}

export const CUSTOMER_FACING_OPERATIONS: readonly Operation[] = [
  "display_customer",
  "alert",
  "export",
  "redistribute",
];

/**
 * AC-13: customer-facing MAVI use of a source is allowed only for a `qualified` record whose
 * operation is approved by an executed contract that is in force. Everything else is false.
 */
export function customerFacingAllowed(
  record: QualificationRecord,
  op: Operation,
  asOf: string,
): boolean {
  if (!CUSTOMER_FACING_OPERATIONS.includes(op)) return false;
  if (record.status !== "qualified") return false;
  const entry = record.rights[op];
  if (effectiveRight(entry, asOf) !== "approved") return false;
  return entry.evidence.some((e) => e.kind === "executed_contract" && e.date <= asOf);
}

// ── Feature support (FFB-106 Part 8) ────────────────────────────────────────────────────

export const FEATURES = [
  "broker_tick_activity",
  "executed_volume",
  "venue_trade_flow",
  "quote_activity",
  "quoted_size",
  "vwap_reference",
  "order_book_depth",
  "open_interest",
  "aggregated_turnover",
  "positioning_context",
  "transaction_vwap",
  "cvd",
  "footprint",
  "depth_imbalance",
  "relative_activity",
] as const;
export type Feature = (typeof FEATURES)[number];

/** Features that may be computed from context (daily/weekly) data. */
const CONTEXT_FEATURES: readonly Feature[] = ["aggregated_turnover", "positioning_context"];

export interface FeatureSupport {
  feature: Feature;
  /** Technically supported on documented capabilities (rights are separate). */
  supported: boolean;
  /** Would be supported if the undocumented capability claims were verified. */
  potential: boolean;
  reasons: string[];
}

/**
 * Whether a dataset can *technically* support a feature. Rights are separate and never
 * implied: a supported feature still needs an approved operation before any use.
 */
export function featureSupport(record: QualificationRecord, feature: Feature): FeatureSupport {
  const c = record.dataset.capabilities;
  const m = record.dataset.measures;
  const reasons: string[] = [];
  const need = (ok: boolean, why: string) => {
    if (!ok) reasons.push(why);
  };
  if (
    CONTEXT_CLASSES.includes(record.dataset.temporalClass) &&
    !CONTEXT_FEATURES.includes(feature)
  ) {
    reasons.push(`${record.dataset.temporalClass} data is context, not an intraday feed`);
  }
  switch (feature) {
    case "broker_tick_activity":
      need(c.brokerTicks, "no broker tick counts");
      need(record.productType === "broker_cfd", "only a broker feed has broker tick activity");
      break;
    case "executed_volume":
      need(c.tradeQuantity, "no executed trade quantity");
      need(m.includes("EXECUTED_TRADE_VOLUME"), "dataset does not carry EXECUTED_TRADE_VOLUME");
      break;
    case "venue_trade_flow":
      need(c.tradeQuantity, "no executed trade quantity");
      need(m.includes("VENUE_TRADE_FLOW"), "dataset does not carry VENUE_TRADE_FLOW");
      break;
    case "quote_activity":
      need(c.quoteUpdates, "no quote-update counts");
      break;
    case "quoted_size":
      need(c.quotedSize, "no quoted size");
      break;
    case "vwap_reference":
      need(c.vwapReference, "no VWAP reference rate");
      break;
    case "order_book_depth":
    case "depth_imbalance":
      need(c.bookDepth, "no multi-level order book");
      break;
    case "open_interest":
      need(c.openInterest, "no open interest");
      break;
    case "aggregated_turnover":
      need(c.turnover, "no turnover figures");
      break;
    case "positioning_context":
      need(c.positioning, "no positioning data");
      break;
    case "transaction_vwap":
      need(c.tradePrice && c.tradeQuantity, "needs executed trade prices and quantities");
      need(
        c.tradeGranularity === "per_trade" || c.tradeGranularity === "interval",
        `trade granularity is ${c.tradeGranularity}`,
      );
      break;
    case "cvd":
      need(c.tradeQuantity, "needs executed trade quantities");
      need(c.aggressorSide === "verified", `aggressor side is ${c.aggressorSide}`);
      break;
    case "footprint":
      need(c.tradePrice && c.tradeQuantity, "needs executed trade prices and quantities");
      need(c.tradeGranularity === "per_trade", `trade granularity is ${c.tradeGranularity}`);
      need(c.aggressorSide === "verified", `aggressor side is ${c.aggressorSide}`);
      break;
    case "relative_activity":
      need(c.tradeQuantity || c.brokerTicks || c.quoteUpdates, "no activity measure to baseline");
      need(record.dataset.history.value !== null, "history depth unknown: no baseline window");
      break;
  }
  const capable = reasons.length === 0;
  const documented = record.dataset.capabilityEvidence !== null;
  if (capable && !documented) {
    reasons.push("capability not verified against the dataset's own documentation");
  }
  return { feature, supported: capable && documented, potential: capable, reasons };
}

export function supportedFeatures(record: QualificationRecord): Feature[] {
  return FEATURES.filter((f) => featureSupport(record, f).supported);
}

// ── Validator (FFB-106 Part 5) ──────────────────────────────────────────────────────────

export interface LedgerProblem {
  id: string;
  rule: string;
  message: string;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const WILDCARD = /^(\*|any|all|global)$/i;
const DECIMAL = /^\d+(\.\d+)?$/;
const CURRENCY = /^[A-Z]{3}$/;

/** Operations a customer-facing MAVI MVP workflow needs approved before `qualified`. */
export const MVP_REQUIRED_OPERATIONS: readonly Operation[] = [
  "ingest",
  "process",
  "store",
  "derive",
  "backtest",
  "replay",
  "display_customer",
];

function checkEvidence(id: string, e: EvidenceRef, asOf: string, out: LedgerProblem[]) {
  if (!e.ref.trim()) out.push({ id, rule: "evidence.ref", message: "evidence without reference" });
  if (!ISO_DATE.test(e.date)) {
    out.push({ id, rule: "evidence.date", message: `evidence date "${e.date}" is not YYYY-MM-DD` });
  } else if (e.date > asOf) {
    out.push({ id, rule: "evidence.date", message: `evidence dated ${e.date} is after ${asOf}` });
  }
}

export function validateRecord(r: QualificationRecord, asOf: string): LedgerProblem[] {
  const out: LedgerProblem[] = [];
  const p = (rule: string, message: string) => out.push({ id: r.id, rule, message });

  // Exact identity.
  for (const [k, v] of [
    ["provider", r.provider],
    ["product", r.product],
    ["venue", r.venue],
    ["channel", r.channel],
    ["dataset", r.dataset.name],
  ] as const) {
    if (!v.trim() || WILDCARD.test(v.trim())) p("identity", `${k} must be exact, got "${v}"`);
  }
  if (!MAVI_MVP_PAIRS.some((m) => m.pair === r.instrument)) {
    p("scope", `${r.instrument} is not a MAVI MVP instrument`);
  }
  if (r.coverageScope === "venue_set" && (!r.venueSet || r.venueSet.length < 2)) {
    p("coverage", "a venue_set scope must name its venues");
  }
  if (r.coverageScope !== "venue_set" && r.venueSet !== null) {
    p("coverage", "only a venue_set scope lists member venues");
  }
  if (!ISO_DATE.test(r.checkedAt)) p("checkedAt", "checkedAt must be YYYY-MM-DD");

  // Every operation and every term is stated (even if unknown).
  for (const op of OPERATIONS) if (!r.rights[op]) p("rights.complete", `missing operation ${op}`);
  for (const k of TERM_KEYS) if (!r.terms[k]) p("terms.complete", `missing term ${k}`);

  // Facts: a known value must cite evidence.
  const facts: Array<[string, Fact<unknown>]> = [
    ["exactSymbol", r.exactSymbol],
    ["fields", r.dataset.fields],
    ["priceConvention", r.dataset.priceConvention],
    ["quantityUnit", r.dataset.quantityUnit],
    ["publicationDelaySec", r.dataset.publicationDelaySec],
    ["granularity", r.dataset.granularity],
    ["history", r.dataset.history],
    ["updateFrequency", r.dataset.updateFrequency],
    ...TERM_KEYS.map((k) => [`terms.${k}`, r.terms[k]] as [string, Fact<unknown>]),
  ];
  for (const [name, f] of facts) {
    if (!f) continue;
    if (f.value !== null && f.evidence === null)
      p("fact.source", `${name} is stated without a source`);
    if (f.evidence) checkEvidence(r.id, f.evidence, asOf, out);
  }

  // Temporal coherence (AC-4, AC-10).
  const delay = r.dataset.publicationDelaySec.value;
  if (r.dataset.temporalClass === "real_time" && delay !== null && delay > 0) {
    p("temporal", `real_time data cannot have a ${delay}s publication delay`);
  }
  if (r.dataset.temporalClass === "delayed_intraday" && delay === 0) {
    p("temporal", "delayed data must state a non-zero delay");
  }

  // Semantics: measures must be backed by capabilities (no ticks-as-executed).
  const c = r.dataset.capabilities;
  if (r.dataset.measures.includes("EXECUTED_TRADE_VOLUME") && !c.tradeQuantity) {
    p("semantics", "EXECUTED_TRADE_VOLUME without executed trade quantity");
  }
  if (r.dataset.measures.includes("BROKER_TICK_ACTIVITY") && r.productType !== "broker_cfd") {
    p("semantics", "BROKER_TICK_ACTIVITY outside a broker feed");
  }
  if (c.aggressorSide === "verified" && !c.tradeQuantity) {
    p("semantics", "aggressor side cannot be verified without trades");
  }
  if (
    c.vwapReference &&
    (c.tradeQuantity || r.dataset.measures.includes("EXECUTED_TRADE_VOLUME"))
  ) {
    p("semantics", "a VWAP reference rate is not an executed-volume feed");
  }

  // Rights.
  const synthetic = r.provider.startsWith("synthetic:");
  for (const op of OPERATIONS) {
    const e = r.rights[op];
    if (!e) continue;
    for (const ev of e.evidence) checkEvidence(r.id, ev, asOf, out);
    if (e.state === "approved") {
      const contract = e.evidence.find((x) => x.kind === "executed_contract");
      if (!contract) p("rights.approval", `${op} approved without an executed contract`);
      if (synthetic || e.evidence.some((x) => x.kind === "synthetic_fixture")) {
        p("rights.synthetic", `${op}: synthetic evidence cannot approve commercial use`);
      }
      if (r.terms.territory.value === null) {
        p("rights.approval", `${op} approved but territory is unknown`);
      }
      if (e.expiresAt !== null && e.expiresAt <= asOf) {
        p("rights.expired", `${op} is still marked approved after it expired on ${e.expiresAt}`);
      }
    }
    if ((e.state === "conditional" || e.state === "denied") && e.evidence.length === 0) {
      p("rights.evidence", `${op} is ${e.state} without evidence`);
    }
    if (
      (e.state === "conditional" || e.state === "denied") &&
      !e.evidence.some((x) => WRITTEN.includes(x.kind))
    ) {
      p("rights.evidence", `${op} is ${e.state} without written evidence`);
    }
    if (e.state === "conditional" && e.conditions.length === 0) {
      p("rights.conditions", `${op} is conditional but states no condition`);
    }
    if ((e.state === "revoked" || e.state === "expired") && e.evidence.length === 0) {
      p("rights.evidence", `${op} is ${e.state} without evidence`);
    }
  }

  // Broker provenance (AC-6, AC-7).
  if (r.productType === "broker_cfd") {
    if (!r.broker) p("broker", "a broker record needs broker provenance");
    else {
      const verified = r.broker.server.value !== null && r.broker.symbolProperties.value !== null;
      if (!verified && r.status !== "blocked") {
        p("broker", "broker specs are not exported from the exact server: status must be blocked");
      }
      if (r.broker.symbolProperties.value !== null && r.broker.server.value === null) {
        p("broker", "symbol properties without the exact server they came from");
      }
    }
  } else if (r.broker !== null) {
    p("broker", "only broker records carry broker provenance");
  }

  // Status coherence.
  if (r.status === "qualified") {
    if (r.blockers.length) p("status", "a record with blockers cannot be qualified");
    for (const op of MVP_REQUIRED_OPERATIONS) {
      if (effectiveRight(r.rights[op], asOf) !== "approved") {
        p("status", `qualified requires ${op} approved (is ${r.rights[op].state})`);
      }
    }
    if (r.exactSymbol.value === null) p("status", "qualified requires the exact symbol");
    if (r.dataset.history.value === null) p("status", "qualified requires a sourced history");
  } else if (r.status !== "rejected" && r.blockers.length === 0) {
    p("status", `a ${r.status} record must list its blockers`);
  }
  if (r.status === "context_only" && !CONTEXT_CLASSES.includes(r.dataset.temporalClass)) {
    p("status", "context_only is for daily/weekly context data");
  }
  if (CONTEXT_CLASSES.includes(r.dataset.temporalClass) && r.status === "qualified") {
    p("status", "context data cannot be qualified as an intraday MAVI source");
  }
  return out;
}

export function validateCost(c: CostQuote, asOf: string): LedgerProblem[] {
  const out: LedgerProblem[] = [];
  const p = (rule: string, message: string) => out.push({ id: c.id, rule, message });
  if (!c.provider.trim() || !c.product.trim())
    p("cost.identity", "cost needs provider and product");
  if (!CURRENCY.test(c.currency)) p("cost.currency", `currency "${c.currency}" is not ISO 4217`);
  if (!ISO_DATE.test(c.quotedAt)) p("cost.date", "quotedAt must be YYYY-MM-DD");
  else if (c.quotedAt > asOf) p("cost.date", `quotedAt ${c.quotedAt} is after ${asOf}`);
  if (c.amount !== null && !DECIMAL.test(c.amount)) p("cost.amount", `amount "${c.amount}"`);
  if (c.amount !== null && c.period === "unknown" && c.basis !== "search_snippet") {
    p("cost.period", "a stated amount needs its period");
  }
  if (c.accepted && c.basis !== "executed")
    p("cost.accepted", "only an executed price is accepted");
  if (c.basis === "executed" && c.evidence.kind !== "executed_contract") {
    p("cost.accepted", "an executed price needs an executed contract");
  }
  for (const k of COST_COMPONENTS) {
    if (!(k in c.components)) p("cost.components", `missing component ${k}`);
  }
  checkEvidence(c.id, c.evidence, asOf, out);
  return out;
}

export function validateLedger(l: QualificationLedger): LedgerProblem[] {
  const out: LedgerProblem[] = [];
  if (l.version !== QUALIFICATION_LEDGER_VERSION) {
    out.push({ id: "ledger", rule: "version", message: `unknown version ${l.version}` });
  }
  const ids = new Set<string>();
  const costIds = new Set(l.costs.map((c) => c.id));
  for (const r of l.records) {
    if (ids.has(r.id)) out.push({ id: r.id, rule: "id", message: "duplicate record id" });
    ids.add(r.id);
    out.push(...validateRecord(r, l.asOf));
    for (const cid of r.costIds) {
      if (!costIds.has(cid))
        out.push({ id: r.id, rule: "cost.ref", message: `unknown cost ${cid}` });
    }
  }
  const seen = new Set<string>();
  for (const c of l.costs) {
    if (seen.has(c.id)) out.push({ id: c.id, rule: "id", message: "duplicate cost id" });
    seen.add(c.id);
    out.push(...validateCost(c, l.asOf));
    if (c.supersedes !== null && !costIds.has(c.supersedes)) {
      out.push({ id: c.id, rule: "cost.supersedes", message: `unknown cost ${c.supersedes}` });
    }
  }
  return out;
}

// ── Views ────────────────────────────────────────────────────────────────────────────────

/** Instruments × records, for the coverage matrix. */
export function recordsFor(
  l: QualificationLedger,
  instrument: MvpInstrument,
): QualificationRecord[] {
  return l.records.filter((r) => r.instrument === instrument);
}

/** The operations of a record in a given state. */
export function operationsIn(r: QualificationRecord, state: RightState): Operation[] {
  return OPERATIONS.filter((op) => r.rights[op].state === state);
}

export interface RightKey {
  provider: string;
  product: string;
  instrument: MvpInstrument;
  dataset: string;
  channel: string;
}

/**
 * The right for one operation on one exact provider × product × instrument × dataset ×
 * channel. Nothing is inferred across records: a near miss (other channel, other dataset,
 * other instrument) returns `unknown`, never a neighbour's state.
 */
export function lookupRight(l: QualificationLedger, key: RightKey, op: Operation): RightState {
  const r = l.records.find(
    (x) =>
      x.provider === key.provider &&
      x.product === key.product &&
      x.instrument === key.instrument &&
      x.dataset.name === key.dataset &&
      x.channel === key.channel,
  );
  return r ? effectiveRight(r.rights[op], l.asOf) : "unknown";
}
