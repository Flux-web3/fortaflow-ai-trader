/**
 * Bybit V5 instrument metadata → `Instrument`, and the symbol table every other
 * mapper in this provider consults.
 *
 * VERIFIED AGAINST THE LIVE PUBLIC ENDPOINT, NOT AGAINST MEMORY
 * The field names below were read off real responses from
 * `GET /v5/market/instruments-info` for `category=spot`, `category=linear` and
 * `category=inverse`. That matters because the three payloads are *not* the same
 * shape, and the differences are exactly the kind that produce a silently null
 * column:
 *
 *   spot     `lotSizeFilter.basePrecision` carries the quantity step. There is no
 *            `qtyStep`, no `contractType`, no `settleCoin`, no `deliveryTime`, and
 *            `priceFilter` holds `tickSize` alone with no min/max.
 *   linear   `contractType: "LinearPerpetual"`, `settleCoin: "USDT"`,
 *            `lotSizeFilter.qtyStep`, `deliveryTime: "0"` on a perpetual.
 *   inverse  `contractType: "InversePerpetual"`, and `settleCoin` is the *base*
 *            coin — `AAVEUSD` settles in `AAVE` — which is the property that makes
 *            it an inverse contract and the one thing that must survive into
 *            `SymbolParts.settle`.
 *
 * Reading `qtyStep` off a spot row yields `undefined`, and a quantity precision of
 * null on every spot market is the bug this comment exists to prevent.
 *
 * WHY `deliveryTime` IS A STRING AND WHY "0" IS NOT A DATE
 * Bybit returns every numeric as a decimal string, timestamps included, and uses the
 * string `"0"` rather than an absent field for "this contract never expires". Copying
 * that onto `SymbolParts.expiry` would render "expired in 1970" on every perpetual,
 * so it is filtered rather than parsed.
 */

import type { Instrument, InstrumentKind, IsoInstant, SymbolParts } from "../../core/types.ts";

/**
 * The V5 `category` parameter, restricted to what this adapter reads.
 *
 * `option` is deliberately absent. V5 does support it, but its `instruments-info`
 * call takes different required parameters and its symbols are dated four-part
 * strings (`BTC-29JUL22-25000-C`) that need their own parser — neither of which was
 * confirmed against the documentation while this was written. Declaring three
 * categories that are right beats declaring four when the fourth is a guess.
 */
export type BybitCategory = "spot" | "linear" | "inverse";

/** Every category this adapter reads, in the order accounts are listed. */
export const CATEGORIES: readonly BybitCategory[] = ["spot", "linear", "inverse"];

/** The `status` value Bybit uses for a live market, on all three categories. */
const TRADING = "Trading";

/** `priceFilter`, as spot and the two derivative categories respectively return it. */
interface BybitPriceFilter {
  tickSize?: string;
  minPrice?: string;
  maxPrice?: string;
}

/** `lotSizeFilter`. The quantity-step field is named differently per category. */
interface BybitLotSizeFilter {
  /** Derivatives. Absent on spot. */
  qtyStep?: string;
  /** Spot's quantity step. Absent on derivatives. */
  basePrecision?: string;
  quotePrecision?: string;
  minOrderQty?: string;
  maxOrderQty?: string;
  minNotionalValue?: string;
  minOrderAmt?: string;
}

/**
 * One row from `GET /v5/market/instruments-info`, as the union of the three shapes.
 *
 * Every member is optional because no member is present on all three categories, and
 * an index signature keeps the fields we do not model — `riskParameters`,
 * `leverageFilter`, `isPreListing`, `xstockMultiplier` — reachable in `raw`.
 */
export interface BybitInstrumentRow {
  symbol?: string;
  baseCoin?: string;
  quoteCoin?: string;
  settleCoin?: string;
  status?: string;
  contractType?: string;
  /** Milliseconds as a decimal string. `"0"` on a perpetual. */
  deliveryTime?: string;
  launchTime?: string;
  priceScale?: string;
  fundingInterval?: number;
  priceFilter?: BybitPriceFilter;
  lotSizeFilter?: BybitLotSizeFilter;
  [key: string]: unknown;
}

/**
 * Decimal places implied by a step string. `"0.001"` → 3, `"1"` → 0.
 *
 * Trailing zeros are trimmed first: Bybit's spot `quotePrecision` is `"0.0000001"`
 * on BTCUSDT while the price actually steps in tenths (`tickSize: "0.1"`), and a
 * quantity printed to seven places on a market that steps in whole units reads to the
 * trader as a rounding bug in FortaFlow rather than as padding in the payload.
 */
const decimalsOf = (value: string | undefined): number | null => {
  if (!value) return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const trimmed = value.includes(".") ? value.replace(/0+$/, "") : value;
  const dot = trimmed.indexOf(".");
  return dot < 0 ? 0 : trimmed.length - dot - 1;
};

/** A finite number from one of Bybit's decimal strings, or null. */
const numberOrNull = (value: string | undefined): number | null => {
  if (value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Milliseconds-as-a-string → ISO, treating `"0"` and `""` as "no such instant". */
export const isoFromMsString = (value: string | undefined): IsoInstant | undefined => {
  const ms = numberOrNull(value);
  if (ms === null || ms <= 0) return undefined;
  return new Date(ms).toISOString();
};

/**
 * `contractType` → our kind.
 *
 * The four values seen on live data are `LinearPerpetual`, `InversePerpetual`,
 * `LinearFutures` and `InverseFutures`. Rather than switch on all four, this tests
 * for the substring that carries the meaning, so a fifth spelling Bybit adds — they
 * have added categories before — still classifies rather than falling to a default.
 *
 * The fallback is driven by `deliveryTime` and not by a guess about the asset class: a
 * real delivery instant means a dated contract, its absence means a perpetual, and
 * both answers are read off the payload.
 */
const kindOf = (row: BybitInstrumentRow, category: BybitCategory): InstrumentKind => {
  if (category === "spot") return "spot";
  const type = row.contractType ?? "";
  if (type.includes("Perpetual")) return "perp";
  if (type.includes("Futures")) return "future";
  return isoFromMsString(row.deliveryTime) ? "future" : "perp";
};

/**
 * `BASE/QUOTE` with a suffix saying what kind of contract it is.
 *
 * This deliberately reproduces the convention in `providers/binance/symbols.ts`
 * character for character rather than importing it, because one provider must not
 * depend on another's internals — but the two must agree, since the entire point of
 * `normalised` is that Binance's `BTC/USDT:PERP` and Bybit's group together in the UI.
 * If that convention ever changes it has to change in both, and this sentence is where
 * whoever changes it finds out.
 *
 * The settle asset is appended for inverse contracts only. `BTC/USD-BTC:PERP` on
 * Bybit inverse and `BTC/USDT:PERP` on linear are different markets whose P&L behaves
 * differently, and collapsing them into one row would add a coin-margined position to
 * a USDT-margined one.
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

/**
 * One `instruments-info` row → `Instrument`, with the provider's row kept verbatim.
 *
 * `contractSize` is null on every category because Bybit publishes no such field on
 * any of the three payloads — checked, not assumed. Note that this is not the same as
 * "one contract is one base unit": on inverse contracts the quantity Bybit reports is
 * denominated in the quote currency, which is why `settle` is carried explicitly and
 * why `raw` is preserved. Inventing a number here would be worse than a null, because
 * a null is visibly missing and a wrong multiplier is invisibly wrong.
 */
export function toInstrument(row: BybitInstrumentRow, category: BybitCategory): Instrument {
  const kind = kindOf(row, category);
  const base = row.baseCoin ?? "";
  const quote = row.quoteCoin ?? "";
  // Spot has no settlement asset. On derivatives Bybit states it outright, and on
  // inverse it is the base coin, which is what makes the contract inverse.
  const settle = category === "spot" ? undefined : row.settleCoin;
  const expiry = category === "spot" ? undefined : isoFromMsString(row.deliveryTime);
  const parts: Omit<SymbolParts, "normalised"> = {
    base,
    quote,
    kind,
    ...(settle ? { settle } : {}),
    ...(expiry ? { expiry } : {}),
  };

  const lot = row.lotSizeFilter;
  return {
    ...parts,
    normalised: normalisedName(parts),
    providerSymbol: row.symbol ?? "",
    contractSize: null,
    pricePrecision: decimalsOf(row.priceFilter?.tickSize),
    // The one place the payloads genuinely diverge rather than merely differing in
    // presence: spot names its step `basePrecision`, derivatives name it `qtyStep`.
    quantityPrecision: decimalsOf(category === "spot" ? lot?.basePrecision : lot?.qtyStep),
    minQuantity: numberOrNull(lot?.minOrderQty),
    active: row.status === TRADING,
    raw: row,
  };
}

/**
 * Quote assets tried, longest first, when a symbol is not in the instrument list.
 *
 * Ordered by length so `BTCUSDT` resolves against `USDT` before `USD` and
 * `ETHPERP` is left alone. This is the fallback and not the design: it is consulted
 * only for a market Bybit no longer lists, because a fill from 2024 naming a delisted
 * pair still has to render rather than leave a hole in the history.
 */
const FALLBACK_QUOTES = [
  "USDT",
  "USDC",
  "USDE",
  "BRZ",
  "EUR",
  "TRY",
  "BRL",
  "USD",
  "BTC",
  "ETH",
  "DAI",
];

/**
 * The last-resort parse, exported so it can be tested on the cases that break it.
 *
 * When even the quote asset cannot be identified the whole symbol becomes the base and
 * the quote is empty, and `normalised` falls back to Bybit's own spelling. That is
 * deliberately visible rather than silently wrong: a card reading `10000WHYUSDT` with
 * no quote tells the trader we could not classify it, whereas `10000WH/YUSDT` would
 * tell them something false.
 */
export function parseSymbolShape(symbol: string, category: BybitCategory): SymbolParts {
  const quote = FALLBACK_QUOTES.find(
    (candidate) => symbol.endsWith(candidate) && symbol.length > candidate.length,
  );
  const base = quote ? symbol.slice(0, symbol.length - quote.length) : symbol;
  const parts: Omit<SymbolParts, "normalised"> = {
    base,
    quote: quote ?? "",
    kind: category === "spot" ? "spot" : "perp",
    // Inverse settles in the base coin and linear in the quote. Both are read from
    // the category rather than from the symbol, which is the only reliable signal
    // available once the instrument row is gone.
    ...(category === "spot" ? {} : { settle: category === "inverse" ? base : (quote ?? "") }),
  };
  return {
    ...parts,
    normalised: quote ? normalisedName(parts) : symbol,
  };
}

/**
 * A lookup over one or more `instruments-info` payloads.
 *
 * Built once per sync and passed to the mappers, because a page of a hundred fills
 * would otherwise re-scan the instrument array a hundred times — and because
 * `/v5/execution/list` reports only `symbol`, so without this table a fill has no
 * base, no quote and no way to know what it settles in.
 *
 * KEYED BY CATEGORY AND SYMBOL, NOT BY SYMBOL
 * `BTCUSDT` is a spot pair under `category=spot` and a USDT perpetual under
 * `category=linear`, and the two are different markets with the same name. A table
 * keyed on the symbol alone silently overwrites one with the other, after which every
 * spot fill on BTCUSDT is classified as a `perp` with a settle asset it does not have.
 * The caller always knows which category it asked for, so the category is part of the
 * key.
 */
export class BybitSymbolTable {
  private readonly byCategorySymbol = new Map<string, Instrument>();

  private static key = (category: BybitCategory, symbol: string): string =>
    `${category}:${symbol}`;

  add(rows: readonly BybitInstrumentRow[], category: BybitCategory): this {
    for (const row of rows) {
      if (!row?.symbol) continue;
      this.byCategorySymbol.set(
        BybitSymbolTable.key(category, row.symbol),
        toInstrument(row, category),
      );
    }
    return this;
  }

  get(symbol: string, category: BybitCategory): Instrument | undefined {
    return this.byCategorySymbol.get(BybitSymbolTable.key(category, symbol));
  }

  /** Every instrument, optionally narrowed to one category for a per-account write. */
  instruments(category?: BybitCategory): Instrument[] {
    const all = [...this.byCategorySymbol.entries()];
    const wanted = category ? all.filter(([key]) => key.startsWith(`${category}:`)) : all;
    return wanted.map(([, instrument]) => instrument);
  }

  get size(): number {
    return this.byCategorySymbol.size;
  }

  /**
   * Split a symbol, from metadata when we have it and from its shape when we do not.
   *
   * The category is required rather than defaulted precisely because of the collision
   * above: a caller that does not know which category a row came from cannot get a
   * correct answer, and a default would hide that it was asking the wrong question.
   */
  parse(symbol: string, category: BybitCategory): SymbolParts {
    const known = this.get(symbol, category);
    if (!known) return parseSymbolShape(symbol, category);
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
}
