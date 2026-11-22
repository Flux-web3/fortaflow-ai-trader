/**
 * Binance kline and aggregate-trade mapping into VIE v1 events (FFB-092 §6).
 *
 * TECHNICAL MAPPING ONLY. That a mapping is correct says nothing about the right to use the
 * data. Which source may feed it is decided by the entitlement registry (P1: Binance Vision
 * files, personal use; Binance REST is pending_review).
 *
 * Verified 22 Nov 2026 against developers.binance.com (spot REST/WS) and the official
 * binance-public-data README:
 *   - spot `/api/v3/klines` and USDⓈ-M `/fapi/v1/klines`: [0] open time, [1..4] OHLC,
 *     [5] base volume, [6] close time, [7] quote volume, [8] trades, [9] taker-buy base,
 *     [10] taker-buy quote, [11] ignore.
 *   - COIN-M `/dapi/v1/klines`: [5] volume in contracts, [7] BASE asset volume, [9] taker-buy
 *     volume (contracts), [10] taker-buy base. Column 7 is NOT quote volume there.
 *   - aggTrade `m` = "was the buyer the maker?"; true means the seller was the aggressor.
 *   - Binance Vision SPOT files from 2025-01-01 carry microsecond timestamps; futures stay ms.
 */
import { decimal, type Decimal, decimalOrNull, isDecimal } from "../decimal";
import { candleViolations, type Aggressor, type CandleEvent, type TradeEvent } from "../events";
import { type CanonicalInstrument, type ProductType, quoteNotional } from "../instrument";
import type { DataQuality } from "../quality";

export type BinanceProduct = "spot" | "usdm" | "coinm";

interface KlineLayout {
  baseVolume: number | null;
  quoteVolume: number | null;
  takerBuyBase: number | null;
  takerBuyQuote: number | null;
}

/** Product-scoped column meanings; never shared across endpoints by assumption. */
export const KLINE_LAYOUT: Record<BinanceProduct, KlineLayout> = {
  spot: { baseVolume: 5, quoteVolume: 7, takerBuyBase: 9, takerBuyQuote: 10 },
  usdm: { baseVolume: 5, quoteVolume: 7, takerBuyBase: 9, takerBuyQuote: 10 },
  coinm: { baseVolume: 7, quoteVolume: null, takerBuyBase: 10, takerBuyQuote: null },
};

const EXPECTED_PRODUCT_TYPE: Record<BinanceProduct, ProductType> = {
  spot: "spot",
  usdm: "linear_perpetual",
  coinm: "inverse_perpetual",
};

/** Milliseconds ~1.7e12 today; microseconds ~1.7e15. Seconds are refused, not guessed. */
export function normaliseTimestamp(raw: unknown): number | null {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n) || n <= 0) return null;
  if (n >= 1e14) return Math.floor(n / 1000);
  if (n >= 1e11) return n;
  return null;
}

export interface MappingContext {
  instrument: CanonicalInstrument;
  product: BinanceProduct;
  /** "binance_vision" for user-supplied files, "binance_rest" for the API. */
  provider: string;
  channel: string;
  receiveTimeMs: number;
  entitlementId: string | null;
}

export interface Rejected {
  line: number;
  reason: string;
}

export interface MappingResult<T> {
  events: T[];
  rejected: Rejected[];
}

const provenance = (ctx: MappingContext, sourceEventId: string | null) => ({
  provider: ctx.provider,
  venue: ctx.instrument.venue,
  channel: ctx.channel,
  sourceSchemaVersion: `binance-${ctx.product}-v1`,
  sourceEventId,
  rawRef: null,
  entitlementId: ctx.entitlementId,
});

export function mapKline(
  row: readonly unknown[],
  intervalMs: number,
  ctx: MappingContext,
): CandleEvent | string {
  if (ctx.instrument.productType !== EXPECTED_PRODUCT_TYPE[ctx.product]) {
    return `product layout ${ctx.product} does not match instrument type ${ctx.instrument.productType}`;
  }
  if (row.length < 11) return `expected at least 11 columns, got ${row.length}`;
  const openTimeMs = normaliseTimestamp(row[0]);
  const closeTimeMs = normaliseTimestamp(row[6]);
  if (openTimeMs === null || closeTimeMs === null) return "timestamp is not ms or µs";
  if (closeTimeMs !== openTimeMs + intervalMs - 1) {
    return `close time ${closeTimeMs} does not end a ${intervalMs} ms bar opened ${openTimeMs}`;
  }
  const [o, h, l, c] = [row[1], row[2], row[3], row[4]];
  if (!isDecimal(o) || !isDecimal(h) || !isDecimal(l) || !isDecimal(c)) return "price not decimal";
  const layout = KLINE_LAYOUT[ctx.product];
  const pick = (i: number | null): Decimal | null => (i === null ? null : decimalOrNull(row[i]));
  const prices = { open: o, high: h, low: l, close: c };
  let quality: DataQuality = candleViolations(prices).length ? "invalid" : "ok";
  if (ctx.instrument.status === "unsupported") quality = "unsupported";
  const sourceTimeMs = openTimeMs + intervalMs;
  return {
    kind: "candle",
    instrumentId: ctx.instrument.id,
    intervalMs,
    openTimeMs,
    sourceTimeMs,
    receiveTimeMs: ctx.receiveTimeMs,
    final: sourceTimeMs <= ctx.receiveTimeMs,
    sequence: null,
    quality,
    provenance: provenance(ctx, String(openTimeMs)),
    ...prices,
    volumeSemantics: "traded",
    baseVolume: pick(layout.baseVolume),
    quoteVolume: pick(layout.quoteVolume),
    takerBuyBase: pick(layout.takerBuyBase),
    takerBuyQuote: pick(layout.takerBuyQuote),
  };
}

function parseBool(v: unknown): boolean | null {
  if (v === true || v === "true" || v === "True") return true;
  if (v === false || v === "false" || v === "False") return false;
  return null;
}

/** `m` (buyer is maker) → aggressor. Unknown or malformed stays "unknown". */
export function aggressorFromBuyerIsMaker(v: unknown): Aggressor {
  const b = parseBool(v);
  return b === null ? "unknown" : b ? "sell" : "buy";
}

/** One aggregate trade: a Vision CSV row (array) or a REST/WS object ({a,p,q,f,l,T,m}). */
export function mapAggTrade(
  raw: readonly unknown[] | Record<string, unknown>,
  ctx: MappingContext,
): TradeEvent | string {
  const isRow = Array.isArray(raw);
  const r = raw as Record<string, unknown>;
  const id = isRow ? (raw as readonly unknown[])[0] : r["a"];
  const price = isRow ? (raw as readonly unknown[])[1] : r["p"];
  const qty = isRow ? (raw as readonly unknown[])[2] : r["q"];
  const ts = isRow ? (raw as readonly unknown[])[5] : r["T"];
  const m = isRow ? (raw as readonly unknown[])[6] : r["m"];
  if (!isDecimal(price) || !isDecimal(qty)) return "price or quantity not decimal";
  const sourceTimeMs = normaliseTimestamp(ts);
  if (sourceTimeMs === null) return "timestamp is not ms or µs";
  const supported = ctx.instrument.status === "supported";
  const notional = supported ? quoteNotional(ctx.instrument, price, qty) : null;
  const rawM = typeof m === "boolean" || typeof m === "string" ? m : null;
  return {
    kind: "aggregate_trade",
    instrumentId: ctx.instrument.id,
    sourceTimeMs,
    receiveTimeMs: ctx.receiveTimeMs,
    sequence:
      id === undefined ? null : { value: String(id), scope: `${ctx.instrument.id}:aggTrade` },
    quality: supported ? "ok" : "unsupported",
    provenance: provenance(ctx, id === undefined ? null : String(id)),
    price: decimal(price),
    quantity: decimal(qty),
    quantityUnit: ctx.instrument.quantityUnit,
    quoteNotional: notional,
    aggressor: aggressorFromBuyerIsMaker(m),
    rawAggressorField: { name: "m", value: rawM },
  };
}

/** Bounds memory for a single file: a month of 1s klines is ~2.7M rows, so 3M is the ceiling. */
export const MAX_CSV_ROWS = 3_000_000;

/** Splits a Binance Vision CSV, skipping the header row that futures files carry. */
export function csvRows(text: string): string[][] {
  const out: string[][] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cells = trimmed.split(",");
    if (out.length === 0 && !/^\d/.test(cells[0] ?? "")) continue;
    out.push(cells);
    if (out.length > MAX_CSV_ROWS) throw new Error(`CSV exceeds ${MAX_CSV_ROWS} rows`);
  }
  return out;
}

export function mapKlineCsv(
  text: string,
  intervalMs: number,
  ctx: MappingContext,
): MappingResult<CandleEvent> {
  const events: CandleEvent[] = [];
  const rejected: Rejected[] = [];
  csvRows(text).forEach((row, i) => {
    const e = mapKline(row, intervalMs, ctx);
    if (typeof e === "string") rejected.push({ line: i + 1, reason: e });
    else events.push(e);
  });
  return { events, rejected };
}

export function mapAggTradeCsv(text: string, ctx: MappingContext): MappingResult<TradeEvent> {
  const events: TradeEvent[] = [];
  const rejected: Rejected[] = [];
  csvRows(text).forEach((row, i) => {
    const e = mapAggTrade(row, ctx);
    if (typeof e === "string") rejected.push({ line: i + 1, reason: e });
    else events.push(e);
  });
  return { events, rejected };
}
