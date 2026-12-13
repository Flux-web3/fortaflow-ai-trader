/**
 * Deterministic synthetic candles: development and test data under entitlement P0.
 *
 * Seeded (mulberry32), so the same seed always yields the same series and a test can pin
 * exact values. Provider id "synthetic" marks every event, and the synthetic entitlement only
 * ever authorises that provider: generated data cannot be passed off as a real source.
 */
import { decimal, type Decimal } from "../decimal";
import type { CandleEvent } from "../events";
import type { CanonicalInstrument } from "../instrument";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const fixed = (n: number): Decimal => decimal(n.toFixed(2));

export interface SyntheticOptions {
  instrument: CanonicalInstrument;
  startMs: number;
  intervalMs: number;
  count: number;
  seed: number;
  startPrice?: number;
  /** Max fractional move per bar. */
  volatility?: number;
}

export const MAX_SYNTHETIC_BARS = 1_000_000;

export function syntheticCandles(o: SyntheticOptions): CandleEvent[] {
  if (!(o.count > 0 && o.count <= MAX_SYNTHETIC_BARS)) throw new Error("count out of range");
  const rand = mulberry32(o.seed);
  const vol = o.volatility ?? 0.01;
  let close = o.startPrice ?? 100;
  const out: CandleEvent[] = [];
  for (let i = 0; i < o.count; i += 1) {
    const open = close;
    close = Math.max(0.01, open * (1 + (rand() * 2 - 1) * vol));
    const high = Math.max(open, close) * (1 + rand() * vol * 0.5);
    const low = Math.max(0.01, Math.min(open, close) * (1 - rand() * vol * 0.5));
    const baseVolume = 10 + rand() * 90;
    const openTimeMs = o.startMs + i * o.intervalMs;
    const sourceTimeMs = openTimeMs + o.intervalMs;
    out.push({
      kind: "candle",
      instrumentId: o.instrument.id,
      intervalMs: o.intervalMs,
      openTimeMs,
      sourceTimeMs,
      receiveTimeMs: sourceTimeMs,
      final: true,
      sequence: null,
      quality: "ok",
      provenance: {
        provider: "synthetic",
        venue: o.instrument.venue,
        channel: `synthetic:seed:${o.seed}`,
        sourceSchemaVersion: "synthetic-v1",
        sourceEventId: String(i),
        rawRef: null,
        entitlementId: "P0-synthetic",
      },
      open: fixed(open),
      // Rounding can push high/low inside open/close; widen by a cent rather than break OHLC.
      high: fixed(Math.max(high, open, close) + 0.01),
      low: fixed(Math.max(0.01, Math.min(low, open, close) - 0.01)),
      close: fixed(close),
      volumeSemantics: "traded",
      baseVolume: decimal(baseVolume.toFixed(4)),
      quoteVolume: decimal((baseVolume * close).toFixed(4)),
      takerBuyBase: null,
      takerBuyQuote: null,
    });
  }
  return out;
}
