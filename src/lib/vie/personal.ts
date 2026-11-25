/**
 * Personal profile: run a backtest on a Binance Vision kline file the owner downloaded.
 *
 * LOCAL ONLY. This reads text the caller already holds. It makes no network request, writes
 * nothing, and is not wired into any route or Edge Function. The P1 entitlement grants
 * exactly this: the named owner, the personal profile, the local environment (Binance Vision
 * Dataset Terms §4.1, "algorithmic historical backtesting for purely personal non-production
 * research"). The local profile uses a fixed local scope label, not a verified account identity. It is not an authentication boundary; hosted callers must derive identity from a verified Supabase session.
 */
import type { BacktestRunResult, StrategyRules } from "../backtest/engine";
import { replayRules } from "../backtest/replay";
import { mapKlineCsv } from "./adapters/binance";
import { type BridgeResult, toEngineCandles } from "./bridge";
import { decimal } from "./decimal";
import { requireEntitlement } from "./entitlements";
import { defineInstrument } from "./instrument";
import { defaultRegistry } from "./registry";

export const LOCAL_OWNER_SCOPE_ID = "local-owner";

export const INTERVAL_MS: Record<string, number> = {
  "1m": 60_000,
  "5m": 300_000,
  "15m": 900_000,
  "30m": 1_800_000,
  "1h": 3_600_000,
  "4h": 14_400_000,
  "1d": 86_400_000,
};

export interface PersonalVisionBacktest {
  ownerUserId: string;
  /** The requesting user; must equal the owner. */
  userId: string;
  csvText: string;
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
  interval: keyof typeof INTERVAL_MS | string;
  strategy: StrategyRules;
  initialCapital: number;
  riskPerTradePct: number;
  now?: Date;
}

export interface PersonalVisionResult {
  bridge: BridgeResult;
  rejectedRows: number;
  result: BacktestRunResult;
}

export function runPersonalVisionBacktest(o: PersonalVisionBacktest): PersonalVisionResult {
  const intervalMs = INTERVAL_MS[o.interval];
  if (intervalMs === undefined) throw new Error(`Unsupported interval ${o.interval}`);
  const at = o.now ?? new Date();
  const registry = defaultRegistry({ ownerUserId: o.ownerUserId });
  const base = {
    provider: "binance_vision",
    dataset: "klines",
    profile: "personal" as const,
    environment: "local" as const,
    venue: "binance" as const,
    productType: "spot" as const,
    channel: "binance-vision:spot:klines",
    userId: o.userId,
    at,
  };
  // Entitlement is checked before CSV parsing/mapping. The caller may already have read the local file.
  const ingest = requireEntitlement(registry, { ...base, operation: "ingest" });

  const instrument = defineInstrument({
    venue: "binance",
    productType: "spot",
    venueInstrumentId: o.symbol,
    baseAsset: o.baseAsset,
    quoteAsset: o.quoteAsset,
    settlementAsset: o.quoteAsset,
    contractMultiplier: null,
    quantityUnit: "base",
    priceDecimals: 8,
    quantityDecimals: 8,
    tickSize: decimal("0.00000001"),
    minQuantity: decimal("0.00000001"),
    symbolMapVersion: "personal-1",
    metadataVersion: "user-supplied",
    effectiveFrom: "2017-01-01T00:00:00Z",
  });
  const { events, rejected } = mapKlineCsv(o.csvText, intervalMs, {
    instrument,
    product: "spot",
    provider: "binance_vision",
    channel: "binance-vision:spot:klines",
    receiveTimeMs: at.getTime(),
    entitlementId: ingest.entitlementId,
  });
  const bridge = toEngineCandles(events, {
    registry,
    dataset: "klines",
    profile: "personal",
    environment: "local",
    userId: o.userId,
    at,
  });
  const first = bridge.candles[0];
  const last = bridge.candles[bridge.candles.length - 1];
  const result = replayRules({
    rules: o.strategy,
    executionMs: intervalMs,
    productType: "spot",
    candles: bridge.candles,
    instrument: o.symbol,
    initialCapital: o.initialCapital,
    riskPerTradePct: o.riskPerTradePct,
    periodStart: new Date(first?.[0] ?? at.getTime()).toISOString(),
    periodEnd: new Date((last?.[0] ?? at.getTime()) + intervalMs).toISOString(),
  });
  return { bridge, rejectedRows: rejected.length, result };
}
