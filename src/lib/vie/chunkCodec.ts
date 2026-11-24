/**
 * Lossless, compact encoding of candle events into bar chunks for the research store.
 *
 * Column-oriented with constant folding: a field whose value is identical for every event
 * in the chunk is stored once (`k`), every other field as a column (`v`). Nested objects one
 * level deep (`provenance`) are flattened as `provenance.<key>` so a single varying member
 * (e.g. `sourceEventId`) does not force the whole object per row.
 *
 * `decodeChunk(encodeChunk(events))` deep-equals `events` for any JSON-shaped events,
 * including legacy records where optional keys are absent (an absent key decodes as absent,
 * never as null) — this is what makes the legacy migration exact. Property-tested.
 */
import type { CandleEvent } from "./events";

/** The provenance entitlement of a staged (not yet fingerprinted) import. */
export const STAGED_ENTITLEMENT = "staged:pending-fingerprint";

const NESTED = new Set(["provenance"]);

export interface EncodedRows {
  /** Constant fields: flat key → value. */
  k: Record<string, unknown>;
  /** Varying fields: flat key → column (undefined entry = key absent on that row). */
  v: Record<string, unknown[]>;
  n: number;
}

function flatten(event: CandleEvent): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const [key, value] of Object.entries(event)) {
    if (NESTED.has(key) && value && typeof value === "object") {
      for (const [sub, inner] of Object.entries(value as Record<string, unknown>))
        out.set(`${key}.${sub}`, inner);
    } else {
      out.set(key, value);
    }
  }
  return out;
}

const same = (a: unknown, b: unknown) =>
  a === b ||
  (a !== null && b !== null && typeof a === "object" && JSON.stringify(a) === JSON.stringify(b));

export function encodeChunk(events: readonly CandleEvent[]): EncodedRows {
  const flat = events.map(flatten);
  const keys = new Set<string>();
  for (const row of flat) for (const key of row.keys()) keys.add(key);
  const k: Record<string, unknown> = {};
  const v: Record<string, unknown[]> = {};
  for (const key of keys) {
    const first = flat[0]?.get(key);
    const constant = flat.every((row) => row.has(key) && same(row.get(key), first));
    if (constant) k[key] = first;
    else v[key] = flat.map((row) => (row.has(key) ? row.get(key) : undefined));
  }
  return { k, v, n: events.length };
}

export function decodeChunk(rows: EncodedRows, entitlementId?: string): CandleEvent[] {
  const out: CandleEvent[] = [];
  const constEntries = Object.entries(rows.k);
  const varEntries = Object.entries(rows.v);
  for (let i = 0; i < rows.n; i += 1) {
    const event: Record<string, unknown> = {};
    const nested: Record<string, Record<string, unknown>> = {};
    const assign = (key: string, value: unknown) => {
      if (value === undefined) return;
      const dot = key.indexOf(".");
      if (dot > 0 && NESTED.has(key.slice(0, dot))) {
        const parent = key.slice(0, dot);
        (nested[parent] ??= {})[key.slice(dot + 1)] = value;
      } else {
        event[key] = value;
      }
    };
    for (const [key, value] of constEntries) assign(key, value);
    for (const [key, column] of varEntries) assign(key, column[i]);
    for (const [parent, obj] of Object.entries(nested)) {
      if (entitlementId && obj["entitlementId"] === STAGED_ENTITLEMENT)
        obj["entitlementId"] = entitlementId;
      event[parent] = obj;
    }
    out.push(event as unknown as CandleEvent);
  }
  return out;
}

/** Field-order-insensitive canonical form, for equality checks in tests and migration. */
export function canonicalEvent(event: CandleEvent): string {
  const sort = (value: unknown): unknown =>
    value && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value as object)
            .sort()
            .map((key) => [key, sort((value as Record<string, unknown>)[key])]),
        )
      : value;
  return JSON.stringify(sort(event));
}
