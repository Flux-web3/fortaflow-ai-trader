/**
 * VIE v1 data-quality states (FFB-092 §3): the 13 states, and the rule for combining them.
 *
 * One primary state per event. When several apply, the most severe wins, in the order
 * below. "unlicensed" is the most severe, because no other property of an event matters
 * if FortaFlow may not use it. Missing is never zero: `measured_zero` exists only where
 * the source itself asserts an empty measurement.
 */
export const DATA_QUALITY = [
  "ok",
  "measured_zero",
  "delayed",
  "stale",
  "incomplete",
  "missing",
  "duplicated",
  "out_of_order",
  "sequence_gap",
  "desynchronised",
  "invalid",
  "unsupported",
  "unlicensed",
] as const;
export type DataQuality = (typeof DATA_QUALITY)[number];

const SEVERITY = new Map<DataQuality, number>(DATA_QUALITY.map((q, i) => [q, i]));

export function worst(a: DataQuality, b: DataQuality): DataQuality {
  return (SEVERITY.get(a) ?? 0) >= (SEVERITY.get(b) ?? 0) ? a : b;
}

/** Usable as a fact in a calculation: only these two states. */
export const isUsable = (q: DataQuality): boolean => q === "ok" || q === "measured_zero";
