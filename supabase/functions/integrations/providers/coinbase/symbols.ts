/**
 * Coinbase product ids to FortaFlow's normalised symbol.
 *
 * WHY THIS IS THE EASIEST SYMBOL PARSER IN THE CODEBASE
 * Coinbase delimits. `BTC-USD`, `ETH-USDC`, `ETH-27JUN25-CDE` — the hyphen means the
 * base and quote never have to be recovered by matching a quote-asset list against a
 * concatenated string, which is what Binance's parser has to do and what makes it the
 * long one. Split on the hyphen and the first two fields are the answer.
 *
 * The two cases that are not that simple:
 *
 * PERPETUALS carry a venue suffix. Coinbase's international perpetual for ETH is
 * `ETH-PERP-INTX`, and its US-regulated nano futures use dated ids like `ET-27JUN25-CDE`.
 * A two-field split would read the middle field as the quote asset and produce a
 * `quote` of `PERP`, which then propagates into every downstream grouping as if it were
 * a currency.
 *
 * ALIASED BOOKS mean two ids for one market. `XRP-USD` and `XRP-USDC` are aliases of the
 * same order book, and a fill can be reported under either depending on which id the
 * order named. That is *not* resolved here — normalising both to one symbol would be a
 * judgement about which is canonical that belongs with the instrument list, where the
 * `alias_to` field says so explicitly. This function reports what the id says.
 */

import type { InstrumentKind, SymbolParts } from "../../core/types.ts";

/**
 * The venue suffixes Coinbase appends, which are not quote assets.
 *
 * `INTX` is the international exchange, `CDE` the US derivatives venue. Recognising them
 * is what keeps `PERP` and a contract expiry out of the `quote` field.
 */
const VENUE_SUFFIXES = new Set(["INTX", "CDE", "CBE"]);

/** Month abbreviations in a dated futures id, as Coinbase spells them. */
const MONTHS: Record<string, number> = {
  JAN: 0,
  FEB: 1,
  MAR: 2,
  APR: 3,
  MAY: 4,
  JUN: 5,
  JUL: 6,
  AUG: 7,
  SEP: 8,
  OCT: 9,
  NOV: 10,
  DEC: 11,
};

/**
 * `27JUN25` as an ISO instant, or undefined when the field is not a date.
 *
 * Coinbase's dated futures settle at 16:00 UTC on the expiry day. The time of day is
 * recorded because an expiry stored as midnight would sort a contract's final session
 * into the wrong day, and a two-digit year is read as 20xx — these are contracts with
 * quarterly tenors, so no other century is reachable.
 */
export function parseExpiry(field: string): string | undefined {
  const match = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(field);
  if (!match) return undefined;
  const [, day, month, year] = match;
  if (day === undefined || month === undefined || year === undefined) return undefined;
  const monthIndex = MONTHS[month];
  if (monthIndex === undefined) return undefined;
  return new Date(Date.UTC(2000 + Number(year), monthIndex, Number(day), 16, 0, 0)).toISOString();
}

/**
 * Which kind of instrument a product id and its declared `product_type` describe.
 *
 * The provider's own `product_type` wins when it is present and meaningful, because it is
 * authoritative and the id is only evidence. The id is the fallback for the paths that
 * have one and not the other — a fill carries `product_id` and no product type.
 */
function classify(fields: string[], productType?: string): InstrumentKind {
  const normalised = (productType ?? "").toUpperCase();
  if (normalised === "SPOT") return "spot";
  if (normalised === "FUTURE" || normalised === "FUTURE_GROUP") {
    // A dated third field is a future; an undated one is a perpetual. `ETH-PERP-INTX`
    // is declared `FUTURE` by Coinbase and is economically a perp, and the two are
    // different rows in every risk view, so the id decides between them.
    return fields.some((field) => field === "PERP") ? "perp" : "future";
  }
  if (normalised === "EQUITY") return "cfd";

  if (fields.includes("PERP")) return "perp";
  if (fields.length > 2 && fields[1] !== undefined && parseExpiry(fields[1])) return "future";
  return "spot";
}

/**
 * A Coinbase product id, split.
 *
 * `normalised` is `BASE-QUOTE` for spot and `BASE-QUOTE-PERP` for a perpetual, which
 * keeps a perp and its spot market from colliding in a grouping keyed on the normalised
 * symbol — they are genuinely different instruments with different risk, and a trader
 * looking at "ETH" wants them apart.
 *
 * A product id that does not split — a single field, which Coinbase does not currently
 * emit but which a new venue could — yields the id as both base and normalised symbol
 * rather than throwing. An unparseable symbol must not be able to fail a sync: the fill
 * is still real, its quantity and price are still correct, and a row labelled with a
 * provider id a human can read is worth more than a dropped trade.
 */
export function parseProductId(productId: string, productType?: string): SymbolParts {
  const id = productId.trim().toUpperCase();
  const fields = id.split("-").filter((field) => field.length > 0);

  const kind = classify(fields, productType);
  const base = fields[0] ?? id;

  // The quote is the second field unless that field is a venue suffix, a date or the
  // literal `PERP` — in which case Coinbase has omitted the quote from the id and the
  // contract is quoted in USDC, which is the settlement asset for every one of them.
  const second = fields[1];
  const secondIsQuote =
    second !== undefined &&
    second !== "PERP" &&
    !VENUE_SUFFIXES.has(second) &&
    parseExpiry(second) === undefined;
  const quote = secondIsQuote ? second : "USDC";

  const expiryField = fields.find((field) => parseExpiry(field) !== undefined);
  const expiry = expiryField === undefined ? undefined : parseExpiry(expiryField);

  const parts: SymbolParts = {
    base,
    quote,
    kind,
    normalised: kind === "perp" ? `${base}-${quote}-PERP` : `${base}-${quote}`,
  };

  // `exactOptionalPropertyTypes` forbids assigning `undefined` to an optional field, so
  // each one is attached only when it has a value.
  if (kind !== "spot") parts.settle = quote;
  if (expiry !== undefined) parts.expiry = expiry;

  return parts;
}

/** The number of decimal places in an increment like `0.000001`. */
export function precisionFromIncrement(increment: string | undefined): number | null {
  if (typeof increment !== "string" || !increment.trim()) return null;
  const value = increment.trim();

  // Exponent form. Coinbase sends plain decimals today, but `1e-8` is a legal spelling
  // of the same number and reading it as zero places would round a satoshi to a whole
  // coin.
  const exponent = /^\d(?:\.\d+)?[eE]-(\d+)$/.exec(value);
  if (exponent?.[1] !== undefined) return Number(exponent[1]);

  const dot = value.indexOf(".");
  if (dot === -1) return 0;
  return value.length - dot - 1;
}
