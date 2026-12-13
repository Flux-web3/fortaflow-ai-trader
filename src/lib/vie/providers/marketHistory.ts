/**
 * Market History (getmarkethistory.com) adapter: normalisation and coverage only.
 *
 * LIVE INGESTION IS NOT ENABLED. There is no fetch port in this build and no API key, and
 * the provider's exact bars payload has not been observed live. Field names below
 * (`time`, `open`, `high`, `low`, `close`, `volume`, `vwap`, `trade_count`) follow the
 * public coverage documentation and the provider's emails of 22–23 Nov 2026; they must be
 * re-verified against a real response before a fetch port is added.
 *
 * Dataset semantics (provider statements, 22–23 Nov 2026):
 *   crypto/spot, crypto/perps — exchange trade bars; volume in coins (base); trade_count = trades
 *   fx/global                 — BID quotes; volume = quoted size; trade_count = quote updates
 *   fx/crosses                — BID quotes; volume = quoted size; trade_count always 0 (not provided)
 *   fx/history                — BID quotes; volume 0 (not provided); trade_count = quote updates
 * "Not provided" becomes null, never 0. Rights: P3A–P3C cover the three crypto scopes for
 * personal use; FX (P3D) is pending review, so FX ingestion is denied by the registry.
 */
import type { MappingResult, Rejected } from "../adapters/binance";
import { decimal, type Decimal, decimalOrNull } from "../decimal";
import {
  candleViolations,
  type CandleEvent,
  type PriceSide,
  type VolumeSemantics,
} from "../events";
import { defineFxInstrument, resolveProviderSymbol } from "../fx";
import { type CanonicalInstrument, defineInstrument, UnknownSymbol } from "../instrument";
import type { DatasetCoverage, ProviderAdapter } from "./contract";

export const MARKET_HISTORY_DATASETS = [
  "crypto/spot",
  "crypto/perps:binance",
  "crypto/perps:bybit",
  "fx/global",
  "fx/crosses",
  "fx/history",
] as const;
type Dataset = (typeof MARKET_HISTORY_DATASETS)[number];

interface Semantics {
  priceSide: PriceSide;
  volume: VolumeSemantics;
  /** What trade_count means for this dataset, or null if it is never populated. */
  tradeCount: "trades" | "quote_updates" | null;
}

const SEMANTICS: Record<Dataset, Semantics> = {
  "crypto/spot": { priceSide: "trade", volume: "traded", tradeCount: "trades" },
  "crypto/perps:binance": { priceSide: "trade", volume: "traded", tradeCount: "trades" },
  "crypto/perps:bybit": { priceSide: "trade", volume: "traded", tradeCount: "trades" },
  "fx/global": { priceSide: "bid", volume: "quoted_size", tradeCount: "quote_updates" },
  "fx/crosses": { priceSide: "bid", volume: "quoted_size", tradeCount: null },
  "fx/history": { priceSide: "bid", volume: "none", tradeCount: "quote_updates" },
};

/** The 20 Spot pairs in the provider's 22 Nov proposal; perps are any USDT-margined symbol. */
const SPOT_BASES = [
  "BTC",
  "ETH",
  "BNB",
  "SOL",
  "XRP",
  "DOGE",
  "ADA",
  "TRX",
  "AVAX",
  "LINK",
  "DOT",
  "LTC",
  "BCH",
  "SHIB",
  "TON",
  "SUI",
  "PEPE",
  "NEAR",
  "UNI",
  "ATOM",
];

const isDataset = (d: string): d is Dataset =>
  (MARKET_HISTORY_DATASETS as readonly string[]).includes(d);

function cryptoInstrument(
  venue: "binance" | "bybit",
  product: "spot" | "linear_perpetual",
  symbol: string,
) {
  if (!/^[A-Z0-9]{2,15}USDT$/.test(symbol)) throw new UnknownSymbol(venue, product, symbol);
  const base = symbol.slice(0, -4);
  if (product === "spot" && !SPOT_BASES.includes(base))
    throw new UnknownSymbol(venue, product, symbol);
  return defineInstrument({
    venue,
    productType: product,
    venueInstrumentId: symbol,
    baseAsset: base,
    quoteAsset: "USDT",
    settlementAsset: "USDT",
    contractMultiplier: product === "spot" ? null : decimal("1"),
    quantityUnit: "base",
    priceDecimals: 8,
    quantityDecimals: 8,
    tickSize: decimal("0.00000001"),
    minQuantity: decimal("0.00000001"),
    symbolMapVersion: "market-history-v1",
    metadataVersion: "market-history-coverage-2026-11-22",
    effectiveFrom: "2017-08-17T00:00:00Z",
  });
}

function timeMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 1e11) return raw;
  if (
    typeof raw === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$/.test(raw)
  ) {
    const t = Date.parse(raw);
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

/** Strings or finite numbers → exact decimal strings (numbers via their shortest repr). */
function dec(raw: unknown): Decimal | null {
  if (typeof raw === "number" && Number.isFinite(raw)) return decimalOrNull(String(raw));
  return decimalOrNull(raw);
}

export const marketHistoryAdapter: ProviderAdapter = {
  id: "market_history",
  datasets: MARKET_HISTORY_DATASETS,

  channelFor(dataset) {
    if (!isDataset(dataset)) throw new Error(`Unknown Market History dataset ${dataset}`);
    const [family, feed] = dataset.split(":");
    if (family === "crypto/spot") return "market-history:crypto/spot:binance:bars";
    if (family === "crypto/perps") return `market-history:crypto/perps:${feed}:bars`;
    return `market-history:${family}:bars`;
  },

  instrumentFor(dataset, providerSymbol) {
    if (!isDataset(dataset)) throw new Error(`Unknown Market History dataset ${dataset}`);
    if (dataset === "crypto/spot") return cryptoInstrument("binance", "spot", providerSymbol);
    if (dataset === "crypto/perps:binance")
      return cryptoInstrument("binance", "linear_perpetual", providerSymbol);
    if (dataset === "crypto/perps:bybit")
      return cryptoInstrument("bybit", "linear_perpetual", providerSymbol);
    if (dataset === "fx/global")
      return defineFxInstrument(resolveProviderSymbol("market_history", providerSymbol));
    // Crosses / history: the full symbol list lives at /api/v1/symbols and has not been
    // fetched, so only a canonical six-letter pair is accepted — still validated as a pair.
    return defineFxInstrument(providerSymbol);
  },

  parseBars(dataset, instrument, intervalMs, payload, ctx): MappingResult<CandleEvent> {
    if (!isDataset(dataset)) throw new Error(`Unknown Market History dataset ${dataset}`);
    const sem = SEMANTICS[dataset];
    const rows =
      payload && typeof payload === "object" && Array.isArray((payload as { bars?: unknown }).bars)
        ? (payload as { bars: unknown[] }).bars
        : null;
    if (!rows) throw new Error("Market History payload has no bars array");
    const events: CandleEvent[] = [];
    const rejected: Rejected[] = [];
    rows.forEach((raw, i) => {
      const line = i + 1;
      if (!raw || typeof raw !== "object")
        return rejected.push({ line, reason: "bar is not an object" });
      const r = raw as Record<string, unknown>;
      const openTimeMs = timeMs(r["time"]);
      const [o, h, l, c] = [dec(r["open"]), dec(r["high"]), dec(r["low"]), dec(r["close"])];
      if (openTimeMs === null)
        return rejected.push({ line, reason: "time is not UTC ISO-8601 or epoch ms" });
      if (!o || !h || !l || !c) return rejected.push({ line, reason: "price is not a decimal" });
      const volume = r["volume"] === undefined || r["volume"] === null ? null : dec(r["volume"]);
      const count =
        r["trade_count"] === undefined || r["trade_count"] === null ? null : dec(r["trade_count"]);
      // The provider's documented zeros mean "not provided", so they become null.
      const vol = sem.volume === "none" ? null : volume;
      const ticks = sem.tradeCount === "quote_updates" ? count : null;
      const sourceTimeMs = openTimeMs + intervalMs;
      events.push({
        kind: "candle",
        instrumentId: instrument.id,
        intervalMs,
        openTimeMs,
        sourceTimeMs,
        receiveTimeMs: ctx.receiveTimeMs,
        final: sourceTimeMs <= ctx.receiveTimeMs,
        sequence: null,
        quality: candleViolations({ open: o, high: h, low: l, close: c }).length ? "invalid" : "ok",
        provenance: {
          provider: "market_history",
          venue: instrument.venue,
          channel: marketHistoryAdapter.channelFor(dataset, instrument),
          sourceSchemaVersion: "market-history-bars-assumed-v1",
          sourceEventId: String(openTimeMs),
          rawRef: null,
          entitlementId: ctx.entitlementId,
        },
        open: o,
        high: h,
        low: l,
        close: c,
        priceSide: sem.priceSide,
        volumeSemantics: sem.volume,
        baseVolume: sem.volume === "traded" ? vol : null,
        quoteVolume: sem.volume === "quoted_size" ? vol : null,
        tickVolume: ticks,
        takerBuyBase: null,
        takerBuyQuote: null,
      });
      return undefined;
    });
    return { events, rejected };
  },

  coverage(): DatasetCoverage[] {
    const base = {
      providerId: "market_history",
      sourceTimezone: "UTC" as const,
      timestampPrecision: "s" as const,
      coverageSource: "provider_statement" as const,
      retrievedAt: "2026-11-24T00:12:31Z",
      latestMs: null,
      providerSymbol: null,
      instrumentId: null,
    };
    return [
      {
        ...base,
        dataset: "crypto/spot",
        earliestMs: Date.UTC(2017, 7, 17),
        granularitiesMs: [1_000],
        priceSide: "trade",
        volumeSemantics: "traded",
        licenceClass: "P3A-market-history-binance-spot",
        notes: [
          "20 Binance USDT pairs; later listings start at listing",
          "provider 24 Nov: 17 pairs full at 5 years, 19 at 2.5 years (SUI, PEPE, TON listed later)",
        ],
      },
      {
        ...base,
        dataset: "crypto/perps:binance",
        earliestMs: Date.UTC(2019, 9, 1),
        granularitiesMs: [60_000],
        priceSide: "trade",
        volumeSemantics: "traded",
        licenceClass: "P3B-market-history-binance-linear",
        notes: [
          "every USD-M perpetual incl. delisted",
          "provider 24 Nov: 1-minute bars; each contract from its listing date",
        ],
      },
      {
        ...base,
        dataset: "crypto/perps:bybit",
        earliestMs: null,
        granularitiesMs: [1_000],
        priceSide: "trade",
        volumeSemantics: "traded",
        licenceClass: "P3C-market-history-bybit-linear",
        notes: ["second feed; earliest date not stated"],
      },
      {
        ...base,
        dataset: "fx/global",
        earliestMs: Date.UTC(2016, 0, 3),
        granularitiesMs: [1_000],
        priceSide: "bid",
        volumeSemantics: "quoted_size",
        licenceClass: "P3D-market-history-fx (pending_review)",
        notes: ["10 majors, bid only"],
      },
      {
        ...base,
        dataset: "fx/crosses",
        earliestMs: null,
        granularitiesMs: [60_000],
        priceSide: "bid",
        volumeSemantics: "quoted_size",
        licenceClass: "P3D-market-history-fx (pending_review)",
        notes: [
          "164 crosses; 33 full at 10 and 5 years, 93 at 2.5 years (provider 24 Nov); most others start late 2023–Sep 2024",
          "per-instrument first dates: /api/v1/symbols field first_timestamp (not fetched; no port)",
        ],
      },
      {
        ...base,
        dataset: "fx/history",
        earliestMs: Date.UTC(2000, 0, 1),
        granularitiesMs: [1_000],
        priceSide: "bid",
        volumeSemantics: "none",
        licenceClass: "P3D-market-history-fx (pending_review)",
        notes: ["earliest is per pair (majors from 2000, most indices/exotics from 2010)"],
      },
    ];
  },
};
