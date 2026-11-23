/**
 * Series-level quality: duplicates, ordering and gaps (FFB-092 §3–4).
 *
 * Nothing is repaired or fabricated. A duplicate keeps its first occurrence and later copies
 * are flagged; a bar arriving before an earlier one is flagged; a missing bar is reported as a
 * gap, never interpolated. The caller decides what a flagged event may be used for.
 */
import type { CandleEvent } from "./events";
import { worst } from "./quality";

export interface SeriesReport<T> {
  events: T[];
  duplicates: number;
  outOfOrder: number;
  /** Open times (ms) of bars expected but absent, in ascending order. */
  gaps: number[];
}

/** Bounded so a pathological gap (years of M1) cannot allocate without limit. */
const MAX_REPORTED_GAPS = 100_000;

export function assessCandleSeries(input: readonly CandleEvent[]): SeriesReport<CandleEvent> {
  const seen = new Set<number>();
  let lastOpen = -Infinity;
  let duplicates = 0;
  let outOfOrder = 0;
  const events = input.map((c) => {
    if (seen.has(c.openTimeMs)) {
      duplicates += 1;
      return { ...c, quality: worst(c.quality, "duplicated") };
    }
    seen.add(c.openTimeMs);
    if (c.openTimeMs < lastOpen) {
      outOfOrder += 1;
      return { ...c, quality: worst(c.quality, "out_of_order") };
    }
    lastOpen = c.openTimeMs;
    return c;
  });

  const ordered = [...seen].sort((a, b) => a - b);
  const interval = input[0]?.intervalMs ?? 0;
  const gaps: number[] = [];
  for (let i = 1; i < ordered.length && interval > 0; i += 1) {
    const prev = ordered[i - 1] as number;
    const next = ordered[i] as number;
    for (let t = prev + interval; t < next && gaps.length < MAX_REPORTED_GAPS; t += interval) {
      gaps.push(t);
    }
  }
  return { events, duplicates, outOfOrder, gaps };
}
