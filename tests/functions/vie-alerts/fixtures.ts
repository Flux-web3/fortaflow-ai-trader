/**
 * LABELLED TEST FIXTURES (synthetic). Every observation built here has `synthetic: true`
 * and provider "test-fixture". The values are chosen to exercise the arithmetic and the
 * gates; they are not market data and must never be presented as such.
 *
 * The policy values below (minSamples, maxLagMs) are TEST values. The production minimum
 * sample rule and freshness limit are unapproved pre-production decisions (VIE spec) and
 * have no default anywhere in the code.
 */
import type {
  Market,
  Observation,
  SignalPolicy,
  UserRule,
} from "../../../supabase/functions/vie-alerts/core/types.ts";
import { DAY_MS, TIMEFRAMES } from "../../../supabase/functions/vie-alerts/core/types.ts";

export const T5 = TIMEFRAMES["5m"];
/** A fixed, aligned evaluation instant: 2026-03-02T12:00:00Z plus 30 s of lag. */
export const WINDOW = Date.UTC(2026, 2, 2, 11, 55);
export const NOW = WINDOW + T5 + 30_000;

export const TEST_POLICY: SignalPolicy = {
  minSamples: 100,
  slotPolicy: "all_windows",
  maxLagMs: 120_000,
  alertEntitlements: ["ent-test-alert"],
  allowSynthetic: true,
};

export const RULE: UserRule = {
  id: "11111111-1111-4111-8111-111111111111",
  userId: "22222222-2222-4222-8222-222222222222",
  version: 1,
  timeframe: "5m",
  minMultiple: 3,
  minVenues: 1,
  cooldownMinutes: 60,
  expiryMinutes: 30,
  quietStartMinute: null,
  quietEndMinute: null,
};

export function market(
  venues: string[] = ["binance"],
  productType = "spot",
  symbol = "BTCUSDT",
): Market {
  return {
    key: `${productType}:BTC/USDT`,
    productType,
    baseAsset: "BTC",
    quoteAsset: "USDT",
    instruments: venues.map((v) => ({
      instrumentId: `${v}:${productType}:${symbol}`,
      venue: v,
      venueSymbol: symbol,
    })),
  };
}

export function obs(
  venue: string,
  startMs: number,
  quoteTurnover: string | null,
  over: Partial<Observation> = {},
): Observation {
  const productType = over.productType ?? "spot";
  return {
    instrumentId: `${venue}:${productType}:BTCUSDT`,
    venue,
    productType,
    venueSymbol: "BTCUSDT",
    baseAsset: "BTC",
    quoteAsset: "USDT",
    timeframe: "5m",
    windowStartMs: startMs,
    windowEndMs: startMs + T5,
    quoteTurnover,
    quoteCurrency: "USDT",
    closePrice: "100",
    quality: "ok",
    complete: true,
    sourceTimeMs: startMs + T5,
    receiveTimeMs: startMs + T5 + 1_000,
    provider: "test-fixture",
    entitlementId: null,
    synthetic: true,
    ...over,
  };
}

/** A full seven days of 5m windows before `current`, every one at `value`. */
export function week(
  venue: string,
  value: string,
  current = WINDOW,
  over: Partial<Observation> = {},
): Observation[] {
  const out: Observation[] = [];
  for (let t = current - 7 * DAY_MS; t < current; t += T5) out.push(obs(venue, t, value, over));
  return out;
}
