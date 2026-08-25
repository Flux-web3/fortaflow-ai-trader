/**
 * Orders — MetaTrader's record of intent.
 *
 * One mapper covers both collections the connector sends. `orders_get()` returns what is
 * still working and `history_orders_get(from, to)` returns everything that finished, and the
 * connector maps both through the same `_ORDER` spec, so the rows are the same shape here.
 * What differs is which fields are populated: `priceCurrent` is live-only and absent from
 * history, `timeDone` is history-only and absent while working. Neither absence is an error
 * and neither is inferred from the other.
 *
 * THE FIELD THAT MEANS THREE THINGS
 * `ORDER_PRICE_OPEN` is documented as the "price specified in the order", which is the market
 * price for a market order, the limit price for a limit order and the trigger price for a stop
 * order. So the same number is a fill price, a limit and a trigger depending on `type`, and
 * FortaFlow has three separate columns for those three meanings. Writing it into `price`
 * unconditionally — the obvious implementation — reports every stop order as a limit order at
 * the trigger price, which tells the trader their stop was a resting bid.
 *
 * THE TWO ENUMS THAT ARRIVE AS BARE INTEGERS
 * `typeFilling` and `typeTime` are outside the connector's five enum tables, so unlike `type`
 * and `state` they are forwarded as the integers MQL5 returned. Widening them is this file's
 * job, and one of the two numberings is genuinely contested — see `timeInForce()`, which
 * refuses to guess on the ambiguous value rather than picking the likelier reading. The names
 * for `type` and `state` need no such care: they arrive as MetaQuotes' own constant names,
 * which is why `ORDER_SHAPES` and `ORDER_STATUSES` below survived the change of transport
 * completely unaltered. MetaApi was passing the platform's own vocabulary through, and so is
 * the connector.
 *
 * NO MT4 BRANCHES
 * The MT4 notes that used to be here described the fallbacks in `map/positions.ts` and a
 * `fillingMode` absence peculiar to MT4 history orders. Both are gone: `MetaTrader5` cannot
 * attach to an MT4 terminal, so `metatrader4` is not in `MODULES` and there is no MT4 payload
 * to accommodate. What remains is `filledQuantity`'s fallback for an absent `volumeCurrent`,
 * which is kept because a missing field is a missing field regardless of which platform
 * omitted it.
 */

import type { Order, OrderStatus, OrderType, Side, TimeInForce } from "../../../core/types.ts";
import type { ConnectorOrder } from "../payloads.ts";
import { isoOr, isoOrNull, magnitude, num } from "../scalars.ts";
import { symbolRef } from "../symbols.ts";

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
   * A close-by has no side. It closes a long against a short on an MT5 hedging account and
   * reduces both, so neither `"buy"` nor `"sell"` is true of it. `Side` is not nullable, so
   * the value is arbitrary-but-deterministic and `type: "other"` is the flag that says so: a
   * consumer that needs to know reads `raw.type`. Picking `"buy"` and documenting it beats
   * picking one silently, and beats dropping the row.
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
  // The three request states are the terminal's in-flight bookkeeping: the order has been
  // asked for and the server has not answered. `pending` is what they are.
  ORDER_STATE_REQUEST_ADD: "pending",
  ORDER_STATE_REQUEST_MODIFY: "pending",
  ORDER_STATE_REQUEST_CANCEL: "pending",
};

export const mapOrders = (orders: readonly ConnectorOrder[]): Order[] => orders.map(mapOrder);

export function mapOrder(order: ConnectorOrder): Order {
  const shape = ORDER_SHAPES[order.type ?? ""] ?? {
    type: "other" as OrderType,
    side: "buy" as Side,
  };
  const status = ORDER_STATUSES[order.state ?? ""] ?? "unknown";
  const quantity = magnitude(order.volumeInitial);
  const prices = priceLegs(order, shape.type);

  return {
    ...symbolRef(order.symbol),
    externalId: order.ticket,
    /**
     * Null, because MetaTrader has no per-order client identifier and the nearest thing is
     * not one.
     *
     * MetaApi served a `clientId` and this field carried it. The terminal's own candidate is
     * `ORDER_MAGIC`, the number an Expert Advisor stamps on the orders it places — and it
     * identifies the *EA*, not the order. Every order one strategy ever placed carries the
     * same magic, so putting it here would present a thousand orders as a thousand copies of
     * one client id, which is precisely the collision this column exists to rule out.
     * `magic` is on the row and stays in `raw`, where a strategy-attribution feature can
     * read it for what it is.
     */
    clientOrderId: null,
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
     * MetaTrader has no reduce-only flag and no post-only flag on an order. `ORDER_FILLING_BOC`
     * is the closest construct and it is a filling mode rather than a flag — see the note in
     * `timeInForce()`, where the ambiguity around its integer value is why nothing here reads
     * it. Null means "the provider does not expose the flag", which is exactly the case.
     */
    reduceOnly: null,
    postOnly: null,
    /**
     * Null, and not because it was hard. `positionSide` means a hedge-mode venue's long/short
     * bucket that an order acts on — Binance's dual-side mode. MetaTrader hedging is not that:
     * every position is its own ticket with its own id, and an order either opens a new ticket
     * or closes a named one. Deriving `long` from `side: "buy"` would assert a bucket that
     * does not exist.
     */
    positionSide: null,
    // Millisecond precision where the terminal offers it. `ORDER_TIME_SETUP_MSC` and
    // `ORDER_TIME_SETUP` are the same instant at two resolutions, and a basket of orders
    // placed by one EA tick shares the second but not the millisecond.
    placedAt: isoOr(order.timeSetupMsc ?? order.timeSetup, "1970-01-01T00:00:00.000Z"),
    updatedAt: isoOrNull(order.timeDoneMsc ?? order.timeDone),
    raw: order,
  };
}

/**
 * How much of the order filled.
 *
 * `ORDER_VOLUME_CURRENT` is what is *left*, not what filled, so this is a subtraction — and
 * reading it as the fill would invert the answer on every row. The result is clamped into
 * `[0, quantity]` because a remainder above the initial volume is arithmetically impossible
 * and has been observed from broker bridges on rejected orders, and a negative filled
 * quantity is a number no consumer is prepared for.
 *
 * When `volumeCurrent` is absent the state decides: a filled order filled completely, and
 * anything else filled nothing. That is a coarser answer than the subtraction and it is the
 * right one to fall back to, because the alternative — treating absent as zero remaining —
 * would report every cancelled pending order as fully filled.
 */
function filledQuantity(order: ConnectorOrder, quantity: number, status: OrderStatus): number {
  const remaining = num(order.volumeCurrent);
  if (remaining === null) return status === "filled" ? quantity : 0;
  return Math.min(Math.max(quantity - Math.abs(remaining), 0), quantity);
}

/**
 * `priceOpen` and `priceStoplimit` sorted into the three columns they belong in.
 *
 * A market order has no limit price by definition, so `price` is null and the executed level
 * goes to `averagePrice` — which is what `priceOpen` holds for a market order and the only
 * fill price the order object carries.
 *
 * A limit or stop order's `averagePrice` stays null even when the order has filled.
 * MetaTrader does not compute a VWAP on the order; the fills are the deals, and `priceOpen` on
 * a filled limit order is still the *requested* limit. Copying the request into `averagePrice`
 * would report a slipped fill as a perfect one.
 */
function priceLegs(
  order: ConnectorOrder,
  type: OrderType,
): { price: number | null; averagePrice: number | null; stopPrice: number | null } {
  const priceOpen = num(order.priceOpen);
  // `level()` in the guard already turned an unset `0.0` into null, which matters here: a
  // stop-limit leg of zero would otherwise be reported as a limit order at zero.
  const priceStoplimit = num(order.priceStoplimit);

  if (type === "market") return { price: null, averagePrice: priceOpen, stopPrice: null };
  if (type === "limit") return { price: priceOpen, averagePrice: null, stopPrice: null };
  if (type === "stop") return { price: null, averagePrice: null, stopPrice: priceOpen };
  if (type === "stopLimit") {
    // MT5's two legs: `priceOpen` triggers, `priceStoplimit` is the limit then placed.
    return { price: priceStoplimit, averagePrice: null, stopPrice: priceOpen };
  }
  // `other` — a close-by, or a type MetaQuotes has added since. Keep the number where it
  // cannot be misread as a limit the trader set.
  return { price: null, averagePrice: priceOpen, stopPrice: null };
}

/* ------------------------------------------------------------------ */
/* The two integer enums                                               */
/* ------------------------------------------------------------------ */

/**
 * `ENUM_ORDER_TYPE_TIME`, which has not been renumbered.
 *
 * Four values in the order MQL5 declares them, unchanged since MT5 shipped. Transcribed here
 * because the connector forwards the integer rather than a name.
 */
const TIME_GTC = 0;
const TIME_DAY = 1;
const TIME_SPECIFIED = 2;
const TIME_SPECIFIED_DAY = 3;

/**
 * `ENUM_ORDER_TYPE_FILLING`, which HAS been renumbered, which is the whole problem.
 *
 * FOK and IOC are 0 and 1 and nobody disputes it. The rest is contested, and the reason is a
 * change MetaQuotes made mid-life: the enum was originally `FOK, IOC, RETURN`, and
 * `ORDER_FILLING_BOC` (book-or-cancel) was added later. The MQL5 reference now lists them in
 * the order `FOK, IOC, BOC, RETURN`, which reads as BOC having been *inserted* at 2 and RETURN
 * having been displaced to 3 — but that ordering is documentation prose, not an ABI statement,
 * and the alternative reading is that BOC was appended at 3 and RETURN kept 2.
 *
 * ================= UNVERIFIED. DO NOT PROMOTE TO A FACT =================
 * Nobody on this project has read these integers out of a live terminal, and the two readings
 * disagree about exactly the value most brokers use by default. Under the first, `2` is a
 * post-only market order; under the second, `2` is an order whose remainder rests on the book
 * as a pending order — which is the opposite behaviour. So `2` maps to `"unknown"` below and
 * is deliberately not resolved either way. Guessing costs a wrong `timeInForce` on what may
 * be the single most common filling mode in the data, and `"unknown"` costs a column that says
 * so while `raw.typeFilling` keeps the integer for whoever settles it.
 *
 * WHAT WOULD SETTLE IT, AND IT IS NOT A LOOKUP: have the connector widen this field instead of
 * forwarding it. The `MetaTrader5` Python package exposes `ORDER_FILLING_FOK`,
 * `ORDER_FILLING_IOC`, `ORDER_FILLING_BOC` and `ORDER_FILLING_RETURN` as module constants
 * resolved by the terminal build that is actually running, so a table built from those
 * constants in `connector/fortaflow_connector/enums/orders.py` is correct on every build
 * without anyone having to know which numbering it uses. That is a dozen lines in the
 * connector and it retires this comment. Reading the numbers off one terminal and hard-coding
 * them here does not, because the next trader may be on a different build.
 * ========================================================================
 */
const FILLING_FOK = 0;
const FILLING_IOC = 1;
const FILLING_RETURN_OR_BOC = 2;
const FILLING_RETURN_IF_BOC_INSERTED = 3;

/**
 * Time in force, read off whichever of MetaTrader's two unrelated fields applies.
 *
 * MetaTrader splits what every exchange calls one concept across two: `typeFilling` governs
 * what happens to the unfilled remainder of a *market* order, and `typeTime` governs how long
 * a *pending* order rests. Reading one for the other is wrong in both directions — a market
 * order has no expiration and a pending order has no filling mode — so the order type decides
 * which is consulted.
 *
 * `ORDER_TIME_DAY` and `ORDER_TIME_SPECIFIED_DAY` both become `GTD`. FortaFlow's union has no
 * `DAY`, and a day order is a good-till-date order whose date is today, so the loss is the
 * date and not the semantics. `raw.typeTime` keeps the distinction.
 */
function timeInForce(order: ConnectorOrder, type: OrderType): TimeInForce {
  if (type === "market" || type === "other") {
    switch (order.typeFilling) {
      case FILLING_FOK:
        return "FOK";
      case FILLING_IOC:
        return "IOC";
      case FILLING_RETURN_IF_BOC_INSERTED:
        // Unambiguous: 3 exists only in the numbering where BOC took 2, so RETURN is 3. The
        // remainder stays as a pending order, which is good-till-cancelled.
        return "GTC";
      case FILLING_RETURN_OR_BOC:
        // RETURN under one numbering, BOC under the other, and the two mean opposite things.
        // See the block comment above; this is not an oversight.
        return "unknown";
      default:
        return "unknown";
    }
  }

  switch (order.typeTime) {
    case TIME_GTC:
      return "GTC";
    case TIME_DAY:
    case TIME_SPECIFIED:
    case TIME_SPECIFIED_DAY:
      return "GTD";
    default:
      return "unknown";
  }
}

/**
 * Whether an order is still working, for the caller that has to split one collection of
 * orders into open ones and finished ones.
 *
 * Exported because the connector concatenates `orders_get()` and `history_orders_get()` into a
 * single `orders` array before it pushes, so by the time the rows reach `provider_orders` the
 * distinction has been flattened. The adapter has to recover it to answer `fetchOpenOrders`
 * separately from `fetchOrders`, and the three MT states that mean "working" are named here
 * once so both callers agree.
 */
export const isWorkingState = (state: string | null | undefined): boolean =>
  state === "ORDER_STATE_PLACED" ||
  state === "ORDER_STATE_STARTED" ||
  state === "ORDER_STATE_PARTIAL";

/** The side an MT order type acts on, for callers that need it without the full map. */
export const sideOf = (type: string | null | undefined): Side =>
  ORDER_SHAPES[type ?? ""]?.side ?? "buy";
