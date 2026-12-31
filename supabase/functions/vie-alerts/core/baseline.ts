/**
 * FFR-067 / AC-VIE-04 primary baseline: the arithmetic mean of eligible, completed,
 * like-for-like quote-turnover windows from the preceding seven calendar days.
 *
 * Matched by venue instrument (which already encodes venue, product and venue symbol) and
 * exact window duration. The current window is never part of its own baseline. Incomplete,
 * missing, stale and invalid observations are excluded and counted by reason; a window with
 * no row at all is counted as missing, never as zero. Below `minSamples` the baseline is
 * marked insufficient: the period is not widened and no other statistic is substituted.
 */
import {
  DAY_MS,
  isUsableQuality,
  type Observation,
  type SignalPolicy,
  TIMEFRAMES,
} from "./types.ts";

export const BASELINE_LOOKBACK_DAYS = 7;

export type ExclusionReason =
  | "absent"
  | "incomplete"
  | "missing_value"
  | "stale"
  | "invalid"
  | "unsupported"
  | "unlicensed"
  | "duplicate";

export interface Baseline {
  /** Arithmetic mean of eligible windows' quote turnover, or null when there are none. */
  mean: number | null;
  sampleCount: number;
  /** Windows the policy expected in the period. */
  expectedCount: number;
  excluded: Partial<Record<ExclusionReason, number>>;
  sufficient: boolean;
  fromMs: number;
  toMs: number;
}

const DECIMAL = /^-?(0|[1-9]\d*)(\.\d+)?$/;

/** A decimal string as a finite number, or null. Statistics happen in numbers (Quant Engine rule). */
export function turnoverNumber(value: string | null): number | null {
  if (value === null || value.length > 64 || !DECIMAL.test(value)) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function exclusionFor(o: Observation): ExclusionReason | null {
  if (!o.complete) return "incomplete";
  if (!isUsableQuality(o.quality)) {
    switch (o.quality) {
      case "stale":
      case "delayed":
        return "stale";
      case "missing":
        return "missing_value";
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
  const n = turnoverNumber(o.quoteTurnover);
  if (n === null) return o.quoteTurnover === null ? "missing_value" : "invalid";
  if (n < 0) return "invalid";
  return null;
}

/**
 * @param history every observation of ONE instrument and timeframe the caller has; extra rows
 *   outside the period are ignored, so the caller cannot widen it by passing more.
 */
export function computeBaseline(
  currentStartMs: number,
  history: readonly Observation[],
  timeframeMs: number,
  policy: Pick<SignalPolicy, "minSamples" | "slotPolicy">,
): Baseline {
  if (!Number.isInteger(policy.minSamples) || policy.minSamples < 1) {
    throw new Error("minSamples must be an integer >= 1 (an explicit, approved policy value)");
  }
  if (!Object.values(TIMEFRAMES).includes(timeframeMs as never)) {
    throw new Error(`unsupported window duration ${timeframeMs}ms`);
  }
  const fromMs = currentStartMs - BASELINE_LOOKBACK_DAYS * DAY_MS;
  const toMs = currentStartMs; // exclusive: the current window is never in its own baseline
  const inSlot = (startMs: number) =>
    policy.slotPolicy === "all_windows" || (startMs - currentStartMs) % DAY_MS === 0;

  const expected: number[] = [];
  for (let t = fromMs; t < toMs; t += timeframeMs) if (inSlot(t)) expected.push(t);

  const byStart = new Map<number, Observation>();
  const excluded: Partial<Record<ExclusionReason, number>> = {};
  const bump = (r: ExclusionReason) => (excluded[r] = (excluded[r] ?? 0) + 1);

  for (const o of history) {
    if (o.windowStartMs < fromMs || o.windowStartMs >= toMs) continue;
    if (o.windowEndMs - o.windowStartMs !== timeframeMs) continue; // not like-for-like
    if ((o.windowStartMs - fromMs) % timeframeMs !== 0 || !inSlot(o.windowStartMs)) continue;
    if (byStart.has(o.windowStartMs)) {
      bump("duplicate"); // the first row stands; a second copy is never averaged in twice
      continue;
    }
    byStart.set(o.windowStartMs, o);
  }

  let sum = 0;
  let sampleCount = 0;
  for (const t of expected) {
    const o = byStart.get(t);
    if (!o) {
      bump("absent");
      continue;
    }
    const reason = exclusionFor(o);
    if (reason) {
      bump(reason);
      continue;
    }
    sum += turnoverNumber(o.quoteTurnover) as number;
    sampleCount += 1;
  }

  return {
    mean: sampleCount ? sum / sampleCount : null,
    sampleCount,
    expectedCount: expected.length,
    excluded,
    sufficient: sampleCount >= policy.minSamples,
    fromMs,
    toMs,
  };
}
