/**
 * Binance instrument metadata → `Instrument`, and the symbol table that every other
 * mapper in this provider consults.
 *
 * WHY THE TABLE EXISTS
 * `ETHUSDT` cannot be split into base and quote by looking at it. The four-character
 * suffix rule breaks on `USDTUSD`, `BTCUSDC` and `1000PEPEUSDT`, and Binance's own
 * dated futures put the expiry in the symbol (`BTCUSDT_260925`) while COIN-M puts
 * the word `PERP` there (`BTCUSD_PERP`). All three exchangeInfo payloads publish
 * `baseAsset` and `quoteAsset` explicitly, so the split is looked up rather than
 * guessed, and `parse()` falls back to a heuristic only for a symbol that appears in
 * a fill but no longer appears in the instrument list — a delisted market, where a
 * best guess beats a hole in the history.
 *
 * THE THREE PAYLOADS ARE NOT THE SAME SHAPE, which is the whole reason this file is
 * per-segment rather than generic:
 *   spot   `status`, no `pricePrecision` worth using — precision lives in the
 *          PRICE_FILTER `tickSize` (BTCUSDT quotes to 2dp while `quotePrecision` says 8)
 *   USD-M  `status`, `pricePrecision`/`quantityPrecision` given directly, no contract size
 *   COIN-M `contractStatus` instead of `status`, and a real `contractSize` (100 USD
 *          on BTCUSD_PERP) with `quantityPrecision: 0` because you trade whole contracts
 * Reading `status` off a COIN-M symbol yields `undefined`, and treating that as
 * "not trading" would hide every inverse contract from the trader.
 */

import type { Instrument, InstrumentKind, IsoInstant, SymbolParts } from "../../core/types.ts";

/** Which of Binance's three REST surfaces a symbol came from. */
export type BinanceSegment = "spot" | "usdm" | "coinm";

/**
 * The far-future sentinel Binance puts in `deliveryDate` for a perpetual:
 * 4133404800000 is 2100-12-31. Anything at or past this is not an expiry, and
 * copying it onto `SymbolParts.expiry` would render "expires in 74 years" on every
 * perp card.
 */
export const PERPETUAL_DELIVERY_SENTINEL_MS = 4_133_404_800_000;

/** A symbol row as any of the three exchangeInfo endpoints returns it. */
export interface BinanceSymbolRow {
  symbol: string;
  pair?: string;
  contractType?: string;
  deliveryDate?: number;
  onboardDate?: number;
  status?: string;
  contractStatus?: string;
  baseAsset?: string;
  quoteAsset?: string;
  marginAsset?: string;
  pricePrecision?: number;
  quantityPrecision?: number;
  contractSize?: number;
  underlyingType?: string;
  filters?: { filterType?: string; tickSize?: string; stepSize?: string; minQty?: string }[];
  [key: string]: unknown;
}

const decimalsOf = (value: string | undefined): number | null => {
  if (!value) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  // `0.00100000` is three decimals, not eight: trailing zeros are padding, and a
  // quantity printed to eight places on a market that steps in thousandths reads as
  // a rounding bug to the trader.
  const trimmed = value.includes(".") ? value.replace(/0+$/, "") : value;
  const dot = trimmed.indexOf(".");
  return dot < 0 ? 0 : trimmed.length - dot - 1;
};

const filterValue = (
  row: BinanceSymbolRow,
  type: string,
  field: "tickSize" | "stepSize" | "minQty",
): string | undefined => {
  const found = (row.filters ?? []).find((filter) => filter.filterType === type);
  return found?.[field];
};

const iso = (epochMs: number): IsoInstant => new Date(epochMs).toISOString();

/**
 * `contractType` → our kind.
 *
 * `TRADIFI_PERPETUAL` is Binance's tokenised-equity and commodity perpetual —
 * `XAUUSDT`, `TSLAUSDT` — and it is still a perpetual swap in every way that matters
 * to a P&L calculation, so it maps to `perp` rather than to `metal` or `cfd`. The
 * underlying is preserved in `raw.underlyingType` for anyone who needs to group
 * differently, and `metal` stays reserved for a broker quoting spot gold.
 */
const kindOf = (row: BinanceSymbolRow, segment: BinanceSegment): InstrumentKind => {
  if (segment === "spot") return "spot";
  switch (row.contractType) {
    case "PERPETUAL":
    case "TRADIFI_PERPETUAL":
      return "perp";
    case "CURRENT_QUARTER":
    case "NEXT_QUARTER":
    case "CURRENT_MONTH":
    case "NEXT_MONTH":
      return "future";
    default:
      // A contract type we have not seen. `future` is the honest answer for a dated
      // delivery date and `perp` for the sentinel, and neither is a guess about the
      // asset class.
      return row.deliveryDate && row.deliveryDate < PERPETUAL_DELIVERY_SENTINEL_MS
        ? "future"
        : "perp";
  }
};

/**
 * `BASE/QUOTE` with a suffix that says what kind of contract it is.
 *
 * The settle asset is appended for inverse contracts only — `BTC/USD:PERP` on COIN-M
 * is settled in BTC and `BTC/USDT:PERP` on USD-M in USDT, and without the
 * distinction the two group together in the UI as one market when their P&L
 * behaviour is completely different.
 */
export function normalisedName(parts: Omit<SymbolParts, "normalised">): string {
  const pair = `${parts.base}/${parts.quote}`;
  const inverse = parts.settle && parts.settle !== parts.quote;
  const settle = inverse ? `-${parts.settle}` : "";
  switch (parts.kind) {
    case "perp":
      return `${pair}${settle}:PERP`;
    case "future":
      return parts.expiry
        ? `${pair}${settle}:FUT@${parts.expiry.slice(0, 10)}`
        : `${pair}${settle}:FUT`;
    default:
      return pair;
  }
}

/** One exchangeInfo row → `Instrument`, with the provider's row kept verbatim. */
export function toInstrument(row: BinanceSymbolRow, segment: BinanceSegment): Instrument {
  const kind = kindOf(row, segment);
  const base = row.baseAsset ?? "";
  const quote = row.quoteAsset ?? "";
  // COIN-M settles in the coin it is named after, USD-M in the quote asset, spot in
  // nothing. `marginAsset` is Binance's own word for it on both futures surfaces.
  const settle = segment === "spot" ? undefined : (row.marginAsset ?? quote);
  const dated =
    typeof row.deliveryDate === "number" &&
    row.deliveryDate > 0 &&
    row.deliveryDate < PERPETUAL_DELIVERY_SENTINEL_MS;
  const parts: Omit<SymbolParts, "normalised"> = {
    base,
    quote,
    kind,
    ...(settle ? { settle } : {}),
    ...(dated ? { expiry: iso(row.deliveryDate as number) } : {}),
  };

  const status = segment === "coinm" ? row.contractStatus : row.status;
  return {
    ...parts,
    normalised: normalisedName(parts),
    providerSymbol: row.symbol,
    contractSize: typeof row.contractSize === "number" ? row.contractSize : null,
    pricePrecision:
      segment === "spot"
        ? decimalsOf(filterValue(row, "PRICE_FILTER", "tickSize"))
        : (row.pricePrecision ?? null),
    quantityPrecision:
      segment === "spot"
        ? decimalsOf(filterValue(row, "LOT_SIZE", "stepSize"))
        : (row.quantityPrecision ?? null),
    minQuantity: Number(filterValue(row, "LOT_SIZE", "minQty") ?? Number.NaN) || null,
    active: status === "TRADING",
    raw: row,
  };
}

/**
 * Quote assets tried, longest first, when a symbol is not in the instrument list.
 *
 * Ordered by length so `BTCUSDT` resolves against `USDT` before `USD` and
 * `ETHFDUSD` against `FDUSD` before `USD`. This list is the fallback and not the
 * design: it is consulted only for a market Binance no longer lists, because an
 * execution from 2023 naming a delisted pair still has to render.
 */
const FALLBACK_QUOTES = [
  "FDUSD",
  "USDT",
  "USDC",
  "TUSD",
  "BUSD",
  "TRY",
  "BRL",
  "EUR",
  "GBP",
  "AUD",
  "JPY",
  "ARS",
  "ZAR",
  "BIDR",
  "IDRT",
  "NGN",
  "RUB",
  "UAH",
  "PLN",
  "RON",
  "CZK",
  "USD",
  "BTC",
  "ETH",
  "BNB",
  "DAI",
  "XRP",
  "TRX",
  "DOGE",
  "SOL",
];

/** `260925` → `2026-09-25T00:00:00.000Z`. Binance dates its contracts YYMMDD. */
const expiryFromSuffix = (suffix: string): IsoInstant | undefined => {
  if (!/^\d{6}$/.test(suffix)) return undefined;
  const year = 2000 + Number(suffix.slice(0, 2));
  const month = Number(suffix.slice(2, 4));
  const day = Number(suffix.slice(4, 6));
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  return iso(Date.UTC(year, month - 1, day));
};

/**
 * A lookup over one or more exchangeInfo payloads.
 *
 * Built once per sync and passed to the mappers, because a page of five hundred
 * fills would otherwise re-scan the symbol array five hundred times — and because
 * the fills endpoint reports only `symbol`, so without this table an execution has
 * no base, no quote and no way to know it was a contract.
 *
 * KEYED BY SEGMENT AND SYMBOL, NOT BY SYMBOL
 * `BTCUSDT` is a spot pair on `api.binance.com` and a perpetual swap on
 * `fapi.binance.com`, and the two are different markets with the same name. A table
 * keyed on the symbol alone silently overwrites one with the other, after which
 * every spot fill on BTCUSDT is classified as a `perp` with a settle asset it does
 * not have. The caller always knows which endpoint a row came from, so the segment
 * is part of the key.
 */
export class BinanceSymbolTable {
  private readonly bySegmentSymbol = new Map<string, Instrument>();

  private static key = (segment: BinanceSegment, symbol: string): string => `${segment}:${symbol}`;

  add(rows: BinanceSymbolRow[], segment: BinanceSegment): this {
    for (const row of rows) {
      if (!row?.symbol) continue;
      this.bySegmentSymbol.set(
        BinanceSymbolTable.key(segment, row.symbol),
        toInstrument(row, segment),
      );
    }
    return this;
  }

  get(symbol: string, segment: BinanceSegment): Instrument | undefined {
    return this.bySegmentSymbol.get(BinanceSymbolTable.key(segment, symbol));
  }

  /** Every instrument, optionally narrowed to one segment for a per-account write. */
  instruments(segment?: BinanceSegment): Instrument[] {
    const all = [...this.bySegmentSymbol.entries()];
    const wanted = segment ? all.filter(([key]) => key.startsWith(`${segment}:`)) : all;
    return wanted.map(([, instrument]) => instrument);
  }

  get size(): number {
    return this.bySegmentSymbol.size;
  }

  /**
   * Split a symbol, from metadata when we have it and from its shape when we do not.
   *
   * The segment is required rather than defaulted precisely because of the collision
   * above: a caller that does not know which surface the row came from cannot get a
   * correct answer, and a default would hide that.
   */
  parse(symbol: string, segment: BinanceSegment): SymbolParts {
    const known = this.get(symbol, segment);
    if (known) {
      const { base, quote, kind, settle, expiry, normalised } = known;
      return {
        base,
        quote,
        kind,
        ...(settle ? { settle } : {}),
        ...(expiry ? { expiry } : {}),
        normalised,
      };
    }
    return parseSymbolShape(symbol, segment);
  }
}

/**
 * The last-resort parse, exported so it can be tested on the cases that break it.
 *
 * When even the quote asset cannot be identified the whole symbol becomes the base
 * and the quote is empty, and `normalised` falls back to the provider's own spelling.
 * That is deliberately visible rather than silently wrong: a card reading `1000RATS`
 * with no quote tells the trader we could not classify it, whereas `1000RA/TS` would
 * tell them something false.
 */
export function parseSymbolShape(symbol: string, segment: BinanceSegment): SymbolParts {
  const [head = symbol, suffix] = symbol.split("_");
  const expiry = suffix ? expiryFromSuffix(suffix) : undefined;
  const inverse = segment === "coinm";
  const kind: InstrumentKind =
    segment === "spot" ? "spot" : expiry ? "future" : suffix === "PERP" ? "perp" : "perp";

  const quote = FALLBACK_QUOTES.find(
    (candidate) => head.endsWith(candidate) && head.length > candidate.length,
  );
  const base = quote ? head.slice(0, head.length - quote.length) : head;
  const parts: Omit<SymbolParts, "normalised"> = {
    base,
    quote: quote ?? "",
    kind,
    ...(segment === "spot" ? {} : { settle: inverse ? base : (quote ?? "") }),
    ...(expiry ? { expiry } : {}),
  };
  return {
    ...parts,
    normalised: quote ? normalisedName(parts) : symbol,
  };
}
