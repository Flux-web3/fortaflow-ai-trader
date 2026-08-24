/**
 * Orders — MetaTrader's record of intent, on two platforms that disagree about it.
 *
 * The same endpoint shape serves both `GET .../orders` (working orders) and
 * `GET .../history-orders/time/...` (everything that finished), and one mapper covers
 * both because MetaApi returns the same object from each. What differs is which
 * fields are populated: `currentPrice` is live-only and absent from history,
 * `doneTime` is history-only and absent while working. Neither absence is an error and
 * neither is inferred from the other.
 *
 * THE FIELD THAT MEANS THREE THINGS
 * `openPrice` is documented as "order open price (market price for market orders,
 * limit price for limit orders, stop price for stop orders)". So the same number is a
 * fill price, a limit and a trigger depending on `type`, and FortaFlow has three
 * separate columns for those three meanings. Writing it into `price` unconditionally
 * — the obvious implementation — reports every stop order as a limit order at the
 * trigger price, which tells the trader their stop was a resting bid.
 *
 * MT4 vs MT5 IN THIS FILE
 *  - `ORDER_TYPE_BUY_STOP_LIMIT` / `ORDER_TYPE_SELL_STOP_LIMIT` and the
 *    `stopLimitPrice` leg are MT5 constructs; MT4 has no stop-limit order. So is
 *    `ORDER_TYPE_CLOSE_BY` with its `closeByPositionId`, which only exists on an MT5
 *    hedging account. MetaApi's documentation does not mark any of them
 *    platform-restricted, so this mapper handles all of them on both platforms rather
 *    than asserting a restriction the provider never promised — but the doc records
 *    which are expected where.
 *  - `fillingMode` is an MT5 order property. MT4 expresses the same intent as a
 *    slippage tolerance and has no equivalent field, so an MT4 market order maps to
 *    `timeInForce: "unknown"` rather than to a guessed `GTC`.
 *  - MT4 conflates the order and the position: one ticket is both, and a closed MT4
 *    trade appears in history-orders as a single row. `positionId` on an MT4 order is
 *    therefore its own ticket rather than a separate identity, which is why nothing
 *    here derives a position from an order — `map/positions.ts` owns that.
 */

import type { Order, OrderStatus, OrderType, Side, TimeInForce } from "../../../core/types.ts";
import type {
  MetaApiOrder,
  MetaApiOrderState,
  MetaApiOrderType,
  MetaApiSymbolSpecification,
  MetaTraderPlatform,
} from "../payloads.ts";
import { isoOr, isoOrNull, magnitude, num, text } from "../scalars.ts";
import { symbolRef } from "../symbols.ts";

export interface OrderMapContext {
  platform: MetaTraderPlatform;
  specs?: Map<string, MetaApiSymbolSpecification>;
}

/** How MetaTrader's nine order types decompose into FortaFlow's type and side. */
const ORDER_SHAPES: Record<string, { type: OrderType; side: Side }> = {
  ORDER_TYPE_BUY: { type: "market", side: "buy" },
  ORDER_TYPE_SELL: { type: "market", side: "sell" },
  ORDER_TYPE_BUY_LIMIT: { type: "limit", side: "buy" },
  ORDER_TYPE_SELL_LIMIT: { type: "limit", side: "sell" },
  ORDER_TYPE_BUY_STOP: { type: "stop", side: "buy" },
  ORDER_TYPE_SELL_STOP: { type: "stop", side: "sell" },
  ORDER_TYPE_BUY_STOP_LIMIT: { type: "stopLimit", side: "buy" },
  ORDER_TYPE_SELL_STOP_LIMIT: { type: "stopLimit", side: "sell" },
  /**
   * A close-by has no side. It closes a long against a short on an MT5 hedging
   * account and reduces both, so neither `"buy"` nor `"sell"` is true of it. `Side` is
   * not nullable, so the value is arbitrary-but-deterministic and `type: "other"` is
   * the flag that says so: a consumer that needs to know reads `raw.type`. Picking
   * `"buy"` and documenting it beats picking one silently, and beats dropping the row.
   */
  ORDER_TYPE_CLOSE_BY: { type: "other", side: "buy" },
};

/** MetaTrader's ten order states, mapped onto FortaFlow's eight. */
const ORDER_STATUSES: Record<string, OrderStatus> = {
  ORDER_STATE_STARTED: "pending",
  ORDER_STATE_PLACED: "open",
  ORDER_STATE_CANCELED: "cancelled",
  ORDER_STATE_PARTIAL: "partiallyFilled",
  ORDER_STATE_FILLED: "filled",
  ORDER_STATE_REJECTED: "rejected",
  ORDER_STATE_EXPIRED: "expired",
  // The three request states are the terminal's in-flight bookkeeping: the order has
  // been asked for and the server has not answered. `pending` is what they are.
  ORDER_STATE_REQUEST_ADD: "pending",
  ORDER_STATE_REQUEST_MODIFY: "pending",
  ORDER_STATE_REQUEST_CANCEL: "pending",
};

export const mapOrders = (orders: readonly MetaApiOrder[], context: OrderMapContext): Order[] =>
  orders.map((order) => mapOrder(order, context));

export function mapOrder(order: MetaApiOrder, context: OrderMapContext): Order {
  const providerSymbol = order.symbol ?? "";
  const shape = ORDER_SHAPES[order.type ?? ""] ?? {
    type: "other" as OrderType,
    side: "buy" as Side,
  };
  const status = ORDER_STATUSES[order.state ?? ""] ?? "unknown";
  const quantity = magnitude(order.volume);
  const prices = priceLegs(order, shape.type);

  return {
    ...symbolRef(providerSymbol, context.specs),
    externalId: order.id,
    clientOrderId: text(order.clientId) || null,
    side: shape.side,
    type: shape.type,
    status,
    quantity,
    filledQuantity: filledQuantity(order, quantity, status),
    price: prices.price,
    averagePrice: prices.averagePrice,
    stopPrice: prices.stopPrice,
    timeInForce: timeInForce(order, shape.type),
    /**
     * MetaTrader has no reduce-only flag and no post-only flag on an order. The symbol
     * specification's `SYMBOL_FILLING_BOC` is a book-or-cancel *capability* of the
     * market, not a property of this order, and reading it here would report every
     * order on an ECN symbol as post-only. Null means "the provider does not expose
     * the flag", which is exactly the case.
     */
    reduceOnly: null,
    postOnly: null,
    /**
     * Null on both platforms, and not because it was hard. `positionSide` means a
     * hedge-mode venue's long/short bucket that an order acts on — Binance's dual-side
     * mode. MetaTrader hedging is not that: every position is its own ticket with its
     * own id, and an order either opens a new ticket or closes a named one. Deriving
     * `long` from `side: "buy"` would assert a bucket that does not exist.
     */
    positionSide: null,
    placedAt: isoOr(order.time, "1970-01-01T00:00:00.000Z"),
    updatedAt: isoOrNull(order.doneTime),
    raw: order,
  };
}

/**
 * How much of the order filled.
 *
 * MetaApi reports what is *left* (`currentVolume`), not what filled, so this is a
 * subtraction — and reading `currentVolume` as the fill would invert the answer on
 * every row. The result is clamped into `[0, quantity]` because a broker's G1 bridge
 * occasionally reports `currentVolume` above `volume` on a rejected order, and a
 * negative filled quantity is a number no consumer is prepared for.
 *
 * When `currentVolume` is absent — which is what MT4 history orders do at several
 * brokers, MetaApi's schema notwithstanding — the state decides: a filled order filled
 * completely, and anything else filled nothing. That is a coarser answer than the
 * subtraction and it is the right one to fall back to, because the alternative
 * (treating absent as zero remaining) would report every cancelled MT4 pending order
 * as fully filled.
 */
function filledQuantity(order: MetaApiOrder, quantity: number, status: OrderStatus): number {
  const remaining = num(order.currentVolume);
  if (remaining === null) return status === "filled" ? quantity : 0;
  return Math.min(Math.max(quantity - Math.abs(remaining), 0), quantity);
}

/**
 * `openPrice` and `stopLimitPrice` sorted into the three columns they belong in.
 *
 * A market order has no limit price by definition, so `price` is null and the
 * executed level goes to `averagePrice` — which is what `openPrice` holds for a market
 * order and the only fill price the order object carries.
 *
 * A limit or stop order's `averagePrice` stays null even when the order has filled.
 * MetaTrader does not compute a VWAP on the order; the fills are the deals, and
 * `openPrice` on a filled limit order is still the *requested* limit. Copying the
 * request into `averagePrice` would report a slipped fill as a perfect one.
 */
function priceLegs(
  order: MetaApiOrder,
  type: OrderType,
): { price: number | null; averagePrice: number | null; stopPrice: number | null } {
  const openPrice = num(order.openPrice);
  const stopLimitPrice = num(order.stopLimitPrice);

  if (type === "market") return { price: null, averagePrice: openPrice, stopPrice: null };
  if (type === "limit") return { price: openPrice, averagePrice: null, stopPrice: null };
  if (type === "stop") return { price: null, averagePrice: null, stopPrice: openPrice };
  if (type === "stopLimit") {
    // MT5's two legs: `openPrice` triggers, `stopLimitPrice` is the limit then placed.
    return { price: stopLimitPrice, averagePrice: null, stopPrice: openPrice };
  }
  // `other` — a close-by, or a type MetaApi has added since. Keep the number where it
  // cannot be misread as a limit the trader set.
  return { price: null, averagePrice: openPrice, stopPrice: null };
}

/**
 * Time in force, read off whichever of MetaTrader's two unrelated fields applies.
 *
 * MetaTrader splits what every exchange calls one concept across two: `fillingMode`
 * governs what happens to the unfilled remainder of a *market* order, and
 * `expirationType` governs how long a *pending* order rests. Reading one for the other
 * is wrong in both directions — a market order has no expiration and a pending order
 * has no filling mode — so the order type decides which is consulted.
 *
 * `ORDER_TIME_DAY` and `ORDER_TIME_SPECIFIED_DAY` both become `GTD`. FortaFlow's union
 * has no `DAY`, and a day order is a good-till-date order whose date is today, so the
 * loss is the date and not the semantics. `raw.expirationType` keeps the distinction.
 *
 * MT4 note: MT4 has no filling-mode concept at all, so an MT4 market order lands on
 * `"unknown"`. That is deliberate. Defaulting a missing field to `GTC` would tell the
 * trader their MT4 market order rested on the book, which is the opposite of true.
 */
function timeInForce(order: MetaApiOrder, type: OrderType): TimeInForce {
  if (type === "market" || type === "other") {
    switch (order.fillingMode) {
      case "ORDER_FILLING_FOK":
        return "FOK";
      case "ORDER_FILLING_IOC":
        return "IOC";
      case "ORDER_FILLING_RETURN":
        // The remainder stays as a pending order, which is good-till-cancelled.
        return "GTC";
      default:
        return "unknown";
    }
  }

  switch (order.expirationType) {
    case "ORDER_TIME_GTC":
      return "GTC";
    case "ORDER_TIME_DAY":
    case "ORDER_TIME_SPECIFIED":
    case "ORDER_TIME_SPECIFIED_DAY":
      return "GTD";
    default:
      return "unknown";
  }
}

/**
 * Whether an order is still working, for the caller that has to split one history
 * response into open orders and finished ones.
 *
 * Exported because `GET .../orders` and `GET .../history-orders/...` are separate
 * endpoints with separate rate-limit costs, and a sync that has already paid for the
 * history page should be able to answer "what is open" from it rather than paying
 * again. The three MT states that mean "working" are named here once.
 */
export const isWorkingState = (state: MetaApiOrderState | undefined): boolean =>
  state === "ORDER_STATE_PLACED" ||
  state === "ORDER_STATE_STARTED" ||
  state === "ORDER_STATE_PARTIAL";

/** The side an MT order type acts on, for callers that need it without the full map. */
export const sideOf = (type: MetaApiOrderType | undefined): Side =>
  ORDER_SHAPES[type ?? ""]?.side ?? "buy";
