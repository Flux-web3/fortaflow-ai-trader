/**
 * The candle shape, shared by the market-data client and the backtest engine.
 *
 * A tuple rather than an object, and the reason is size. Two years of hourly bars is
 * around 12,500 candles; as `{openTime, open, high, low, close, volume}` that is six
 * key names repeated 12,500 times — roughly 300 KB of JSON that is nothing but the
 * word "open". As a tuple the same data is about half the bytes, over a connection
 * the trader is waiting on.
 *
 * The cost is that `candle[1]` means nothing on sight, which is what the named index
 * constants below are for. Deliberately mirrored in
 * supabase/functions/market-data/shared.ts rather than imported from it: that file is
 * Deno with .ts import specifiers and this one is bundled by Vite, so they cannot
 * share a module. If the layout changes it has to change in both, and the field order
 * is the contract between them.
 */

/** `[openTimeMs, open, high, low, close, volume]`. */
export type Candle = [number, number, number, number, number, number];

export const OPEN_TIME = 0;
export const OPEN = 1;
export const HIGH = 2;
export const LOW = 3;
export const CLOSE = 4;
export const VOLUME = 5;

/** What the market-data function answers with. */
export interface CandlesResponse {
  candles: Candle[];
  provider: "binance" | "yahoo";
  /** The provider's own ticker, which is rarely what the trader typed. */
  ticker: string;
  /** How to name the price source on screen, e.g. "Yahoo EUR/USD". */
  sourceLabel: string;
  timeframe: string;
  /** The window actually served, which the clamp below can narrow. */
  from: string;
  to: string;
  /** Set when the provider could not reach as far back as asked. */
  clampedFrom: string | null;
  /** A sentence explaining the clamp, ready to show as-is. */
  notice: string | null;
}
