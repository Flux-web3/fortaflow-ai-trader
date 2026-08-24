/**
 * Coinbase orders to `Order`.
 *
 * WHY `filled_size` NEEDS THE SAME `size_in_quote` CARE AS A FILL
 * An order placed in quote terms reports `filled_size` in the quote asset, exactly as a
 * fill does. The order payload also carries `filled_value`, which is the notional
 * outright, so the base quantity can be recovered from the pair without a division when
 * both are present — and `filled_value / average_filled_price` is the fallback when they
 * are not.
 *
 * WHY THE REQUESTED SIZE IS OFTEN ABSENT
 * `Order.quantity` is the size the order was placed for, and Coinbase does not report it
 * as a top-level field: it lives inside `order_configuration`, under a different key for
 * each of a dozen order types (`limit_limit_gtc.base_size`, `market_market_ioc.quote_size`,
 * and so on). Rather than enumerate all twelve, the configuration is searched for the
 * `base_size`/`quote_size` keys that every variant uses. A market order placed in quote
 * terms genuinely has no base size until it fills, and for those `quantity` falls back to
 * the filled quantity — which is the truthful figure available.
 */

import type { Order, OrderStatus, OrderType, Side, TimeInForce } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import type { CoinbaseOrder } from "../payloads.ts";
import { parseProductId } from "../symbols.ts";
import { isoOr, isoOrNull, magnitude, num, text } from "../scalars.ts";

const sideOf = (value: string | undefined): Side =>
  (value ?? "").toUpperCase() === "SELL" ? "sell" : "buy";

/**
 * Coinbase's `OrderExecutionStatus` to FortaFlow's.
 *
 * `QUEUED`, `CANCEL_QUEUED` and `EDIT_QUEUED` all mean the order is in flight and not yet
 * on the book, which is what `pending` means here. `FAILED` maps to `rejected` — the
 * distinction Coinbase draws is about where the failure happened and FortaFlow's union
 * does not carry it.
 *
 * `partiallyFilled` is not reachable from `status` alone: Coinbase reports a partly filled
 * working order as `OPEN`. The caller resolves it from `filled_size`, below.
 */
function statusOf(value: string | undefined): OrderStatus {
  switch ((value ?? "").toUpperCase()) {
    case "OPEN":
      return "open";
    case "FILLED":
      return "filled";
    case "CANCELLED":
      return "cancelled";
    case "EXPIRED":
      return "expired";
    case "FAILED":
      return "rejected";
    case "PENDING":
    case "QUEUED":
    case "CANCEL_QUEUED":
    case "EDIT_QUEUED":
      return "pending";
    default:
      return "unknown";
  }
}

function typeOf(value: string | undefined): OrderType {
  switch ((value ?? "").toUpperCase()) {
    case "MARKET":
      return "market";
    case "LIMIT":
      return "limit";
    case "STOP":
      return "stop";
    case "STOP_LIMIT":
      return "stopLimit";
    // BRACKET, TWAP, ROLL_OPEN, ROLL_CLOSE, LIQUIDATION and SCALED have no counterpart in
    // FortaFlow's union. `other` is the honest answer; `raw` keeps which one it was.
    default:
      return "other";
  }
}

function timeInForceOf(value: string | undefined): TimeInForce {
  switch ((value ?? "").toUpperCase()) {
    case "GOOD_UNTIL_CANCELLED":
      return "GTC";
    case "GOOD_UNTIL_DATE_TIME":
      return "GTD";
    case "IMMEDIATE_OR_CANCEL":
      return "IOC";
    case "FILL_OR_KILL":
      return "FOK";
    default:
      return "unknown";
  }
}

/**
 * A named field from whichever order configuration is present.
 *
 * `order_configuration` is `{ limit_limit_gtc: { base_size, limit_price, post_only } }` —
 * one key, whose name encodes the order type, wrapping the fields. So the single entry is
 * taken and read, without needing to know which of the dozen names it has. Anything that is
 * not an object is ignored rather than coerced.
 */
function configField(
  configuration: Record<string, unknown> | undefined,
  field: string,
): unknown {
  if (!configuration) return undefined;
  for (const value of Object.values(configuration)) {
    if (value !== null && typeof value === "object" && field in value) {
      return (value as Record<string, unknown>)[field];
    }
  }
  return undefined;
}

/** A configuration field as a decimal string, or undefined when it is not one. */
function configString(
  configuration: Record<string, unknown> | undefined,
  field: string,
): string | undefined {
  const value = configField(configuration, field);
  return typeof value === "string" ? value : undefined;
}

/** A configuration flag, or null where the order type has no such flag. */
function configBoolean(
  configuration: Record<string, unknown> | undefined,
  field: string,
): boolean | null {
  const value = configField(configuration, field);
  return typeof value === "boolean" ? value : null;
}

/**
 * Ordered and filled base quantities.
 *
 * The filled quantity is resolved the same way a fill's is, with one extra route: an order
 * reports `filled_value`, the notional, alongside `filled_size`. When the size is in quote
 * terms the base amount is `filled_value / average_filled_price`, and the value is
 * preferred over `filled_size` because it is the figure Coinbase itself computed.
 */
function quantities(order: CoinbaseOrder): { quantity: number; filledQuantity: number } {
  const inQuote = order.size_in_quote === true;
  const averagePrice = magnitude(order.average_filled_price);
  const filledSize = magnitude(order.filled_size);

  let filledQuantity = filledSize;
  if (inQuote) {
    const filledValue = magnitude(order.filled_value);
    const notional = filledValue > 0 ? filledValue : filledSize;
    filledQuantity = averagePrice > 0 ? notional / averagePrice : 0;
  }

  // The requested size. `base_size` is the direct answer; `quote_size` needs the same
  // conversion and only has one once a price is known. An unfilled quote-denominated
  // market order therefore reports zero requested base size, which is the truth — how
  // much base it would have bought was never determined.
  const baseSize = magnitude(configString(order.order_configuration, "base_size"));
  if (baseSize > 0) return { quantity: baseSize, filledQuantity };

  const quoteSize = magnitude(configString(order.order_configuration, "quote_size"));
  if (quoteSize > 0 && averagePrice > 0) {
    return { quantity: quoteSize / averagePrice, filledQuantity };
  }

  // No usable requested size: report what filled. Never less than the filled quantity,
  // because an order showing 2 of 1 filled reads as corrupt on every screen it reaches.
  return { quantity: Math.max(filledQuantity, 0), filledQuantity };
}

/**
 * One order as an `Order`.
 *
 * `status` is refined after mapping: Coinbase calls a partly filled working order `OPEN`,
 * and `partiallyFilled` is the distinction a trader is actually looking for in a list of
 * working orders.
 */
export function toOrder(order: CoinbaseOrder, fallbackTime: string): Order {
  const externalId = text(order.order_id);
  if (!externalId) {
    throw dataIntegrityError(
      "A Coinbase order arrived with no order_id, so it could not be stored without " +
        "risking a duplicate.",
      { providerId: "coinbase" },
    );
  }

  const productId = text(order.product_id);
  if (!productId) {
    throw dataIntegrityError(
      `Coinbase order ${externalId} arrived with no product_id, so the market it belongs ` +
        "to is unknown.",
      { providerId: "coinbase" },
    );
  }

  const parts = parseProductId(productId, order.product_type);
  const { quantity, filledQuantity } = quantities(order);

  let status = statusOf(order.status);
  if (status === "open" && filledQuantity > 0) status = "partiallyFilled";

  return {
    providerSymbol: productId,
    symbol: parts.normalised,
    instrumentKind: parts.kind,
    externalId,
    clientOrderId: text(order.client_order_id) || null,
    side: sideOf(order.side),
    type: typeOf(order.order_type),
    status,
    quantity,
    filledQuantity,
    price: num(configString(order.order_configuration, "limit_price")),
    averagePrice: num(order.average_filled_price),
    stopPrice: num(configString(order.order_configuration, "stop_price")),
    timeInForce: timeInForceOf(order.time_in_force),
    reduceOnly: configBoolean(order.order_configuration, "reduce_only"),
    postOnly: configBoolean(order.order_configuration, "post_only"),
    // Coinbase's derivatives are one-way: a position per product, not per side, so there
    // is no hedge-mode side on an order and null is the accurate answer.
    positionSide: null,
    placedAt: isoOr(order.created_time, fallbackTime),
    // `last_fill_time` is the only change timestamp Coinbase reports. A cancelled order
    // that never filled therefore has none, and null says that rather than implying the
    // cancellation happened when the order was placed.
    updatedAt: isoOrNull(order.last_fill_time),
    raw: order,
  };
}
