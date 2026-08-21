/**
 * Binance spot klines — crypto.
 *
 * Free, no key, and unlike Yahoo it has no window ceiling: minute bars go back
 * years and every granularity FortaFlow supports maps to a native interval, so
 * nothing has to be aggregated. What it does have is a 1,000-bar cap per response,
 * which is why this adapter pages and Yahoo's does not.
 *
 * Endpoint verified against api.binance.com on 2026-08-21.
 */

import {
  type Candle,
  clean,
  MarketDataError,
  type Timeframe,
  TIMEFRAME_MINUTES,
  toNumber,
} from "./shared.ts";

const KLINES = "https://api.binance.com/api/v3/klines";

/** Native interval per timeframe. Binance covers all eight, so none is derived. */
const INTERVALS: Record<Timeframe, string> = {
  M1: "1m",
  M5: "5m",
  M15: "15m",
  M30: "30m",
  H1: "1h",
  H4: "4h",
  D1: "1d",
  W1: "1w",
};

const LIMIT = 1000;

/**
 * A guard on the paging loop below, not a limit on history.
 *
 * 200 pages is 200,000 bars — about five months of M1 or fifty years of H1. Past
 * that the response would be too large to hold in an Edge Function's memory and
 * too slow to return inside its wall-clock budget, so stopping with what we have
 * and letting the caller report the shortened window beats timing out with nothing.
 */
const MAX_PAGES = 200;

export async function candles(
  ticker: string,
  timeframe: Timeframe,
  from: Date,
  to: Date,
): Promise<Candle[]> {
  const interval = INTERVALS[timeframe];
  const stepMs = TIMEFRAME_MINUTES[timeframe] * 60_000;
  const endMs = to.getTime();

  const out: Candle[] = [];
  let cursor = from.getTime();

  for (let page = 0; page < MAX_PAGES && cursor < endMs; page += 1) {
    const url =
      `${KLINES}?symbol=${encodeURIComponent(ticker)}&interval=${interval}` +
      `&startTime=${cursor}&endTime=${endMs}&limit=${LIMIT}`;

    const response = await fetch(url, { headers: { Accept: "application/json" } });

    if (response.status === 400) {
      // Binance answers 400 with code -1121 for an unknown pair. Worth separating
      // from an outage: one is a typo the trader can fix, the other is not.
      throw new MarketDataError(`Binance does not list that pair (${ticker}).`);
    }
    if (response.status === 418 || response.status === 429) {
      throw new MarketDataError(
        "The price data provider is rate-limiting us. Wait a minute and run the backtest again.",
        { retryable: true },
      );
    }
    if (!response.ok) {
      throw new MarketDataError(
        `Could not load price history: Binance answered ${response.status}.`,
        {
          retryable: response.status >= 500,
        },
      );
    }

    const rows = (await response.json().catch(() => null)) as unknown[] | null;
    if (!Array.isArray(rows) || !rows.length) break;

    for (const row of rows) {
      if (!Array.isArray(row)) continue;
      const time = toNumber(row[0]);
      const open = toNumber(row[1]);
      const high = toNumber(row[2]);
      const low = toNumber(row[3]);
      const close = toNumber(row[4]);
      if (time === null || open === null || high === null || low === null || close === null) {
        continue;
      }
      out.push([time, open, high, low, close, toNumber(row[5]) ?? 0]);
    }

    // Advance past the last bar received. Using its open time + one interval rather
    // than the response length keeps this correct when Binance skips a bar, and
    // stops the loop re-requesting the boundary bar forever.
    const last = out[out.length - 1];
    if (!last) break;
    const next = last[0] + stepMs;
    if (next <= cursor) break;
    cursor = next;

    if (rows.length < LIMIT) break;
  }

  if (!out.length) {
    throw new MarketDataError("The provider returned no bars for that window.");
  }

  return clean(out, from.getTime(), endMs);
}
