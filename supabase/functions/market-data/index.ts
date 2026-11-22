/**
 * Historical OHLCV, for the backtest engine.
 *
 * WHY THIS IS A FUNCTION AND NOT A FETCH FROM THE BROWSER
 * Three reasons, in ascending order of how permanent they are:
 *
 *  1. Provider rights are enforced server-side. Yahoo is hard-disabled until
 *     express written permission is obtained; there is no configuration override.
 *  2. Binance public REST is currently restricted to one FortaFlow Auth user ID.
 *     The caller is resolved from a verified Supabase JWT, never from request JSON.
 *  3. The source bars are public, but this endpoint is owner-scoped and responses
 *     must not enter a shared cache. The owner gate is containment, not a data licence.
 *
 * WHAT IT DOES NOT DO
 * It does not run the backtest. The engine is a pure module in src/lib/backtest/
 * that takes candles and returns a result, deliberately holding no reference to
 * Supabase, the DOM or this function — so it runs unchanged in the browser today
 * and inside a job worker when the queue the PRD asks for gets built. Splitting it
 * that way means the slow part (fetching two years of bars) is cached and shared,
 * and the part that will move (execution) has no wiring to unpick.
 */

import { withCors } from "../_shared/cors.ts";
import { isOwnerUser, isUuid, resolveSupabaseUserId } from "./auth.ts";
import { isMarketDataProviderEnabled } from "./policy.ts";
import {
  type Candle,
  isTimeframe,
  json,
  MarketDataError,
  type Timeframe,
} from "./shared.ts";
import { type ProviderId, resolveSymbol } from "./symbols.ts";
import * as binance from "./binance.ts";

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

const DAY_MS = 86_400_000;

/** Binance REST has no lookback ceiling worth modelling for this endpoint. */
function lookbackLimitDays(_timeframe: Timeframe): number {
  return 36_500;
}

async function fetchCandles(
  ticker: string,
  timeframe: Timeframe,
  from: Date,
  to: Date,
): Promise<Candle[]> {
  return binance.candles(ticker, timeframe, from, to);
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
      `No price source is configured for ${instrument}. Check the symbol spelling or use the notation your broker shows.`,
    );
  }
  if (!isMarketDataProviderEnabled(resolved.provider)) {
    throw new MarketDataError(`No licensed price source is configured for ${instrument}.`);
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
  const limitDays = lookbackLimitDays(timeframe);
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

  const candles = await fetchCandles(resolved.ticker, timeframe, effectiveFrom, to);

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
      "Content-Type": "application/json",
      // Owner-scoped responses must never be shared or stored by an intermediary.
      "Cache-Control": "private, no-store",
    },
  });
}

Deno.serve(
  withCors(
    async (request) => {
      if (request.method !== "POST") return json({ error: "Use POST." }, 405);

      // verify_jwt=true is also enforced at the gateway. Resolve the token to a
      // Supabase Auth user and require the configured owner UID; never trust body IDs.
      const ownerUserId = Deno.env.get("MARKET_DATA_OWNER_USER_ID");
      if (!isUuid(ownerUserId)) {
        return json({ error: "Owner-only market-data access is not configured." }, 503);
      }
      const auth = await resolveSupabaseUserId(
        request,
        {
          supabaseUrl: Deno.env.get("SUPABASE_URL"),
          anonKey: Deno.env.get("SUPABASE_ANON_KEY"),
        },
      );
      if (auth.kind === "unauthenticated") return json({ error: "Authentication required." }, 401);
      if (auth.kind === "unavailable") return json({ error: "Authentication service unavailable." }, 503);
      if (!isOwnerUser(auth.userId, ownerUserId)) {
        return json({ error: "Market data is restricted to the FortaFlow owner account." }, 403);
      }
      try {
        const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
        return await handle(body);
      } catch (error) {
        const known = error instanceof MarketDataError;
        const message = known
          ? error.message
          : `Something went wrong loading price history: ${(error as Error).message}`;
        const retryable = known && error.retryable;
        // 202 for retryable, matching the broker function, so the client can tell
        // "try again shortly" from "this will never work". The flag is repeated in the
        // body because supabase-js hands the caller a parsed body and not a status —
        // without it the client would have to pattern-match the sentence to decide
        // whether retrying is worth it.
        return json({ error: message, retryable }, retryable ? 202 : 400);
      }
    },
    { methods: "POST, OPTIONS", allowedOrigins: () => Deno.env.get("ALLOWED_ORIGINS") },
  ),
);
