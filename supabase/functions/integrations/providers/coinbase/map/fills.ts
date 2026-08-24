/**
 * Coinbase fills to `Execution`.
 *
 * The most important mapper in this provider. An execution is what every FortaFlow figure
 * is computed from, and it is the one entity where a wrong row is visible to the trader as
 * a wrong number rather than as an empty card.
 *
 * THE TRAP: `size_in_quote`
 * Coinbase's `size` field is *not always the base quantity*. When `size_in_quote` is true
 * the order was placed in quote terms — "buy $100 of BTC" rather than "buy 0.001 BTC" —
 * and `size` is that quote amount. `Execution.quantity` is specified as base units, so
 * writing `size` into it would record a $100 market buy of Bitcoin as a purchase of one
 * hundred Bitcoin. On a dashboard that is not a subtle discrepancy; it is a position five
 * orders of magnitude too large, and it would be silently wrong for exactly the kind of
 * order a retail trader most often places.
 *
 * So when the flag is set, `size` is the notional and the base quantity is `size / price`.
 * That division is the one place this file computes rather than copies, and it is why
 * `price` being zero or absent is checked before it is used as a divisor.
 *
 * THE OTHER TRAP: WHICH ID
 * `entry_id` is the fill's unique id; `trade_id` identifies the *trade* and can be shared
 * by more than one fill. `Execution.externalId` is the conflict key that makes a re-run
 * idempotent, so it is built from `entry_id`. Keying on `trade_id` would make two fills of
 * one trade overwrite each other and halve a volume with no error anywhere.
 *
 * FEE SIGN
 * `Execution.fee` is signed negative when it cost the trader. Coinbase reports
 * `commission` as a positive magnitude, so it is negated. A rebate is not distinguishable
 * in this payload — Coinbase does not report negative commission on Advanced Trade — so
 * every non-zero fee here is a cost.
 */

import type { Execution, Liquidity, Side } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import type { CoinbaseFill } from "../payloads.ts";
import { parseProductId } from "../symbols.ts";
import { isoOr, magnitude, num, text } from "../scalars.ts";

const sideOf = (value: string | undefined): Side =>
  (value ?? "").toUpperCase() === "SELL" ? "sell" : "buy";

/**
 * `MAKER`/`TAKER`, or `unknown` for anything else.
 *
 * Mapped explicitly rather than lower-cased, because Coinbase's third value is
 * `UNKNOWN_LIQUIDITY_INDICATOR` and lower-casing it would produce a string that is not in
 * the `Liquidity` union at all.
 */
function liquidityOf(value: string | undefined): Liquidity {
  const normalised = (value ?? "").toUpperCase();
  if (normalised === "MAKER") return "maker";
  if (normalised === "TAKER") return "taker";
  return "unknown";
}

/** Base quantity and quote notional, resolving `size_in_quote`. */
function sizes(
  fill: CoinbaseFill,
  price: number,
): { quantity: number; quoteQuantity: number | null } {
  const size = magnitude(fill.size);

  if (fill.size_in_quote === true) {
    // `size` is the quote notional. The base quantity has to be derived, and cannot be
    // when the price is missing or zero — a zero divisor would yield Infinity, which
    // stores as null or NaN and poisons every aggregate it reaches.
    if (price <= 0) return { quantity: 0, quoteQuantity: size };
    return { quantity: size / price, quoteQuantity: size };
  }

  // The normal case: `size` is base units and the notional is the product. Computed
  // rather than left null because Coinbase gives no `size_in_quote`-independent notional
  // field, and a null here would make quote-denominated volume unavailable for every
  // Coinbase fill.
  return { quantity: size, quoteQuantity: price > 0 ? size * price : null };
}

/**
 * One fill as an `Execution`, or an error when it cannot be identified.
 *
 * Throws rather than returning null for a missing `entry_id` or `product_id`, because
 * those two are what the row is keyed and labelled by: a fill that cannot be keyed cannot
 * be written idempotently, and silently dropping it would understate a trader's volume
 * with nothing in the logs. `dataIntegrityError` is the taxonomy's answer to "the provider
 * sent something unwritable", and the engine treats it as a row-level fault.
 */
export function toExecution(fill: CoinbaseFill, fallbackTime: string): Execution {
  const externalId = text(fill.entry_id);
  if (!externalId) {
    throw dataIntegrityError(
      "A Coinbase fill arrived with no entry_id, so it could not be stored without " +
        "risking a duplicate.",
      { providerId: "coinbase" },
    );
  }

  const productId = text(fill.product_id);
  if (!productId) {
    throw dataIntegrityError(
      `Coinbase fill ${externalId} arrived with no product_id, so the market it belongs ` +
        "to is unknown.",
      { providerId: "coinbase" },
    );
  }

  const parts = parseProductId(productId);
  const price = magnitude(fill.price);
  const { quantity, quoteQuantity } = sizes(fill, price);
  const commission = num(fill.commission);

  return {
    providerSymbol: productId,
    symbol: parts.normalised,
    instrumentKind: parts.kind,
    externalId,
    // Present on nearly every fill; null when Coinbase omits it rather than "" so the
    // column reads as "no order known" instead of as an order whose id is blank.
    orderExternalId: text(fill.order_id) || null,
    // Coinbase has no position ids on Advanced Trade, spot or derivative.
    positionExternalId: null,
    side: sideOf(fill.side),
    quantity,
    price,
    quoteQuantity,
    // Negated: FortaFlow signs a cost negative, Coinbase reports a magnitude.
    fee: commission === null ? 0 : -Math.abs(commission),
    // Coinbase charges the fee in the quote asset and does not label it, so the quote is
    // stated rather than left blank — `feeCurrency` is specified as always present when
    // the fee is non-zero.
    feeCurrency: parts.quote,
    liquidity: liquidityOf(fill.liquidity_indicator),
    // Not reported per fill on Advanced Trade. Deriving it would mean pairing entries,
    // which `core/types.ts` is explicit is not the adapter's job.
    realisedPnl: null,
    // `trade_time` is when the fill completed; `sequence_timestamp` is when it was
    // posted. The former is the trade's own instant and the one a trader recognises.
    executedAt: isoOr(fill.trade_time, isoOr(fill.sequence_timestamp, fallbackTime)),
    raw: fill,
  };
}
