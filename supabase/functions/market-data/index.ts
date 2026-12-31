/**
 * Historical OHLCV, for the backtest engine.
 *
 * WHY THIS IS A FUNCTION AND NOT A FETCH FROM THE BROWSER
 * Three reasons, in ascending order of how permanent they are:
 *
 *  1. Yahoo sends no CORS headers. A browser cannot call it at all, whatever the
 *     app would like to do.
 *  2. Paid providers need a key, and a key in the bundle is a key on Pastebin.
 *     Nothing here needs one yet — both current adapters are keyless — but the
 *     moment one does, this is already the place it goes.
 *  3. Candles are shared, not per-user. EUR/USD H1 for last March is the same
 *     bytes for every trader on the platform, which makes it cacheable in a way
 *     that a per-account request never is. See the Cache-Control note below.
 *
 * WHAT IT DOES NOT DO
 * It does not run the backtest. The engine is a pure module in src/lib/backtest/
 * that takes candles and returns a result, deliberately holding no reference to
 * Supabase, the DOM or this function — so it runs unchanged in the browser today
 * and inside a job worker when the queue the PRD asks for gets built. Splitting it
 * that way means the slow part (fetching two years of bars) is cached and shared,
 * and the part that will move (execution) has no wiring to unpick.
 */

import {
  type Candle,
  aggregate,
  cors,
  isTimeframe,
  json,
  MarketDataError,
  type Timeframe,
  TIMEFRAME_MINUTES,
} from "./shared.ts";
import { type ProviderId, resolveSymbol } from "./symbols.ts";
import * as binance from "./binance.ts";
import * as yahoo from "./yahoo.ts";
import { requestLog } from "../_shared/log.ts";

interface CandlesResponse {
  candles: Candle[];
  provider: ProviderId;
  ticker: string;
  sourceLabel: string;
  timeframe: Timeframe;
  /** What was actually served, which the clamp below can make narrower than asked. */
  from: string;
  to: string;
  /** Set when the window was narrowed, so the UI can say so on the result. */
  clampedFrom: string | null;
  notice: string | null;
}

const DAY_MS = 86_400_000;

/**
 * The furthest back a provider will serve this granularity.
 *
 * Binance has no ceiling worth modelling; Yahoo's are tight and differ per
 * interval. Asking past them returns a 422 rather than fewer bars, so the clamp
 * has to happen before the request, not after.
 */
function lookbackLimitDays(provider: ProviderId, timeframe: Timeframe): number {
  return provider === "yahoo" ? yahoo.maxLookbackDays(timeframe) : 36_500;
}

async function fetchCandles(
  provider: ProviderId,
  ticker: string,
  timeframe: Timeframe,
  from: Date,
  to: Date,
): Promise<Candle[]> {
  if (provider === "binance") return binance.candles(ticker, timeframe, from, to);

  // Yahoo has no H4 interval, so H4 is H1 rolled up. Requesting the finer
  // granularity and aggregating is the only way to serve it at all.
  const raw = await yahoo.candles(ticker, timeframe, from, to);
  const fetched = yahoo.fetchMinutes(timeframe);
  const wanted = TIMEFRAME_MINUTES[timeframe];
  return fetched === wanted ? raw : aggregate(raw, fetched, wanted);
}

async function handle(body: Record<string, unknown>): Promise<Response> {
  const instrument = typeof body["instrument"] === "string" ? body["instrument"].trim() : "";
  const timeframe = body["timeframe"];
  const fromRaw = typeof body["from"] === "string" ? body["from"] : "";
  const toRaw = typeof body["to"] === "string" ? body["to"] : "";

  if (!instrument) throw new MarketDataError("No instrument was given.");
  if (!isTimeframe(timeframe)) {
    throw new MarketDataError(`'${String(timeframe)}' is not a timeframe this app supports.`);
  }

  const to = toRaw ? new Date(toRaw) : new Date();
  const from = new Date(fromRaw);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
    throw new MarketDataError("The backtest period is not a valid pair of dates.");
  }
  if (from >= to) throw new MarketDataError("The backtest period ends before it starts.");

  const resolved = resolveSymbol(instrument);
  if (!resolved) {
    throw new MarketDataError(
      `No price source is configured for ${instrument}. Forex pairs, major indices, ` +
        `gold, silver and the larger crypto pairs are all supported — check the spelling, ` +
        `or use the notation your broker shows (for example EUR/USD or BTC/USD).`,
    );
  }

  /*
   * Clamp before requesting, anchored on now rather than on `to`.
   *
   * The provider's limit is "the last N days" counted from the moment of the
   * request — not from the end of the window asked for. Anchoring on `to` looks
   * equivalent and is not: a run ending last Friday would compute `to - 729d`,
   * which is several days older than `now - 729d`, and Yahoo rejects the whole
   * request with "the requested range must be within the last 730 days". Not
   * fewer bars — a 400, for a window the trader was entitled to. Every backtest
   * with a full-lookback H1 range and an end date in the past failed this way.
   *
   * The trader asked for something the provider cannot serve at this granularity,
   * and the honest answer is the shorter window plus a sentence explaining it —
   * not an error, and not silently pretending the full period was tested.
   */
  const limitDays = lookbackLimitDays(resolved.provider, timeframe);
  const earliest = new Date(Date.now() - limitDays * DAY_MS);
  const clamped = from < earliest;
  const effectiveFrom = clamped ? earliest : from;

  /*
   * The whole window predates what this granularity can reach, so there is
   * nothing to clamp to — narrowing it would leave `from` after `to`.
   *
   * Only reachable now that the anchor is `now`; when it was `to` the clamp could
   * never overtake the end of the window. Worth an explicit error rather than
   * letting the provider answer an inverted range: a coarser timeframe usually
   * does cover the period, so name it and let the trader choose.
   */
  if (effectiveFrom >= to) {
    throw new MarketDataError(
      `${resolved.sourceLabel} only serves ${timeframe} bars for the last ${limitDays} days, ` +
        `and the period requested ends before that window begins. Try a coarser timeframe — ` +
        `D1 reaches back decades — or move the period closer to today.`,
    );
  }

  const candles = await fetchCandles(
    resolved.provider,
    resolved.ticker,
    timeframe,
    effectiveFrom,
    to,
  );

  /*
   * Two different caveats, joined rather than one overwriting the other.
   *
   * The clamp is about the dates — the window served is shorter than the window
   * asked for. A resolver notice is about the instrument itself, where the closest
   * free series is not the thing the trader named. They are independent, and gold
   * over a two-year window trips both at once. Picking one would drop the other,
   * and the one dropped would be the substitution, which is the more serious of
   * the two to leave unsaid.
   */
  const windowNotice = clamped
    ? `${resolved.sourceLabel} only serves ${timeframe} bars for the last ${limitDays} days, ` +
      `so this run covers that window rather than the full period requested.`
    : null;
  const notices = [resolved.notice, windowNotice].filter(Boolean);

  const payload: CandlesResponse = {
    candles,
    provider: resolved.provider,
    ticker: resolved.ticker,
    sourceLabel: resolved.sourceLabel,
    timeframe,
    from: new Date(candles[0]?.[0] ?? effectiveFrom.getTime()).toISOString(),
    to: new Date(candles[candles.length - 1]?.[0] ?? to.getTime()).toISOString(),
    clampedFrom: clamped ? effectiveFrom.toISOString() : null,
    notice: notices.length > 0 ? notices.join(" ") : null,
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      // Historical bars for a closed period never change, so this is safe to cache
      // hard — and worth caching, because two years of H1 is the single slowest
      // thing in a backtest. Five minutes is short enough that the most recent bar
      // stays roughly current for a run against "today".
      "Cache-Control": "public, max-age=300",
    },
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  // No JWT check here on purpose. Supabase verifies the token at the gateway before
  // this code runs (verify_jwt stays at its default of on), and unlike the broker
  // function there is nothing user-scoped to authorise past that: candles are
  // public market data, identical for every caller, and reading them reveals
  // nothing about the trader who asked.
  const log = requestLog("market-data");
  try {
    const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    const response = await handle(body);
    log.done("ok");
    return response;
  } catch (error) {
    const known = error instanceof MarketDataError;
    const message = known
      ? error.message
      : "Something went wrong loading price history. Try again shortly.";
    const retryable = known && error.retryable;
    if (known) log.done(retryable ? "retryable" : "refused", { reason: "known" });
    else log.unexpected(error);
    // 202 for retryable, matching the broker function, so the client can tell
    // "try again shortly" from "this will never work". The flag is repeated in the
    // body because supabase-js hands the caller a parsed body and not a status —
    // without it the client would have to pattern-match the sentence to decide
    // whether retrying is worth it.
    return json({ error: message, retryable }, retryable ? 202 : 400);
  }
});
