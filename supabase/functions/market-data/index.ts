/**
 * Historical OHLCV, for the backtest engine.
 *
 * WHY THIS IS A FUNCTION AND NOT A FETCH FROM THE BROWSER
 * Because the provider's terms are kept here, where a browser cannot get around them. Only the owner's account is
 * answered (MARKET_DATA_OWNER_USER_ID, checked with Supabase Auth, never taken from the request), and nobody while
 * that is not set. Only Binance is asked. See policy.ts for the decisions behind both.
 *
 * WHAT IT DOES NOT DO
 * It does not run the backtest. The engine is a pure module in src/lib/backtest/
 * that takes candles and returns a result, deliberately holding no reference to
 * Supabase, the DOM or this function — so it runs unchanged in the browser today
 * and inside a job worker when the queue the PRD asks for gets built. Splitting it
 * that way means the part that will move (execution) has no wiring to unpick.
 */

import { isOwnerUser, isUuid, resolveSupabaseUserId } from "./auth.ts";
import { mayAsk } from "./policy.ts";
import { type Candle, cors, isTimeframe, json, MarketDataError, type Timeframe } from "./shared.ts";
import { resolveSymbol } from "./symbols.ts";
import * as binance from "./binance.ts";
import { requestLog } from "../_shared/log.ts";

interface CandlesResponse {
  candles: Candle[];
  provider: "binance";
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

  if (!mayAsk(resolved.provider)) {
    throw new MarketDataError(
      `No licensed price source is available for ${instrument}. You can import your own price file on the Data page.`,
    );
  }

  const candles = await binance.candles(resolved.ticker, timeframe, from, to);

  const payload: CandlesResponse = {
    candles,
    provider: resolved.provider,
    ticker: resolved.ticker,
    sourceLabel: resolved.sourceLabel,
    timeframe,
    from: new Date(candles[0]?.[0] ?? from.getTime()).toISOString(),
    to: new Date(candles[candles.length - 1]?.[0] ?? to.getTime()).toISOString(),
    clampedFrom: null,
    notice: resolved.notice ?? null,
  };

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: {
      ...cors,
      "Content-Type": "application/json",
      // One person's answer: never kept by anything in between.
      "Cache-Control": "private, no-store",
    },
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  const log = requestLog("market-data");
  const refuse = (error: string, status: number, reason: string) => {
    log.done("refused", { reason });
    return json({ error, retryable: false }, status);
  };
  const owner = Deno.env.get("MARKET_DATA_OWNER_USER_ID");
  if (!isUuid(owner))
    return refuse("Built-in price history is switched off.", 503, "not_configured");
  const caller = await resolveSupabaseUserId(request, {
    supabaseUrl: Deno.env.get("SUPABASE_URL"),
    anonKey: Deno.env.get("SUPABASE_ANON_KEY"),
  });
  if (caller.kind === "unauthenticated") return refuse("Sign in again.", 401, "unauthenticated");
  if (caller.kind === "unavailable")
    return refuse("Could not check your sign-in. Try again shortly.", 503, "auth_unavailable");
  if (!isOwnerUser(caller.userId, owner)) {
    return refuse(
      "Built-in price history is not available for your account. You can import your own price file on the Data page.",
      403,
      "not_owner",
    );
  }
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
