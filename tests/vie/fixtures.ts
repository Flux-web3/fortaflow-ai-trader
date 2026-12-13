/**
 * VIE test fixtures. Instrument metadata is synthetic but shaped like each venue's real
 * contract. The two Binance rows are the documentation examples published by Binance
 * (developers.binance.com and the binance-public-data README), not dataset files.
 */
import { decimal } from "../../src/lib/vie/decimal";
import { defineInstrument, type InstrumentInput } from "../../src/lib/vie/instrument";
import type { MappingContext } from "../../src/lib/vie/adapters/binance";

const base = {
  priceDecimals: 2,
  quantityDecimals: 6,
  tickSize: decimal("0.01"),
  minQuantity: decimal("0.000001"),
  symbolMapVersion: "test-1",
  metadataVersion: "test-2026-11-22",
  effectiveFrom: "2026-01-01T00:00:00Z",
} satisfies Partial<InstrumentInput>;

export const binanceSpot = defineInstrument({
  ...base,
  venue: "binance",
  productType: "spot",
  venueInstrumentId: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  settlementAsset: "USDT",
  contractMultiplier: null,
  quantityUnit: "base",
});

export const binanceUsdm = defineInstrument({
  ...base,
  venue: "binance",
  productType: "linear_perpetual",
  venueInstrumentId: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  settlementAsset: "USDT",
  contractMultiplier: decimal("1"),
  quantityUnit: "base",
});

export const bybitLinear = defineInstrument({
  ...base,
  venue: "bybit",
  productType: "linear_perpetual",
  venueInstrumentId: "BTCUSDT",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  settlementAsset: "USDT",
  contractMultiplier: decimal("1"),
  quantityUnit: "base",
});

export const okxContracts = defineInstrument({
  ...base,
  venue: "okx",
  productType: "linear_perpetual",
  venueInstrumentId: "BTC-USDT-SWAP",
  baseAsset: "BTC",
  quoteAsset: "USDT",
  settlementAsset: "USDT",
  contractMultiplier: decimal("0.01"),
  quantityUnit: "contracts",
});

export const binanceCoinm = defineInstrument({
  ...base,
  venue: "binance",
  productType: "inverse_perpetual",
  venueInstrumentId: "BTCUSD_PERP",
  baseAsset: "BTC",
  quoteAsset: "USD",
  settlementAsset: "BTC",
  contractMultiplier: decimal("100"),
  quantityUnit: "contracts",
});

export const ctx = (over: Partial<MappingContext> = {}): MappingContext => ({
  instrument: binanceSpot,
  product: "spot",
  provider: "binance_vision",
  channel: "binance-vision:spot:klines",
  receiveTimeMs: Date.UTC(2026, 10, 22),
  entitlementId: "P1-binance-vision-personal",
  ...over,
});

/** binance-public-data README, SPOT klines example (µs timestamps, 1h bar). */
export const README_SPOT_KLINE_US =
  "1735689600000000,4.15070000,4.15870000,4.15060000,4.15540000,539.23000000,1735693199999999,2240.39860900,13,401.82000000,1669.98121300,0";
/** developers.binance.com GET /api/v3/klines response example (ms timestamps, 1w bar). */
export const DOCS_REST_KLINE_MS: unknown[] = [
  1499040000000,
  "0.01634790",
  "0.80000000",
  "0.01575800",
  "0.01577100",
  "148976.11427815",
  1499644799999,
  "2434.19055334",
  308,
  "1756.87402397",
  "28.46694368",
  "0",
];
/** binance-public-data README, COIN-M klines example (1m bar). */
export const README_COINM_KLINE =
  "1591258320000,9640.7,9642.4,9640.6,9642.0,206,1591258379999,2.13660389,48,119,1.23424865,0";
/** binance-public-data README, SPOT aggTrades example. */
export const README_SPOT_AGGTRADE = "0,0.20000000,50.00000000,0,0,1735689600010866,False,True";

/** Widens a branded Decimal so `expect(...).toBe("literal")` type-checks; no runtime effect. */
export const raw = (value: unknown): unknown => value;
