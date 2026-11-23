/**
 * Order-book state (FFB-092 §4): valid only after a snapshot, invalid after any gap.
 *
 * Sequence rule implemented here: each delta's `sequence.value` must be exactly the previous
 * value + 1 within the same scope. Venue adapters with range sequences (first/last update id)
 * translate to this rule before applying. A gap, a delta before a snapshot, or a scope change
 * desynchronises the book; it stays unusable until the next snapshot.
 */
import { compareDecimal, type Decimal, isZero, normalise } from "./decimal";
import type { BookDelta, BookSnapshot, Level } from "./events";

export type BookStatus = "empty" | "synced" | "desynchronised";

export class OrderBook {
  private bids = new Map<string, Decimal>();
  private asks = new Map<string, Decimal>();
  private lastSeq: bigint | null = null;
  private scope: string | null = null;
  private state: BookStatus = "empty";

  get status(): BookStatus {
    return this.state;
  }

  applySnapshot(s: BookSnapshot): void {
    this.bids = toMap(s.bids);
    this.asks = toMap(s.asks);
    this.scope = s.sequence?.scope ?? null;
    this.lastSeq = s.sequence ? BigInt(s.sequence.value) : null;
    this.state = s.sequence ? "synced" : "desynchronised";
  }

  applyDelta(d: BookDelta): BookStatus {
    if (this.state !== "synced" || !d.sequence || this.lastSeq === null) {
      this.state = "desynchronised";
      return this.state;
    }
    const seq = BigInt(d.sequence.value);
    if (d.sequence.scope !== this.scope || seq !== this.lastSeq + 1n) {
      this.state = "desynchronised";
      return this.state;
    }
    apply(this.bids, d.bids);
    apply(this.asks, d.asks);
    this.lastSeq = seq;
    return this.state;
  }

  /** Best levels, or null when the book is not synced (never a stale answer). */
  top(): { bid: Level | null; ask: Level | null } | null {
    if (this.state !== "synced") return null;
    return { bid: best(this.bids, 1), ask: best(this.asks, -1) };
  }
}

function toMap(levels: readonly Level[]): Map<string, Decimal> {
  const m = new Map<string, Decimal>();
  apply(m, levels);
  return m;
}

function apply(m: Map<string, Decimal>, levels: readonly Level[]): void {
  for (const l of levels) {
    const key = normalise(l.price);
    if (isZero(l.quantity)) m.delete(key);
    else m.set(key, l.quantity);
  }
}

function best(m: Map<string, Decimal>, direction: 1 | -1): Level | null {
  let top: Level | null = null;
  for (const [price, quantity] of m) {
    const p = price as Decimal;
    if (!top || compareDecimal(p, top.price) === direction) top = { price: p, quantity };
  }
  return top;
}
