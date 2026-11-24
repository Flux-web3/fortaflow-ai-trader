/**
 * Incremental equivalent of `assessCandleSeries` for streamed imports.
 *
 * Same semantics, row by row: the first occurrence of an open time is kept and later
 * copies are `duplicated`; a bar earlier than the latest kept bar is `out_of_order`; gaps
 * are expected bars absent between consecutive distinct open times, capped at the same
 * bound. Equivalence with `assessCandleSeries` is property-tested.
 *
 * Memory: in-order open times are appended to a growable Float64Array (8 bytes per bar);
 * only out-of-order times use a Set. Nothing else per row is retained.
 */
import { type DataQuality, worst } from "./quality";

export const MAX_REPORTED_GAPS = 100_000;

export class SeriesTracker {
  private sorted = new Float64Array(1024);
  private n = 0;
  private readonly late = new Set<number>();
  private lastOpen = -Infinity;
  duplicates = 0;
  outOfOrder = 0;

  constructor(private readonly intervalMs: number) {}

  private has(t: number): boolean {
    if (this.late.has(t)) return true;
    let lo = 0;
    let hi = this.n - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = this.sorted[mid] as number;
      if (v === t) return true;
      if (v < t) lo = mid + 1;
      else hi = mid - 1;
    }
    return false;
  }

  /** Returns the quality the bar should carry after series checks. */
  observe(openTimeMs: number, quality: DataQuality): DataQuality {
    if (openTimeMs > this.lastOpen) {
      if (this.n === this.sorted.length) {
        const next = new Float64Array(this.sorted.length * 2);
        next.set(this.sorted);
        this.sorted = next;
      }
      this.sorted[this.n++] = openTimeMs;
      this.lastOpen = openTimeMs;
      return quality;
    }
    if (this.has(openTimeMs)) {
      this.duplicates += 1;
      return worst(quality, "duplicated");
    }
    this.late.add(openTimeMs);
    this.outOfOrder += 1;
    return worst(quality, "out_of_order");
  }

  get distinct(): number {
    return this.n + this.late.size;
  }

  get firstOpenMs(): number | null {
    let m = this.n ? (this.sorted[0] as number) : Infinity;
    for (const t of this.late) if (t < m) m = t;
    return Number.isFinite(m) ? m : null;
  }

  get lastOpenMs(): number | null {
    return Number.isFinite(this.lastOpen) ? this.lastOpen : null;
  }

  /** Missing open times in ascending order, capped at MAX_REPORTED_GAPS. */
  gaps(): number[] {
    // Merge the in-order run with the (sorted) late times; no full copy of the series.
    const late = Float64Array.from(this.late).sort();
    const out: number[] = [];
    const step = this.intervalMs;
    if (step <= 0) return out;
    let i = 0;
    let j = 0;
    let prev: number | null = null;
    while ((i < this.n || j < late.length) && out.length < MAX_REPORTED_GAPS) {
      const a = i < this.n ? (this.sorted[i] as number) : Infinity;
      const b = j < late.length ? (late[j] as number) : Infinity;
      const next = a <= b ? a : b;
      if (a <= b) i += 1;
      else j += 1;
      if (prev !== null)
        for (let t = prev + step; t < next && out.length < MAX_REPORTED_GAPS; t += step)
          out.push(t);
      prev = next;
    }
    return out;
  }
}
