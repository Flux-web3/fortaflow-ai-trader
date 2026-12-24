/**
 * FFB-105 — typed MAVI market observations (schema "mavi-obs-1").
 *
 * "Volume" is not a data contract. Every MAVI observation names exactly one of seven
 * measure types, with the units it may be expressed in, the window it covers, where it came
 * from, how fresh and complete it is, whether FortaFlow may use it, and — separately from the
 * value — its measurement state. A missing value is `null` with state `missing`; it is never
 * the number 0. `measured_zero` exists only where the source asserts an empty measurement.
 *
 * Builders validate and either accept (frozen observation) or reject with reasons. Nothing
 * is coerced: an unknown measure type, a generic "volume", a unit the measure does not allow,
 * an MT5 real_volume labelled executed volume without validation, or a buy/sell field used as
 * aggressor side without documented semantics is rejected.
 */
import { decimal, isDecimal, isZero, compareDecimal, type Decimal } from "../vie/decimal";
import type { EntitlementStatus } from "../vie/entitlements";
import type { MaviInstrument, MaviProductType } from "./instrument";

export const MAVI_OBSERVATION_SCHEMA_VERSION = "mavi-obs-1";

export const MEASURE_TYPES = [
  "EXECUTED_TRADE_VOLUME",
  "VENUE_TRADE_FLOW",
  "BROKER_TICK_ACTIVITY",
  "QUOTE_ACTIVITY",
  "ORDER_BOOK_DEPTH",
  "OPEN_INTEREST",
  "AGGREGATED_TURNOVER",
] as const;
export type MeasureType = (typeof MEASURE_TYPES)[number];

export const MEASURE_UNITS = [
  "contracts",
  "base_units",
  "lots",
  "tick_count",
  "quote_update_count",
  "notional",
] as const;
export type MeasureUnit = (typeof MEASURE_UNITS)[number];

export interface MeasureDefinition {
  meaning: string;
  permittedInterpretation: string;
  units: readonly MeasureUnit[];
  /** Interval measures cover a window; point measures are a snapshot at an instant. */
  window: "interval" | "point";
  products: readonly MaviProductType[];
  /** Turnover is money: it must name its currency. */
  requiresNotionalCurrency: boolean;
}

export const MEASURE_DEFINITIONS: Readonly<Record<MeasureType, MeasureDefinition>> = Object.freeze({
  EXECUTED_TRADE_VOLUME: {
    meaning: "Quantity or contracts actually executed on a named venue/product.",
    permittedInterpretation:
      "That venue/contract's traded amount only — never global market volume.",
    units: ["contracts", "base_units", "lots"],
    window: "interval",
    products: ["futures", "venue_spot", "broker_cfd"],
    requiresNotionalCurrency: false,
  },
  VENUE_TRADE_FLOW: {
    meaning: "Executed trade stream or flow aggregate for a named liquidity venue or provider.",
    permittedInterpretation: "Venue-specific flow; coverage and delay must be disclosed.",
    units: ["base_units", "notional"],
    window: "interval",
    products: ["venue_spot", "futures"],
    requiresNotionalCurrency: false,
  },
  BROKER_TICK_ACTIVITY: {
    meaning: "Count of price updates (ticks) on one broker's feed, symbol and window.",
    permittedInterpretation: "A broker-specific feed-activity proxy; never traded quantity.",
    units: ["tick_count"],
    window: "interval",
    products: ["broker_cfd"],
    requiresNotionalCurrency: false,
  },
  QUOTE_ACTIVITY: {
    meaning: "Quote updates / price changes from a specific non-broker source.",
    permittedInterpretation: "Quote activity; not an execution count unless the source proves it.",
    units: ["quote_update_count"],
    window: "interval",
    products: ["venue_spot", "futures"],
    requiresNotionalCurrency: false,
  },
  ORDER_BOOK_DEPTH: {
    meaning:
      "Displayed resting bid/ask quantity at price levels (including top-of-book quoted size).",
    permittedInterpretation: "Displayed liquidity — not completed trades, not guaranteed fillable.",
    units: ["base_units", "contracts", "lots"],
    window: "point",
    products: ["venue_spot", "futures", "broker_cfd"],
    requiresNotionalCurrency: false,
  },
  OPEN_INTEREST: {
    meaning: "Outstanding open futures/options contracts at a point or reporting time.",
    permittedInterpretation: "Positioning context; not period trade volume.",
    units: ["contracts"],
    window: "point",
    products: ["futures"],
    requiresNotionalCurrency: false,
  },
  AGGREGATED_TURNOVER: {
    meaning:
      "Notional value traded over a stated interval, for explicitly defined venues/products.",
    permittedInterpretation: "Only the named venues/products/currency; never a global total.",
    units: ["notional"],
    window: "interval",
    products: ["futures", "venue_spot", "otc_report"],
    requiresNotionalCurrency: true,
  },
});

/** Measurement state, separate from the value. Kept distinct through every boundary. */
export const OBSERVATION_STATES = [
  "measured",
  "measured_zero",
  "missing",
  "unavailable",
  "stale",
  "invalid",
  "partial",
] as const;
export type ObservationState = (typeof OBSERVATION_STATES)[number];

/** How the source's buy/sell or aggressor information is known. */
export type SideClassification =
  | "none" // no side information
  | "exchange_aggressor_flag" // venue publishes the aggressor/taker side per trade
  | "documented_source_field" // documented field with fixture proof of its meaning
  | "validated_classifier"; // a reviewed classifier with stated uncertainty

export type TimestampQuality = "exchange_event" | "provider_send" | "receive_only" | "unknown";

/** How well the measure's meaning is established for this exact source. */
export type SemanticsBasis =
  | "source_documented" // the source's own documentation defines the field
  | "validated_fixture" // validated for this broker/symbol/timeframe with fixtures
  | "vendor_statement" // a vendor's emailed description, not yet validated
  | "unvalidated";

export interface MaviObservation {
  schemaVersion: typeof MAVI_OBSERVATION_SCHEMA_VERSION;
  measureType: MeasureType;
  instrumentId: string;
  sourceId: string;
  providerId: string;
  venueId: string;
  productType: MaviProductType;
  /** The exact source field the value came from (e.g. "tick_volume", "real_volume", "volume"). */
  sourceField: string;
  semanticsBasis: SemanticsBasis;
  window: { kind: "interval"; startMs: number; endMs: number } | { kind: "point"; atMs: number };
  /** null whenever the state is not measured / measured_zero / partial. Never 0 for missing. */
  value: Decimal | null;
  state: ObservationState;
  unit: MeasureUnit;
  notionalCurrency: string | null;
  contractMultiplier: Decimal | null;
  side: {
    aggressorAvailable: boolean;
    classification: SideClassification;
    evidenceRef: string | null;
    buy: Decimal | null;
    sell: Decimal | null;
  };
  timestamps: {
    eventMs: number | null;
    providerSendMs: number | null;
    receiveMs: number;
    processedMs: number | null;
    quality: TimestampQuality;
  };
  coverage: { expected: number | null; received: number | null };
  freshness: { delayMs: number | null; maxAgeMs: number };
  licence: { status: EntitlementStatus; entitlementId: string | null };
  sourceVersion: string;
}

export type ObservationInput = Omit<MaviObservation, "schemaVersion" | "state"> & {
  /** Requested state; validated (and possibly downgraded to stale/partial) by the builder. */
  state: ObservationState;
  /** Raw measure type as received. Anything not in MEASURE_TYPES is rejected. */
  measureType: string;
};

export type BuildResult =
  { ok: true; observation: MaviObservation } | { ok: false; reasons: string[] };

/** Licence states under which an observation may be used at all. */
const USABLE_LICENCE: readonly EntitlementStatus[] = [
  "approved_personal",
  "approved_commercial",
  "synthetic_only",
];

/**
 * MT5 rules (FFB-105 AC-4/AC-5). MqlRates exposes tick_volume and real_volume separately;
 * tick_volume is a price-update count and only ever BROKER_TICK_ACTIVITY; real_volume may be
 * EXECUTED_TRADE_VOLUME only once validated for that broker × symbol × timeframe.
 */
function mt5Violations(i: ObservationInput, source: MaviInstrument): string[] {
  if (source.sourceId !== "mt5") return [];
  const out: string[] = [];
  if (i.sourceField === "tick_volume" && i.measureType !== "BROKER_TICK_ACTIVITY") {
    out.push("MT5 tick_volume is a price-update count: it can only be BROKER_TICK_ACTIVITY");
  }
  if (i.sourceField === "real_volume") {
    if (i.measureType === "BROKER_TICK_ACTIVITY") out.push("MT5 real_volume is not tick activity");
    if (i.measureType === "EXECUTED_TRADE_VOLUME" && i.semanticsBasis !== "validated_fixture") {
      out.push(
        "MT5 real_volume is not executed quantity until validated for this broker, symbol and timeframe",
      );
    }
  }
  if (!["tick_volume", "real_volume", "spread", "bid", "ask", "last"].includes(i.sourceField)) {
    out.push(`unknown MT5 field ${JSON.stringify(i.sourceField)}`);
  }
  return out;
}

/**
 * Validate and build one observation against its instrument (resolved at the observation
 * time by the caller). `nowMs` determines staleness.
 */
export function buildObservation(
  input: ObservationInput,
  instrument: MaviInstrument,
  nowMs: number,
): BuildResult {
  const reasons: string[] = [];
  const mt = input.measureType;
  if (!(MEASURE_TYPES as readonly string[]).includes(mt)) {
    return {
      ok: false,
      reasons: [
        `untyped or unknown measure ${JSON.stringify(mt)}: MAVI requires one of ${MEASURE_TYPES.join(", ")}`,
      ],
    };
  }
  const measure = mt as MeasureType;
  const def = MEASURE_DEFINITIONS[measure];

  // Identity must match the instrument exactly (AC-3): nothing is reassigned.
  if (input.instrumentId !== instrument.id)
    reasons.push("instrument id does not match the resolved instrument");
  if (input.sourceId !== instrument.sourceId)
    reasons.push("source id does not match the instrument");
  if (input.providerId !== instrument.providerId)
    reasons.push("provider id does not match the instrument");
  if (input.venueId !== instrument.venueId) reasons.push("venue id does not match the instrument");
  if (input.productType !== instrument.productType)
    reasons.push("product type does not match the instrument");
  if (!def.products.includes(instrument.productType)) {
    reasons.push(`${measure} does not apply to ${instrument.productType}`);
  }
  if (!(def.units as readonly string[]).includes(input.unit)) {
    reasons.push(
      `${measure} cannot be expressed in ${input.unit} (allowed: ${def.units.join(", ")})`,
    );
  }
  if (def.requiresNotionalCurrency && !input.notionalCurrency)
    reasons.push(`${measure} must name its notional currency`);
  if (input.unit === "notional" && !input.notionalCurrency)
    reasons.push("a notional value needs its currency");
  if (input.unit === "contracts" && instrument.productType === "futures") {
    if (input.contractMultiplier === null)
      reasons.push("a contract count needs the contract multiplier in effect");
    else if (compareDecimal(input.contractMultiplier, instrument.contractSize.value) !== 0) {
      reasons.push("contract multiplier differs from the instrument version in effect");
    }
  }
  reasons.push(...mt5Violations(input, instrument));
  if (instrument.sourceId !== "mt5" && measure === "BROKER_TICK_ACTIVITY") {
    reasons.push("BROKER_TICK_ACTIVITY comes from a broker feed only");
  }

  // Window shape.
  if (def.window === "interval") {
    if (input.window.kind !== "interval" || !(input.window.endMs > input.window.startMs)) {
      reasons.push(`${measure} needs an interval window with end after start`);
    }
  } else if (input.window.kind !== "point" || !Number.isFinite(input.window.atMs)) {
    reasons.push(`${measure} is a point-in-time measure`);
  }

  // Timestamps: receive time is always required; exchange-quality needs the event time.
  if (!Number.isFinite(input.timestamps.receiveMs)) reasons.push("receive timestamp missing");
  if (input.timestamps.quality === "exchange_event" && input.timestamps.eventMs === null) {
    reasons.push("exchange-event timestamp quality claimed without an event time");
  }

  // Side semantics (AC-6): never inferred.
  const side = input.side;
  if (side.buy !== null || side.sell !== null || side.aggressorAvailable) {
    if (side.classification === "none")
      reasons.push("buy/sell values present without a side classification");
    if (side.classification === "documented_source_field" && !side.evidenceRef) {
      reasons.push(
        "a buy/sell field is not aggressor side without documented source semantics and fixture evidence",
      );
    }
    if (
      side.aggressorAvailable &&
      side.classification === "documented_source_field" &&
      input.semanticsBasis !== "validated_fixture"
    ) {
      reasons.push("aggressor side from a source field requires fixture validation");
    }
  }

  // Licence (fail closed): unusable data is not admitted as an observation at all.
  if (!USABLE_LICENCE.includes(input.licence.status)) {
    reasons.push(`licence state ${input.licence.status} does not permit use`);
  }
  // Synthetic data is attributed to a synthetic provider ("synthetic" or "synthetic:<fixture>").
  if (input.licence.status === "synthetic_only" && !/^synthetic(:|$)/.test(input.providerId)) {
    reasons.push("synthetic_only licence on a non-synthetic provider");
  }

  // Value vs state (AC-5/AC-11): missing is never zero, zero is never missing.
  let state = input.state;
  if (!(OBSERVATION_STATES as readonly string[]).includes(state)) {
    reasons.push(`unknown state ${JSON.stringify(state)}`);
  }
  const v = input.value;
  if (v !== null && !isDecimal(v)) reasons.push("value is not a decimal string");
  if (state === "measured" || state === "partial") {
    if (v === null) reasons.push(`${state} requires a value`);
    else if (isDecimal(v) && compareDecimal(v, decimal("0")) < 0)
      reasons.push("negative activity value");
    else if (state === "measured" && isDecimal(v) && isZero(v)) {
      reasons.push("a zero value must be stated as measured_zero (source-asserted), not measured");
    }
  }
  if (state === "measured_zero" && (v === null || !isDecimal(v) || !isZero(v))) {
    reasons.push("measured_zero requires the value 0");
  }
  if ((state === "missing" || state === "unavailable" || state === "invalid") && v !== null) {
    reasons.push(`${state} must not carry a value`);
  }

  if (reasons.length) return { ok: false, reasons };

  // Derived states: completeness and staleness downgrade a measured value, never invent one.
  const { expected, received } = input.coverage;
  if (
    (state === "measured" || state === "measured_zero") &&
    expected !== null &&
    received !== null &&
    received < expected
  ) {
    state = "partial";
  }
  const asOf = input.window.kind === "interval" ? input.window.endMs : input.window.atMs;
  if (
    (state === "measured" || state === "measured_zero" || state === "partial") &&
    nowMs - asOf > input.freshness.maxAgeMs
  ) {
    state = "stale";
  }
  return {
    ok: true,
    observation: Object.freeze({
      ...input,
      measureType: measure,
      state,
      schemaVersion: MAVI_OBSERVATION_SCHEMA_VERSION,
    }),
  };
}

// ── Boundaries: storage, engine, display ────────────────────────────────────────────────

/** Storage: JSON-safe and lossless (value stays a string or null; state is explicit). */
export function toStored(o: MaviObservation): string {
  return JSON.stringify(o);
}

export function fromStored(json: string): MaviObservation {
  const o = JSON.parse(json) as MaviObservation;
  if (o.schemaVersion !== MAVI_OBSERVATION_SCHEMA_VERSION) {
    throw new Error(`unsupported observation schema ${String(o.schemaVersion)}`);
  }
  if (!(OBSERVATION_STATES as readonly string[]).includes(o.state))
    throw new Error("unknown state");
  if (o.value !== null && !isDecimal(o.value)) throw new Error("stored value is not a decimal");
  return o;
}

export type EngineValue =
  | { usable: true; value: number; state: "measured" | "measured_zero" }
  | { usable: false; state: ObservationState; reason: string };

/**
 * Engine: only measured and source-asserted zero values become numbers. Missing,
 * unavailable, stale, invalid and partial are refused with their state — never 0.
 */
export function toEngineValue(o: MaviObservation): EngineValue {
  if ((o.state === "measured" || o.state === "measured_zero") && o.value !== null) {
    return { usable: true, value: Number(o.value), state: o.state };
  }
  const reason: Record<ObservationState, string> = {
    measured: "no value",
    measured_zero: "no value",
    missing: "the source did not deliver this window",
    unavailable: "the source does not provide this measure",
    stale: "the observation is older than its freshness limit",
    invalid: "the observation failed validation",
    partial: "the window is incomplete",
  };
  return { usable: false, state: o.state, reason: reason[o.state] };
}

const UNIT_LABEL: Record<MeasureUnit, string> = {
  contracts: "contracts",
  base_units: "base units",
  lots: "lots",
  tick_count: "ticks",
  quote_update_count: "quote updates",
  notional: "notional",
};

const MEASURE_LABEL: Record<MeasureType, string> = {
  EXECUTED_TRADE_VOLUME: "Executed volume",
  VENUE_TRADE_FLOW: "Venue trade flow",
  BROKER_TICK_ACTIVITY: "Broker tick activity (proxy)",
  QUOTE_ACTIVITY: "Quote activity",
  ORDER_BOOK_DEPTH: "Displayed depth",
  OPEN_INTEREST: "Open interest",
  AGGREGATED_TURNOVER: "Turnover",
};

/** Display/API: a label that keeps the measure, unit, source and state visible. */
export function describeObservation(o: MaviObservation): string {
  const head = `${MEASURE_LABEL[o.measureType]} · ${o.venueId} (${o.sourceId})`;
  switch (o.state) {
    case "measured":
      return `${head}: ${o.value} ${o.unit === "notional" ? o.notionalCurrency : UNIT_LABEL[o.unit]}`;
    case "measured_zero":
      return `${head}: 0 ${UNIT_LABEL[o.unit]} (source reports none)`;
    case "partial":
      return `${head}: ${o.value} ${UNIT_LABEL[o.unit]} (partial window)`;
    case "stale":
      return `${head}: stale — not shown`;
    case "missing":
      return `${head}: missing`;
    case "unavailable":
      return `${head}: not provided by this source`;
    case "invalid":
      return `${head}: invalid`;
  }
}

/**
 * Like-for-like guard (MAVI spec §7): two observations are comparable only if they are the
 * same instrument, source, measure type, unit, currency and window duration. A broker tick
 * count and a futures contract count are never comparable.
 */
export function comparabilityProblems(a: MaviObservation, b: MaviObservation): string[] {
  const out: string[] = [];
  if (a.instrumentId !== b.instrumentId) out.push("different instruments");
  if (a.sourceId !== b.sourceId || a.venueId !== b.venueId) out.push("different sources/venues");
  if (a.measureType !== b.measureType) out.push("different measure types");
  if (a.unit !== b.unit) out.push("different units");
  if (a.notionalCurrency !== b.notionalCurrency) out.push("different notional currencies");
  const dur = (o: MaviObservation) =>
    o.window.kind === "interval" ? o.window.endMs - o.window.startMs : 0;
  if (dur(a) !== dur(b)) out.push("different observation durations");
  if (
    !["measured", "measured_zero"].includes(a.state) ||
    !["measured", "measured_zero"].includes(b.state)
  ) {
    out.push("an observation is not usable");
  }
  return out;
}
