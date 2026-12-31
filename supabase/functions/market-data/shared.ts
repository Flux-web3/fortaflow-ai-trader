/**
 * Shapes and helpers shared by the market-data adapters.
 *
 * Same idea as the broker function's shared.ts: index.ts never learns which
 * provider answered. Every adapter returns Candle[] in one shape and one unit, so
 * adding a paid provider later is a new file rather than an edit to the router,
 * the engine or the UI.
 */

/**
 * One OHLCV bar, as a tuple rather than an object.
 *
 * `{ time, open, high, low, close, volume }` is friendlier to read and roughly
 * twice the bytes — the key names repeat on every element. A two-year H1 backtest
 * is ~12,000 bars, where that difference is about 500 KB versus 250 KB over the
 * wire on every run. The engine unpacks these once into typed arrays anyway, so
 * the readable form would not survive past the parse.
 *
 * [openTimeMs, open, high, low, close, volume]
 */
export type Candle = [number, number, number, number, number, number];

export const OPEN_TIME = 0;
export const OPEN = 1;
export const HIGH = 2;
export const LOW = 3;
export const CLOSE = 4;
export const VOLUME = 5;

export type Timeframe = "M1" | "M5" | "M15" | "M30" | "H1" | "H4" | "D1" | "W1";

/** Minutes per bar. The engine and every adapter agree through this table. */
export const TIMEFRAME_MINUTES: Record<Timeframe, number> = {
  M1: 1,
  M5: 5,
  M15: 15,
  M30: 30,
  H1: 60,
  H4: 240,
  D1: 1440,
  W1: 10080,
};

export const isTimeframe = (value: unknown): value is Timeframe =>
  typeof value === "string" && value in TIMEFRAME_MINUTES;

/**
 * A failure worth showing the trader verbatim — an unknown symbol, a window no
 * provider covers, a rate limit. Same contract as BrokerError: the message is a
 * sentence, not a status code.
 */
export class MarketDataError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = "MarketDataError";
    this.retryable = options.retryable ?? false;
  }
}

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
}

/** Coerce whatever a provider sent into a finite number, or null. */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * Rolls finer bars up into coarser ones.
 *
 * Needed because provider coverage is uneven: Yahoo has no H4 interval at all, so
 * an H4 backtest on EUR/USD has to be built from H1. Doing it here rather than in
 * each adapter means one implementation of the rule that matters — a bar's open is
 * the first open, its close the last close, its high and low the extremes, and its
 * volume the sum.
 *
 * Bucketing is by absolute epoch time, not by position in the array. Grouping
 * every four elements would silently produce a bar spanning a weekend gap, and the
 * resulting "candle" would describe a period the market was shut for most of.
 */
export function aggregate(candles: Candle[], fromMinutes: number, toMinutes: number): Candle[] {
  if (toMinutes <= fromMinutes) return candles;

  const bucketMs = toMinutes * 60_000;
  const out: Candle[] = [];
  let current: Candle | null = null;
  let currentBucket = -1;

  for (const candle of candles) {
    const bucket = Math.floor(candle[OPEN_TIME] / bucketMs);
    if (!current || bucket !== currentBucket) {
      if (current) out.push(current);
      current = [
        bucket * bucketMs,
        candle[OPEN],
        candle[HIGH],
        candle[LOW],
        candle[CLOSE],
        candle[VOLUME],
      ];
      currentBucket = bucket;
      continue;
    }
    current[HIGH] = Math.max(current[HIGH], candle[HIGH]);
    current[LOW] = Math.min(current[LOW], candle[LOW]);
    current[CLOSE] = candle[CLOSE];
    current[VOLUME] += candle[VOLUME];
  }
  if (current) out.push(current);

  return out;
}

/**
 * Sorts by time, drops duplicates and anything outside the window.
 *
 * Every adapter pages, and paging is where duplicates come from: a provider that
 * returns bars inclusive of both ends hands back the boundary bar twice when the
 * next page starts where the last one ended. Two copies of one bar is not a
 * cosmetic problem — the engine would see the same setup twice and count a trade
 * that never existed.
 */
export function clean(candles: Candle[], fromMs: number, toMs: number): Candle[] {
  const byTime = new Map<number, Candle>();
  for (const candle of candles) {
    const t = candle[OPEN_TIME];
    if (!Number.isFinite(t) || t < fromMs || t > toMs) continue;
    if (!Number.isFinite(candle[CLOSE]) || candle[CLOSE] <= 0) continue;
    byTime.set(t, candle);
  }
  return [...byTime.values()].sort((a, b) => a[OPEN_TIME] - b[OPEN_TIME]);
}
