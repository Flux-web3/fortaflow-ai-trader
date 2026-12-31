/**
 * The alert lifecycle as pure decisions (AC-VIE-08). The database applies them atomically
 * (`vie_alert_apply`), and its unique constraints are what make them safe under concurrent
 * evaluators and retries; this module decides WHAT should happen, never whether it already did.
 *
 * Episode model: consecutive qualified windows for one user rule and one market are ONE
 * episode and ONE alert (a sustained burst is deduplicated). A later qualified window extends
 * the open episode and its expiry; it creates no new delivery. A closed window that is
 * evaluated cleanly and is below threshold INVALIDATES the open episode. A data-suppressed
 * window neither extends nor invalidates it: unknown is not evidence either way. An episode
 * that receives no qualifying window before `expiresAt` EXPIRES. After an episode closes, a
 * new one cannot open until the rule's cooldown has passed; that window is recorded as
 * suppressed by cooldown.
 */
import type { MarketDecision, SuppressionReason } from "./evaluate.ts";
import {
  ENGINE,
  EVIDENCE_SCHEMA,
  type Market,
  SIGNAL_RULE,
  type SignalPolicy,
  TIMEFRAMES,
  type UserRule,
} from "./types.ts";

export interface OpenEpisode {
  id: string;
  episodeStartMs: number;
  lastWindowStartMs: number;
  expiresAtMs: number;
}

export interface PriorState {
  open: OpenEpisode | null;
  /** When the most recent closed episode for this rule and market ended, or null. */
  lastClosedAtMs: number | null;
}

export type EvaluationOutcome =
  | "opened"
  | "continued"
  | "replayed"
  | "invalidated"
  | "not_qualified"
  | "suppressed_cooldown"
  | `suppressed_${SuppressionReason}`;

export type Action =
  | { kind: "open"; dedupeKey: string; expiresAtMs: number }
  | { kind: "extend"; eventId: string; expiresAtMs: number }
  | { kind: "invalidate"; eventId: string; reason: string }
  | { kind: "none" };

export interface LifecycleDecision {
  outcome: EvaluationOutcome;
  action: Action;
}

const hex = (buf: ArrayBuffer) =>
  [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");

/**
 * The deterministic deduplication identity of an episode: the same user rule, market,
 * timeframe and first qualifying window always give the same key, whichever evaluator
 * computes it and however often it is retried. The signal rule id/version are included so
 * a future rule version can never collide with this one's episodes.
 */
export async function dedupeKey(
  ruleId: string,
  marketKey: string,
  timeframe: string,
  episodeStartMs: number,
): Promise<string> {
  const canonical = JSON.stringify([
    SIGNAL_RULE.id,
    SIGNAL_RULE.version,
    ruleId,
    marketKey,
    timeframe,
    episodeStartMs,
  ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return `vie1:${hex(digest)}`;
}

/**
 * Lifecycle is decided in DATA time (the evaluated window's end), never the evaluator's
 * clock, so a late or recovered window gets the answer it would have got on time and two
 * evaluators always agree. The database (`vie_alert_apply`) applies the same rules:
 *   - an open episode is alive for a window when `expiresAt >= windowEnd`;
 *   - a cooldown runs from the previous episode's close (its expiry, or the end of the
 *     window that invalidated it) and blocks a window that ends before it is over.
 */
export async function decideLifecycle(
  decision: MarketDecision,
  rule: UserRule,
  marketKey: string,
  prior: PriorState,
): Promise<LifecycleDecision> {
  const expiresAtMs = decision.windowEndMs + rule.expiryMinutes * 60_000;
  const asOf = decision.windowEndMs;
  // An open episode that expired before this window ended is closed by the database
  // before this decision applies; it can neither be extended nor block a new episode.
  const open = prior.open && prior.open.expiresAtMs >= asOf ? prior.open : null;

  if (decision.outcome === "suppressed") {
    return { outcome: `suppressed_${decision.reason ?? "missing"}`, action: { kind: "none" } };
  }

  if (decision.outcome === "not_qualified") {
    if (open && decision.windowStartMs > open.lastWindowStartMs) {
      return {
        outcome: "invalidated",
        action: {
          kind: "invalidate",
          eventId: open.id,
          reason: `fewer than ${rule.minVenues} venue(s) at or above ${rule.minMultiple}x in the window starting ${new Date(decision.windowStartMs).toISOString()}`,
        },
      };
    }
    return { outcome: "not_qualified", action: { kind: "none" } };
  }

  // qualified
  if (open) {
    if (decision.windowStartMs > open.lastWindowStartMs) {
      return { outcome: "continued", action: { kind: "extend", eventId: open.id, expiresAtMs } };
    }
    return { outcome: "replayed", action: { kind: "none" } };
  }
  const closedAt = prior.lastClosedAtMs ?? (prior.open ? prior.open.expiresAtMs : null);
  if (closedAt !== null && asOf < closedAt + rule.cooldownMinutes * 60_000) {
    return { outcome: "suppressed_cooldown", action: { kind: "none" } };
  }
  return {
    outcome: "opened",
    action: {
      kind: "open",
      dedupeKey: await dedupeKey(rule.id, marketKey, rule.timeframe, decision.windowStartMs),
      expiresAtMs,
    },
  };
}

/** AC-VIE-16: severity describes the anomaly level against the user's own threshold and the
 *  data quality, never expected return, confidence or direction. */
export function severityOf(decision: MarketDecision, rule: UserRule): "threshold" | "elevated" {
  const multiples = decision.venues
    .filter((v) => v.state === "qualified" && v.multiple !== null)
    .map((v) => v.multiple as number);
  return multiples.length && Math.min(...multiples) >= rule.minMultiple * 2
    ? "elevated"
    : "threshold";
}

export interface Evidence {
  schema: typeof EVIDENCE_SCHEMA;
  engine: typeof ENGINE;
  signalRule: {
    id: string;
    version: number;
    statistic: "arithmetic_mean";
    lookbackDays: 7;
    slotPolicy: SignalPolicy["slotPolicy"];
    minSamples: number;
    maxLagMs: number;
    alignment: { kind: "same_window_start"; toleranceMs: 0 };
  };
  userRule: {
    id: string;
    version: number;
    minMultiple: number;
    minVenues: number;
    cooldownMinutes: number;
    expiryMinutes: number;
  };
  market: { key: string; productType: string; baseAsset: string; quoteAsset: string };
  timeframe: string;
  windowMs: number;
  currentWindow: { startMs: number; endMs: number };
  baselineWindow: { fromMs: number; toMs: number };
  outcome: MarketDecision["outcome"];
  suppression: SuppressionReason | null;
  qualifyingVenues: number;
  blockedVenues: number;
  venues: MarketDecision["venues"];
  severity: "threshold" | "elevated";
  invalidation: string[];
  synthetic: boolean;
  evaluatedAtMs: number;
  /** The point in time the window was judged at: only data received by then was used. */
  asOfMs: number;
  /** True when the window was evaluated late by missed-window recovery. */
  recovered: boolean;
  disclaimer: string;
}

export const DISCLAIMER =
  "An anomaly to investigate, not a buy or sell signal. It describes unusual quote turnover " +
  "against each venue's own seven-day average; it says nothing about direction or returns.";

export function buildEvidence(
  decision: MarketDecision,
  rule: UserRule,
  market: Market,
  policy: SignalPolicy,
  nowMs: number,
  asOfMs: number = nowMs,
  recovered = false,
): Evidence {
  return {
    schema: EVIDENCE_SCHEMA,
    engine: ENGINE,
    signalRule: {
      id: SIGNAL_RULE.id,
      version: SIGNAL_RULE.version,
      statistic: "arithmetic_mean",
      lookbackDays: 7,
      slotPolicy: policy.slotPolicy,
      minSamples: policy.minSamples,
      maxLagMs: policy.maxLagMs,
      alignment: { kind: "same_window_start", toleranceMs: 0 },
    },
    userRule: {
      id: rule.id,
      version: rule.version,
      minMultiple: rule.minMultiple,
      minVenues: rule.minVenues,
      cooldownMinutes: rule.cooldownMinutes,
      expiryMinutes: rule.expiryMinutes,
    },
    market: {
      key: market.key,
      productType: market.productType,
      baseAsset: market.baseAsset,
      quoteAsset: market.quoteAsset,
    },
    timeframe: rule.timeframe,
    windowMs: TIMEFRAMES[rule.timeframe],
    currentWindow: { startMs: decision.windowStartMs, endMs: decision.windowEndMs },
    baselineWindow: { fromMs: decision.baselineFromMs, toMs: decision.baselineToMs },
    outcome: decision.outcome,
    suppression: decision.reason,
    qualifyingVenues: decision.qualifyingVenues,
    blockedVenues: decision.blockedVenues,
    venues: decision.venues,
    severity: severityOf(decision, rule),
    invalidation: [
      `A later closed ${rule.timeframe} window, evaluated on usable data, in which fewer than ${rule.minVenues} venue(s) reach ${rule.minMultiple}x their own seven-day average.`,
      `No qualifying window within ${rule.expiryMinutes} minutes of the last one (the alert expires).`,
    ],
    synthetic: decision.synthetic,
    evaluatedAtMs: nowMs,
    asOfMs,
    recovered,
    disclaimer: DISCLAIMER,
  };
}

/** The in-app notification text. Facts only; the disclaimer is part of every message. */
export function alertMessage(e: Evidence): { title: string; body: string } {
  const venues = e.venues
    .filter((v) => v.state === "qualified")
    .map((v) => `${v.venue} ${v.multiple?.toFixed(2)}x`)
    .join(", ");
  const label = e.market.productType === "spot" ? "spot" : "perpetual";
  return {
    title: `${e.synthetic ? "[Synthetic] " : ""}Unusual ${e.timeframe} turnover: ${e.market.baseAsset}/${e.market.quoteAsset} ${label}`,
    body: `${venues} against each venue's own seven-day average. ${DISCLAIMER}`,
  };
}
