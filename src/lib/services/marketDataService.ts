/**
 * Price history, fetched once and reused.
 *
 * A thin wrapper over the `market-data` Edge Function, with two things added that
 * matter more than they look:
 *
 * A REQUEST CACHE, keyed on the exact window. A backtest, a walk-forward split and a
 * Monte Carlo run over the same strategy all want the same two years of bars, and
 * without this each one is another few hundred kilobytes over the wire and another
 * second of the trader watching a spinner. The function sets Cache-Control so the
 * CDN helps, but the browser cache does not cover a POST — this does.
 *
 * A RETRY ON THE ONE ERROR WORTH RETRYING. Both providers rate-limit, and a
 * rate-limit arriving in the middle of a run the trader has been waiting on is the
 * worst possible moment to give up. The function marks those responses `retryable`;
 * nothing else here is retried, because retrying "that instrument does not exist"
 * just makes the trader wait longer for the same answer.
 */

import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import type { Candle, CandlesResponse } from "@/lib/marketData/types";
import type { Timeframe } from "@/lib/types";
import { PRICE_REQUEST_TIMEOUT_MS } from "@/lib/backtest/runControl";

export interface CandlesRequest {
  /** Trader notation — "EUR/USD", "XAU/USD", "US100". The function translates it. */
  instrument: string;
  timeframe: Timeframe;
  from: string;
  to: string;
}

/**
 * How many series to keep.
 *
 * Each entry can be a few megabytes as parsed objects, so this is a memory budget
 * rather than a hit-rate tuning knob. Eight covers the realistic pattern — a trader
 * comparing a handful of instruments and timeframes in one sitting — and the oldest
 * is dropped rather than kept forever, because a long session would otherwise grow
 * until the tab is killed.
 */
const CACHE_LIMIT = 8;

const cache = new Map<string, CandlesResponse>();

const keyOf = (request: CandlesRequest) =>
  `${request.instrument}|${request.timeframe}|${request.from}|${request.to}`;

/** In-flight requests, so two callers asking at once share one fetch. */
const inflight = new Map<string, Promise<CandlesResponse>>();

const RETRY_DELAYS_MS = [1_200, 3_000];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The error body from a non-2xx Edge Function response.
 *
 * Same problem as brokerService: supabase-js reports `FunctionsHttpError` with the
 * message "Edge Function returned a non-2xx status code" and puts the real sentence
 * in `error.context`, unread.
 */
async function messageFrom(error: unknown): Promise<string> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    try {
      const body = (await context.clone().json()) as { error?: unknown };
      if (typeof body.error === "string" && body.error) return body.error;
    } catch {
      // Not JSON — fall through.
    }
  }
  return error instanceof Error && error.message ? error.message : "Could not load price history.";
}

async function fetchOnce(request: CandlesRequest): Promise<CandlesResponse> {
  const { data, error } = await getSupabase().functions.invoke<
    CandlesResponse | { error: string; retryable?: boolean }
  >("market-data", { body: request, timeout: PRICE_REQUEST_TIMEOUT_MS });

  if (error) throw new Error(await messageFrom(error));

  // A 202 is a success status as far as supabase-js is concerned, so the retryable
  // case arrives here rather than in `error`.
  if (data && "error" in data && typeof data.error === "string") {
    const failure = new Error(data.error) as Error & { retryable?: boolean };
    failure.retryable = data.retryable === true;
    throw failure;
  }
  if (!data || !Array.isArray((data as CandlesResponse).candles)) {
    throw new Error("The price data service returned something unreadable.");
  }
  return data as CandlesResponse;
}

function remember(key: string, value: CandlesResponse) {
  if (cache.size >= CACHE_LIMIT) {
    // Map preserves insertion order, so the first key is the oldest.
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

export const marketDataService = {
  /**
   * OHLCV bars for a window, oldest first.
   *
   * @throws with a sentence written for a trader — an unknown instrument, a window
   *   the provider cannot reach, or a rate limit that survived both retries.
   */
  async candles(request: CandlesRequest): Promise<CandlesResponse> {
    if (!isSupabaseConfigured) {
      throw new Error(
        "Backtesting needs Supabase configured — price history is fetched through an Edge Function.",
      );
    }

    const key = keyOf(request);
    const cached = cache.get(key);
    if (cached) return cached;

    const existing = inflight.get(key);
    if (existing) return existing;

    const attempt = (async () => {
      let lastError: Error | null = null;
      for (let tries = 0; tries <= RETRY_DELAYS_MS.length; tries += 1) {
        try {
          const response = await fetchOnce(request);
          remember(key, response);
          return response;
        } catch (error) {
          lastError = error as Error;
          const retryable = (error as { retryable?: boolean }).retryable === true;
          if (!retryable || tries === RETRY_DELAYS_MS.length) break;
          await sleep(RETRY_DELAYS_MS[tries]!);
        }
      }
      throw lastError ?? new Error("Could not load price history.");
    })().finally(() => inflight.delete(key));

    inflight.set(key, attempt);
    return attempt;
  },

  /** Just the bars, for callers that do not need the provenance fields. */
  async bars(request: CandlesRequest): Promise<Candle[]> {
    return (await marketDataService.candles(request)).candles;
  },

  /**
   * Drop everything held.
   *
   * Called on sign-out. The bars themselves are public market data and reveal
   * nothing about the trader, but leaving a few megabytes attached to a session that
   * has ended is untidy, and the next account to sign in on this device should start
   * from a clean slate.
   */
  clearCache() {
    cache.clear();
  },
};
