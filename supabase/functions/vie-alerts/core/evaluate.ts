/**
 * Signal rule `vie.rvol-7d-mean` v1: per-venue gates, then cross-venue confluence.
 *
 * Each venue is judged on its OWN observations against its OWN baseline (AC-VIE-01/13):
 * venue values are never summed, and spot and perpetual instruments never meet, because a
 * market is keyed by product. Gates run in a fixed order and the first failure is recorded
 * with its reason, so every outcome says exactly why (AC-VIE-06).
 *
 * Suppression rule: when venues blocked by data problems could have changed the answer
 * (qualifying + blocked >= minVenues), the market is SUPPRESSED with the data reason rather
 * than reported as qualified or not. A positive claim is never made on stale, missing,
 * incomplete, invalid, unlicensed or insufficient data.
 */
import {
  computeBaseline,
  turnoverNumber,
  type Baseline,
  type ExclusionReason,
} from "./baseline.ts";
import {
  ALERT_PRODUCTS,
  ALERT_VENUES,
  type DataQuality,
  isUsableQuality,
  type Market,
  type Observation,
  type SignalPolicy,
  TIMEFRAMES,
  type UserRule,
} from "./types.ts";

export const GATES = [
  "instrument_supported",
  "current_present",
  "licensed",
  "current_complete",
  "current_valid",
  "fresh",
  "turnover_known",
  "baseline_sufficient",
  "baseline_positive",
  "threshold",
] as const;
export type Gate = (typeof GATES)[number];

/** Why a market evaluation did not produce a qualified event. Ordered most severe first. */
export const SUPPRESSION_REASONS = [
  "unlicensed",
  "unsupported",
  "invalid",
  "missing",
  "incomplete",
  "stale",
  "insufficient_baseline",
] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export interface GateResult {
  gate: Gate;
  passed: boolean;
  detail: string;
}

export interface VenueEvidence {
  instrumentId: string;
  venue: string;
  productType: string;
  venueSymbol: string;
  quoteCurrency: string | null;
  /** Decimal string exactly as stored, or null when missing. */
  currentTurnover: string | null;
  baselineMean: number | null;
  multiple: number | null;
  sampleCount: number;
  expectedCount: number;
  excluded: Partial<Record<ExclusionReason, number>>;
  quality: DataQuality | "absent";
  sourceTimeMs: number | null;
  receiveTimeMs: number | null;
  provider: string | null;
  entitlementId: string | null;
  synthetic: boolean;
  closePrice: string | null;
  gates: GateResult[];
  /** "qualified" | "below_threshold" | a suppression reason. */
  state: "qualified" | "below_threshold" | SuppressionReason;
}

export interface MarketDecision {
  outcome: "qualified" | "not_qualified" | "suppressed";
  /** Set when outcome is "suppressed": the most severe data reason among blocking venues. */
  reason: SuppressionReason | null;
  windowStartMs: number;
  windowEndMs: number;
  baselineFromMs: number;
  baselineToMs: number;
  venues: VenueEvidence[];
  qualifyingVenues: number;
  blockedVenues: number;
  synthetic: boolean;
}

/** The latest window that has fully ended at `nowMs`. */
export function latestClosedWindowStart(nowMs: number, timeframeMs: number): number {
  return Math.floor(nowMs / timeframeMs) * timeframeMs - timeframeMs;
}

function qualityReason(q: DataQuality): SuppressionReason {
  switch (q) {
    case "stale":
    case "delayed":
      return "stale";
    case "missing":
      return "missing";
    case "incomplete":
      return "incomplete";
    case "unsupported":
      return "unsupported";
    case "unlicensed":
      return "unlicensed";
    default:
      return "invalid";
  }
}

function evaluateVenue(
  instrument: Market["instruments"][number],
  productType: string,
  rows: readonly Observation[],
  windowStartMs: number,
  rule: UserRule,
  policy: SignalPolicy,
  nowMs: number,
): VenueEvidence {
  const timeframeMs = TIMEFRAMES[rule.timeframe];
  const current = rows.find(
    (o) => o.windowStartMs === windowStartMs && o.windowEndMs - o.windowStartMs === timeframeMs,
  );
  const gates: GateResult[] = [];
  const ev: VenueEvidence = {
    instrumentId: instrument.instrumentId,
    venue: instrument.venue,
    productType,
    venueSymbol: instrument.venueSymbol,
    quoteCurrency: current?.quoteCurrency ?? null,
    currentTurnover: current?.quoteTurnover ?? null,
    baselineMean: null,
    multiple: null,
    sampleCount: 0,
    expectedCount: 0,
    excluded: {},
    quality: current?.quality ?? "absent",
    sourceTimeMs: current?.sourceTimeMs ?? null,
    receiveTimeMs: current?.receiveTimeMs ?? null,
    provider: current?.provider ?? null,
    entitlementId: current?.entitlementId ?? null,
    synthetic: current?.synthetic ?? false,
    closePrice: current?.closePrice ?? null,
    gates,
    state: "qualified",
  };
  const stop = (gate: Gate, detail: string, state: VenueEvidence["state"]): VenueEvidence => {
    gates.push({ gate, passed: false, detail });
    ev.state = state;
    return ev;
  };
  const pass = (gate: Gate, detail: string) => gates.push({ gate, passed: true, detail });

  if (
    !(ALERT_VENUES as readonly string[]).includes(instrument.venue) ||
    !(ALERT_PRODUCTS as readonly string[]).includes(productType)
  ) {
    return stop(
      "instrument_supported",
      `${instrument.venue} ${productType} is not a supported VIE alert instrument`,
      "unsupported",
    );
  }
  pass("instrument_supported", `${instrument.venue} ${productType}`);

  if (!current) {
    // A feed that is behind (it has older windows but not this one) is stale; a feed with
    // nothing at or after the baseline period is missing. Neither is ever read as zero.
    const newestEnd = rows.reduce(
      (m, o) => (o.windowStartMs < windowStartMs ? Math.max(m, o.windowEndMs) : m),
      -Infinity,
    );
    // Allowed: the current window not yet received plus the freshness limit. Beyond that the
    // feed has missed earlier windows too, which is a stale feed, not one late window.
    const feedLag = nowMs - newestEnd;
    if (Number.isFinite(newestEnd) && feedLag > timeframeMs + policy.maxLagMs) {
      return stop(
        "current_present",
        `feed is behind: the latest window received ended ${feedLag} ms ago`,
        "stale",
      );
    }
    return stop("current_present", "no observation for this window", "missing");
  }
  pass("current_present", `window ${new Date(windowStartMs).toISOString()}`);
  const licensed = current.synthetic
    ? policy.allowSynthetic
    : current.entitlementId !== null && policy.alertEntitlements.includes(current.entitlementId);
  if (!licensed) {
    return stop(
      "licensed",
      current.synthetic
        ? "synthetic data is evaluated only in a local environment"
        : `entitlement ${current.entitlementId ?? "(none)"} does not grant alerts here`,
      "unlicensed",
    );
  }
  pass(
    "licensed",
    current.synthetic ? "synthetic (local only)" : `entitlement ${current.entitlementId}`,
  );

  if (!current.complete)
    return stop("current_complete", "window not final at the source", "incomplete");
  pass("current_complete", "final");

  if (!isUsableQuality(current.quality)) {
    return stop("current_valid", `data quality ${current.quality}`, qualityReason(current.quality));
  }
  pass("current_valid", current.quality);

  const lag = nowMs - current.windowEndMs;
  if (lag > policy.maxLagMs)
    return stop("fresh", `window ended ${lag} ms ago (limit ${policy.maxLagMs} ms)`, "stale");
  pass("fresh", `${lag} ms after window end`);

  const turnover = turnoverNumber(current.quoteTurnover);
  if (turnover === null || turnover < 0) {
    return stop(
      "turnover_known",
      current.quoteTurnover === null
        ? "quote turnover missing (never treated as zero)"
        : "quote turnover not a valid decimal",
      current.quoteTurnover === null ? "missing" : "invalid",
    );
  }
  pass("turnover_known", `${current.quoteTurnover} ${current.quoteCurrency}`);

  const baseline: Baseline = computeBaseline(windowStartMs, rows, timeframeMs, policy);
  ev.baselineMean = baseline.mean;
  ev.sampleCount = baseline.sampleCount;
  ev.expectedCount = baseline.expectedCount;
  ev.excluded = baseline.excluded;
  if (!baseline.sufficient) {
    return stop(
      "baseline_sufficient",
      `${baseline.sampleCount} eligible windows; the approved minimum is ${policy.minSamples}`,
      "insufficient_baseline",
    );
  }
  pass(
    "baseline_sufficient",
    `${baseline.sampleCount} of ${baseline.expectedCount} windows eligible`,
  );

  if (!baseline.mean || baseline.mean <= 0) {
    return stop(
      "baseline_positive",
      "seven-day mean is zero; a multiple is undefined",
      "insufficient_baseline",
    );
  }
  pass("baseline_positive", `mean ${baseline.mean}`);

  ev.multiple = turnover / baseline.mean;
  if (ev.multiple < rule.minMultiple) {
    gates.push({
      gate: "threshold",
      passed: false,
      detail: `${ev.multiple.toFixed(2)}x is below the rule's ${rule.minMultiple}x`,
    });
    ev.state = "below_threshold";
    return ev;
  }
  pass("threshold", `${ev.multiple.toFixed(2)}x meets the rule's ${rule.minMultiple}x`);
  return ev;
}

const severity = (r: SuppressionReason) => SUPPRESSION_REASONS.indexOf(r);

export function evaluateMarket(
  market: Market,
  observationsByInstrument: ReadonlyMap<string, readonly Observation[]>,
  rule: UserRule,
  policy: SignalPolicy,
  nowMs: number,
  windowStartMs: number = latestClosedWindowStart(nowMs, TIMEFRAMES[rule.timeframe]),
): MarketDecision {
  const timeframeMs = TIMEFRAMES[rule.timeframe];
  const venues = market.instruments.map((i) =>
    evaluateVenue(
      i,
      market.productType,
      observationsByInstrument.get(i.instrumentId) ?? [],
      windowStartMs,
      rule,
      policy,
      nowMs,
    ),
  );
  const qualifyingVenues = venues.filter((v) => v.state === "qualified").length;
  const blocked = venues.filter((v) => v.state !== "qualified" && v.state !== "below_threshold");
  const blockedVenues = blocked.length;

  let outcome: MarketDecision["outcome"];
  let reason: SuppressionReason | null = null;
  if (venues.length === 0) {
    outcome = "suppressed";
    reason = "missing";
  } else if (qualifyingVenues >= rule.minVenues) {
    // Enough venues qualified on their own evidence; blocked venues are disclosed, not counted.
    outcome = "qualified";
  } else if (qualifyingVenues + blockedVenues >= rule.minVenues) {
    outcome = "suppressed";
    reason = blocked
      .map((v) => v.state as SuppressionReason)
      .sort((a, b) => severity(a) - severity(b))[0] as SuppressionReason;
  } else {
    outcome = "not_qualified";
  }

  return {
    outcome,
    reason,
    windowStartMs,
    windowEndMs: windowStartMs + timeframeMs,
    baselineFromMs: windowStartMs - 7 * 86_400_000,
    baselineToMs: windowStartMs,
    venues,
    qualifyingVenues,
    blockedVenues,
    synthetic: venues.some((v) => v.synthetic),
  };
}
