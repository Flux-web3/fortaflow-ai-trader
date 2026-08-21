/**
 * Yahoo Finance chart API — forex, metals, indices and equities.
 *
 * Free, no key, no signup, and the widest instrument coverage of anything in that
 * category. What it costs instead is a set of hard window limits per granularity,
 * measured against the live API on 2026-08-21 rather than taken from docs (there
 * are none — this endpoint is public but undocumented):
 *
 *   1m    last 7 days
 *   5m    last 60 days, and a request for exactly 60 is refused
 *   15m   last 60 days
 *   30m   last 60 days
 *   1h    last 730 days — 12,530 EUR/USD bars in a single response
 *   1d    decades
 *
 * Those limits are the reason MAX_LOOKBACK_DAYS exists and is enforced here rather
 * than left to the caller. A request past the limit does not degrade: Yahoo answers
 * 422 with "The requested range must be within the last 60 days", which as an error
 * message to a trader is worse than useless. The router turns the clamp into a
 * sentence naming the window that is actually available.
 *
 * No paging. Every interval above returns its whole limit in one response, which is
 * the pleasant consequence of those limits being tight.
 */

import {
  type Candle,
  clean,
  MarketDataError,
  type Timeframe,
  TIMEFRAME_MINUTES,
  toNumber,
} from "./shared.ts";

const CHART = "https://query1.finance.yahoo.com/v8/finance/chart";

/**
 * Yahoo's interval string per FortaFlow timeframe, and how far back it reaches.
 *
 * H4 has no Yahoo interval at all, so it is fetched as 1h and rolled up by the
 * caller. W1 uses 1wk directly rather than aggregating daily bars, because Yahoo
 * aligns its weekly bars to the exchange's week and our own bucketing would align
 * them to the Unix epoch — which puts the boundary on a Thursday.
 */
const INTERVALS: Record<Timeframe, { interval: string; maxLookbackDays: number }> = {
  M1: { interval: "1m", maxLookbackDays: 7 },
  M5: { interval: "5m", maxLookbackDays: 59 },
  M15: { interval: "15m", maxLookbackDays: 59 },
  M30: { interval: "30m", maxLookbackDays: 59 },
  H1: { interval: "1h", maxLookbackDays: 729 },
  // Built from H1 bars; the ceiling is H1's, not a separate one.
  H4: { interval: "1h", maxLookbackDays: 729 },
  D1: { interval: "1d", maxLookbackDays: 36_500 },
  W1: { interval: "1wk", maxLookbackDays: 36_500 },
};

export const maxLookbackDays = (timeframe: Timeframe): number =>
  INTERVALS[timeframe].maxLookbackDays;

/** The granularity actually requested from Yahoo, which H4 fetches finer than. */
export const fetchMinutes = (timeframe: Timeframe): number =>
  timeframe === "H4" ? TIMEFRAME_MINUTES.H1 : TIMEFRAME_MINUTES[timeframe];

interface ChartResponse {
  chart?: {
    result?: {
      timestamp?: number[];
      indicators?: {
        quote?: {
          open?: (number | null)[];
          high?: (number | null)[];
          low?: (number | null)[];
          close?: (number | null)[];
          volume?: (number | null)[];
        }[];
      };
    }[];
    error?: { code?: string; description?: string } | null;
  };
}

export async function candles(
  ticker: string,
  timeframe: Timeframe,
  from: Date,
  to: Date,
): Promise<Candle[]> {
  const { interval } = INTERVALS[timeframe];
  const period1 = Math.floor(from.getTime() / 1000);
  const period2 = Math.ceil(to.getTime() / 1000);

  const url =
    `${CHART}/${encodeURIComponent(ticker)}` +
    `?interval=${interval}&period1=${period1}&period2=${period2}`;

  const response = await fetch(url, {
    headers: {
      // Yahoo answers 403 to a request with no User-Agent. Not authentication —
      // it just refuses anything that looks like a bare script.
      "User-Agent": "Mozilla/5.0 (compatible; FortaFlow/1.0)",
      Accept: "application/json",
    },
  });

  if (response.status === 429) {
    throw new MarketDataError(
      "The price data provider is rate-limiting us. Wait a minute and run the backtest again.",
      { retryable: true },
    );
  }

  const body = (await response.json().catch(() => null)) as ChartResponse | null;
  const error = body?.chart?.error;
  const result = body?.chart?.result?.[0];

  if (!result) {
    // 404 with a "No data found" description is the shape of an unknown ticker,
    // which is a different thing for the trader to fix than an outage.
    const description = error?.description ?? `the provider answered ${response.status}`;
    throw new MarketDataError(
      response.status === 404 || /not found|no data/i.test(description)
        ? `No price history is available for that instrument (${ticker}).`
        : `Could not load price history: ${description}`,
      { retryable: response.status >= 500 },
    );
  }

  const times = result.timestamp ?? [];
  const quote = result.indicators?.quote?.[0];
  if (!quote || !times.length) {
    throw new MarketDataError(
      "The provider returned no bars for that window. Markets may have been closed for all of it.",
    );
  }

  const out: Candle[] = [];
  for (let i = 0; i < times.length; i += 1) {
    const open = toNumber(quote.open?.[i]);
    const high = toNumber(quote.high?.[i]);
    const low = toNumber(quote.low?.[i]);
    const close = toNumber(quote.close?.[i]);
    const time = times[i];

    // Yahoo pads its arrays with nulls where a bar is missing — a holiday, a data
    // gap, or the currently-forming bar before it has printed. Interpolating would
    // invent a price, so the bar is dropped instead and the engine sees a gap,
    // which is the truth.
    if (time === undefined || open === null || high === null || low === null || close === null) {
      continue;
    }
    out.push([time * 1000, open, high, low, close, toNumber(quote.volume?.[i]) ?? 0]);
  }

  return clean(out, from.getTime(), to.getTime());
}
