/**
 * VIE v1 canonical events (FFB-092 §3). Pure types plus the candle invariants.
 */
import { compareDecimal, type Decimal, isPositive } from "./decimal";
import type { DataQuality } from "./quality";

export interface Provenance {
  /** A registered provider id ("binance_vision", "synthetic", …); never a closed vendor enum. */
  provider: string;
  venue: string;
  /** e.g. "binance-vision:spot:klines:1h". */
  channel: string;
  sourceSchemaVersion: string;
  sourceEventId: string | null;
  /** Pointer to a permitted raw payload, or null when retention is not licensed. */
  rawRef: string | null;
  /** The entitlement row this event was admitted under, or null if none applied. */
  entitlementId: string | null;
}

export interface EventBase {
  instrumentId: string;
  /** Source (exchange) time in ms. For a candle: the instant the bar is final. */
  sourceTimeMs: number;
  /** FortaFlow receive/ingest time in ms. Always kept independently of sourceTimeMs. */
  receiveTimeMs: number;
  sequence: { value: string; scope: string } | null;
  quality: DataQuality;
  provenance: Provenance;
}

export type Aggressor = "buy" | "sell" | "unknown";

export interface TradeEvent extends EventBase {
  kind: "trade" | "aggregate_trade";
  price: Decimal;
  quantity: Decimal;
  quantityUnit: "base" | "contracts";
  /** null unless the instrument's notional semantics are known. */
  quoteNotional: Decimal | null;
  aggressor: Aggressor;
  rawAggressorField: { name: string; value: string | boolean | null };
}

/**
 * What a candle's volume field measures. Each is a different quantity and none converts
 * into another: traded (base units changed hands), quoted_size (size available at the
 * quote, e.g. Dukascopy FX), tick_volume (count of price updates) or none (unavailable).
 */
export type VolumeSemantics = "traded" | "quoted_size" | "tick_volume" | "none";

/** Which price the OHLC describes. FX feeds are often bid-only; they are never relabelled. */
export type PriceSide = "trade" | "bid" | "ask" | "mid";

export interface CandleEvent extends EventBase {
  kind: "candle";
  intervalMs: number;
  openTimeMs: number;
  /** An unfinished bar is never used as a fact (and never reaches a backtest). */
  final: boolean;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volumeSemantics: VolumeSemantics;
  /** Absent means "trade" (exchange prints), the only side crypto venues publish as OHLCV. */
  priceSide?: PriceSide;
  /** Price-update count when volumeSemantics is tick_volume; null otherwise. Never a volume. */
  tickVolume?: Decimal | null;
  baseVolume: Decimal | null;
  /** null = missing, never 0. */
  quoteVolume: Decimal | null;
  takerBuyBase: Decimal | null;
  /** Never inferred from candles. */
  takerBuyQuote: Decimal | null;
}

export interface Level {
  price: Decimal;
  /** "0" in a delta removes the level. */
  quantity: Decimal;
}

export interface BookSnapshot extends EventBase {
  kind: "book_snapshot";
  bids: Level[];
  asks: Level[];
}

export interface BookDelta extends EventBase {
  kind: "book_delta";
  bids: Level[];
  asks: Level[];
}

export interface PerpObservation extends EventBase {
  kind: "funding" | "open_interest" | "mark_price" | "index_price" | "liquidation";
  value: Decimal;
  unit: string;
}

export type VieEvent = TradeEvent | CandleEvent | BookSnapshot | BookDelta | PerpObservation;

/**
 * Candle invariants: positive prices; high is the maximum; low is the minimum.
 * Returns the reasons a bar breaks them (empty when it is sound). Nothing is repaired.
 */
export function candleViolations(
  c: Pick<CandleEvent, "open" | "high" | "low" | "close">,
): string[] {
  const out: string[] = [];
  for (const [name, v] of [
    ["open", c.open],
    ["high", c.high],
    ["low", c.low],
    ["close", c.close],
  ] as const) {
    if (!isPositive(v)) out.push(`${name} is not positive`);
  }
  if (out.length) return out;
  for (const v of [c.open, c.close, c.low]) {
    if (compareDecimal(c.high, v) < 0) out.push("high is below another price");
  }
  for (const v of [c.open, c.close, c.high]) {
    if (compareDecimal(c.low, v) > 0) out.push("low is above another price");
  }
  return [...new Set(out)];
}
