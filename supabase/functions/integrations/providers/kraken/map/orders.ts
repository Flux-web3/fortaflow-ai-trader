/**
 * Kraken `OpenOrders` / `ClosedOrders` → `Order`.
 *
 * ONE SHAPE, TWO ENDPOINTS, ONE EXTRA FIELD. `OpenOrders` returns `{ open: { txid: … } }`
 * and `ClosedOrders` returns `{ closed: { txid: … } }`, and the entries are the same
 * object with `closetm` and `reason` added on the closed side. So one mapper serves both
 * and the caller says which container it read.
 *
 * THE ORDER'S OWN FIELDS ARE SPLIT ACROSS TWO LEVELS, which is the thing that catches
 * people out. `vol`, `vol_exec`, `cost`, `fee`, `price`, `status` and the timestamps are
 * top-level; the *intent* — pair, side, order type, requested limit price — lives under
 * `descr`. And `price` at the top level is not the limit price: the schema calls it
 * "Average price (quote currency)", i.e. the achieved price. The requested limit price is
 * `descr.price`, and the stop trigger is `descr.price2` on the two-price types. Reading
 * top-level `price` as the limit price makes every unfilled order look filled at zero.
 *
 * `descr.price` AND `descr.price2` ARE POSITIONAL, not named by role. Kraken's order-type
 * enum is `market`, `limit`, `iceberg`, `stop-loss`, `take-profit`, `stop-loss-limit`,
 * `take-profit-limit`, `trailing-stop`, `trailing-stop-limit`, `settle-position`. On the
 * single-price stop and take-profit types `descr.price` is the *trigger*; on the `-limit`
 * variants `descr.price` is the trigger and `descr.price2` is the limit. `priceFieldsFor`
 * below encodes that per type rather than guessing, because filing a stop trigger as a
 * limit price puts an order in the book at a price the trader never asked for.
 *
 * STATUS DOES NOT DISTINGUISH A PARTIAL FILL. Kraken's five values are `pending`, `open`,
 * `closed`, `canceled`, `expired` — there is no `partiallyFilled`. The domain type has
 * one, and it is derivable: an order that is still `open` with `vol_exec > 0` is
 * partially filled, and a `canceled` order with `vol_exec > 0` was partially filled
 * before it was cancelled. The first is reported as `partiallyFilled`; the second stays
 * `cancelled`, because that is its terminal state and the filled quantity carries the
 * rest of the story.
 */

import type { Order, OrderStatus, OrderType, Side, TimeInForce } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import { flags, isoFromSeconds, numOr0, str } from "../scalars.ts";
import type { KrakenSymbolTable } from "../symbols.ts";

/** `descr` — what was asked for. `price`/`price2` are positional; see `absolutePrice`. */
export interface KrakenOrderDescr {
  pair?: string;
  type?: string;
  ordertype?: string;
  price?: string;
  price2?: string;
  leverage?: string;
  /** Kraken's own human rendering, e.g. "buy 1.25 XBTUSD @ limit 37500". */
  order?: string;
  /** The conditional close attached to the order, as text. */
  close?: string;
  [key: string]: unknown;
}

/** An `OpenOrders` or `ClosedOrders` entry. `closetm`/`reason` are closed-side only. */
export interface KrakenOrder {
  refid?: string | null;
  userref?: number | null;
  cl_ord_id?: string;
  status?: string;
  opentm?: number;
  starttm?: number;
  expiretm?: number;
  closetm?: number;
  reason?: string | null;
  descr?: KrakenOrderDescr;
  vol?: string;
  vol_exec?: string;
  cost?: string;
  fee?: string;
  /** Average fill price, and `"0.00000"` — not null — on an untouched order. */
  price?: string;
  stopprice?: string;
  limitprice?: string;
  trigger?: string;
  misc?: string;
  oflags?: string;
  trades?: string[];
  margin?: boolean;
  time_in_force?: string;
  [key: string]: unknown;
}

/**
 * Kraken's order-type enum → `OrderType`, with `iceberg` as the one that needs saying.
 *
 * An iceberg is a limit order that only shows part of its size, so it maps to `limit`
 * rather than to `other`: the price means what a limit price means, and a trader
 * reconciling fills against limits should see it there. The hidden size lives in `raw`.
 * `settle-position` is a margin settlement instruction with no price of its own, so it
 * gets `other` — the honest answer, since the domain has no member for it.
 *
 * Anything not in this map becomes `other`, per the domain type's own instruction that
 * every order type "ends in `other` rather than in a guess".
 */
const ORDER_TYPES: Readonly<Record<string, OrderType>> = {
  "market": "market",
  "limit": "limit",
  "iceberg": "limit",
  "stop-loss": "stop",
  "take-profit": "takeProfit",
  "stop-loss-limit": "stopLimit",
  "take-profit-limit": "takeProfitLimit",
  "trailing-stop": "trailingStop",
  "trailing-stop-limit": "trailingStop",
  "settle-position": "other",
};

/**
 * A Kraken price string as an absolute price, or `null` when it is a *relative* one.
 *
 * This is the trap in this file. Kraken accepts, and echoes back, relative prices on
 * every conditional order type: `+50` is 50 above the last price, `-50` below, `#5`
 * either way from the closest side, a trailing `%` makes any of those a percentage, and
 * a trailing stop's offset is relative by definition. `Number("+50")` is `50`, so a naive
 * parse turns "trail fifty dollars behind the market" into "stop at fifty dollars" — a
 * plausible-looking figure, wrong by orders of magnitude, in a column a trader reads as
 * an absolute price.
 *
 * So a value is accepted only when it parses as a plain positive decimal. A relative one
 * returns null, and the string itself survives in `raw.descr`, where it is still exactly
 * what Kraken said. `toOrder` then falls back to the top-level `stopprice`/`limitprice`,
 * which Kraken populates with the resolved absolute figure once it has one.
 */
export function absolutePrice(value: unknown): number | null {
  if (typeof value !== "string" || value === "") return null;
  if (!/^\d+(\.\d+)?$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Which of `descr.price` / `descr.price2` is the trigger and which is the limit. */
export interface KrakenOrderPrices {
  price: number | null;
  stopPrice: number | null;
}

const TRIGGERED = new Set([
  "stop-loss",
  "take-profit",
  "stop-loss-limit",
  "take-profit-limit",
  "trailing-stop",
  "trailing-stop-limit",
]);

const TWO_PRICE = new Set(["stop-loss-limit", "take-profit-limit", "trailing-stop-limit"]);

/**
 * Resolve the pair of prices for one order, per its type.
 *
 * On a plain `limit` or `iceberg`, `descr.price` *is* the limit price and there is no
 * trigger. On the single-price conditionals it is the trigger and there is no limit — the
 * order becomes a market order when it fires. On the `-limit` conditionals `descr.price`
 * is the trigger and `descr.price2` is the limit the resulting order is placed at. A
 * `market` order has neither; Kraken still sends `descr.price: "0"` for one, which is why
 * it is excluded explicitly rather than left to `absolutePrice` to reject.
 *
 * The `?? resolved*` fallbacks read the top-level `stopprice` and `limitprice`, which is
 * where Kraken puts the *absolute* figures once a relative offset has been resolved
 * against the market — so a trailing stop, whose `descr.price` is always relative, still
 * reports a real trigger price. Where nothing absolute exists yet, null is returned and
 * the offset stays legible in `raw`.
 */
export function orderPrices(order: KrakenOrder): KrakenOrderPrices {
  const descr = order.descr ?? {};
  const kind = str(descr.ordertype) ?? "";
  const first = absolutePrice(descr.price);
  const second = absolutePrice(descr.price2);
  const resolvedStop = absolutePrice(order.stopprice);
  const resolvedLimit = absolutePrice(order.limitprice);
  if (kind === "market") return { price: null, stopPrice: null };
  if (!TRIGGERED.has(kind)) return { price: first, stopPrice: null };
  if (TWO_PRICE.has(kind)) {
    return { price: second ?? resolvedLimit, stopPrice: first ?? resolvedStop };
  }
  return { price: null, stopPrice: first ?? resolvedStop };
}

/**
 * Kraken's five statuses → `OrderStatus`, with the partial fill derived.
 *
 * `closed` maps straight to `filled` and that is not an inference from the quantities:
 * Kraken uses `closed` for an order that executed in full, and an order that filled
 * partly and then stopped — an IOC remainder killed, a GTD order that ran out — is
 * reported as `canceled` or `expired` instead, keeping its terminal reason. So
 * `partiallyFilled` is only ever derived on the `open` side, where the order is still
 * live and the executed volume is the only thing distinguishing the two.
 *
 * A cancelled order that had filled partly stays `cancelled` rather than becoming
 * `partiallyFilled`: cancelled is what happened to it, and `filledQuantity` already
 * carries how much it managed first. Overwriting the terminal state with the fill state
 * would make it indistinguishable from a resting order in any "what is still working"
 * query.
 *
 * `rejected` is unreachable from here by design. Kraken rejects at placement time, in the
 * error array of the `AddOrder` response — an endpoint this adapter does not implement —
 * so a rejected order never appears in `OpenOrders` or `ClosedOrders` at all.
 */
export function orderStatus(order: KrakenOrder): OrderStatus {
  switch (order.status) {
    case "pending":
      return "pending";
    case "open":
      return numOr0(order.vol_exec) > 0 ? "partiallyFilled" : "open";
    case "closed":
      return "filled";
    case "canceled":
      return "cancelled";
    case "expired":
      return "expired";
    default:
      return "unknown";
  }
}

/**
 * `time_in_force` → `TimeInForce`. Kraken's enum is three values, not the usual four.
 *
 * There is no fill-or-kill on Kraken Spot, so `FOK` is deliberately absent from this map
 * rather than listed for symmetry. An absent field becomes `unknown` and not `GTC`: GTC
 * is Kraken's *default*, and recording a default as though the provider had stated it
 * makes an unset field indistinguishable from a deliberate one. `GTX` is unused here too
 * — post-only is a flag on Kraken, so it is reported through `postOnly` where it belongs.
 */
const TIME_IN_FORCE: Readonly<Record<string, TimeInForce>> = {
  GTC: "GTC",
  IOC: "IOC",
  GTD: "GTD",
};

const timeInForceOf = (value: unknown): TimeInForce =>
  TIME_IN_FORCE[str(value)?.toUpperCase() ?? ""] ?? "unknown";

/** `descr.type` → `Side`, or a refusal. Same reasoning as the fill mapper's. */
function sideOf(value: unknown, id: string): Side {
  if (value === "buy") return "buy";
  if (value === "sell") return "sell";
  throw dataIntegrityError(
    `Kraken order ${id} has descr.type "${String(value)}", which is neither buy nor sell, ` +
      `so it was not saved rather than being saved on a guessed side.`,
    { providerId: "kraken", capability: "orders" },
  );
}

/**
 * `post` in `oflags` → `postOnly`, and a missing `oflags` → null rather than false.
 *
 * Kraken sends `oflags` on every order, as `""` when none are set, so the common answer
 * is a real `false`. Null is reserved for the case where the field is not there at all,
 * which is what the domain type asks for: "null where the provider does not expose the
 * flag rather than false". The other flags — `fcib`/`fciq` for fee currency, `nompp`,
 * `viqc` — have no home on `Order` and stay in `raw`.
 */
const postOnlyOf = (order: KrakenOrder): boolean | null =>
  typeof order.oflags === "string" ? flags(order.oflags).has("post") : null;

/**
 * One order → one `Order`.
 *
 * `txid` is the map key, as with fills: the entry does not contain its own id, and the
 * key is what `CONFLICT_KEYS.orders` makes the upsert idempotent on. `userref` is *not*
 * used as `clientOrderId` even though it is client-supplied — it is a group tag and
 * several orders can share one value, so filing it as an order id would claim a
 * uniqueness it does not have. It stays in `raw` beside `cl_ord_id`, which is Kraken's
 * actual client order id and is used when present.
 *
 * `averagePrice` goes through `absolutePrice`, which rejects zero, because Kraken writes
 * `price: "0.00000"` on an order that has not traded rather than omitting the field. A
 * literal read would record every resting limit order as having averaged zero.
 *
 * `reduceOnly` is null throughout. Kraken Spot and margin have no reduce-only flag; the
 * nearest thing is the `settle-position` order type, which is a different instruction
 * (settle everything) rather than a modifier on this one. Null says "not exposed", which
 * is true; `false` would say "exposed, and not set", which is not.
 */
export function toOrder(txid: string, order: KrakenOrder, symbols: KrakenSymbolTable): Order {
  const descr = order.descr ?? {};
  const pair = str(descr.pair) ?? "";
  const parts = symbols.parse(pair);
  const placedAt = isoFromSeconds(order.opentm);
  if (placedAt === null) {
    throw dataIntegrityError(
      `Kraken order ${txid} has no usable opentm (${String(order.opentm)}), so it was not ` +
        `saved rather than being dated to the epoch.`,
      { providerId: "kraken", capability: "orders" },
    );
  }
  const prices = orderPrices(order);
  const filled = numOr0(order.vol_exec);
  return {
    providerSymbol: pair,
    symbol: parts.normalised,
    instrumentKind: parts.kind,
    externalId: txid,
    clientOrderId: str(order.cl_ord_id),
    side: sideOf(descr.type, txid),
    type: ORDER_TYPES[str(descr.ordertype) ?? ""] ?? "other",
    status: orderStatus(order),
    quantity: numOr0(order.vol),
    filledQuantity: filled,
    price: prices.price,
    averagePrice: filled > 0 ? absolutePrice(order.price) : null,
    stopPrice: prices.stopPrice,
    timeInForce: timeInForceOf(order.time_in_force),
    reduceOnly: null,
    postOnly: postOnlyOf(order),
    positionSide: null,
    placedAt,
    updatedAt: isoFromSeconds(order.closetm),
    raw: { txid, ...order },
  };
}

/**
 * The `open` or `closed` map → `Order[]`, oldest first.
 *
 * Sorted on `placedAt` ascending for the same cursor reason as fills, with one caveat
 * worth stating: `ClosedOrders` is filtered by *close* time by default, so the page the
 * engine reads is a close-time window even though this sort is on open time. The engine's
 * cursor for closed orders therefore has to advance on `closetm`, which is why
 * `adapter.ts` computes its high-water mark from the response rather than from this array
 * — the two orderings genuinely differ for a long-lived order.
 *
 * A row that fails to map — no side, no open time — throws rather than being skipped, so
 * a schema change surfaces as a failed sync with a named order id instead of a history
 * that is quietly short by one.
 */
export function toOrders(
  orders: Record<string, KrakenOrder>,
  symbols: KrakenSymbolTable,
): Order[] {
  return Object.entries(orders)
    .filter(([, order]) => order && typeof order === "object")
    .map(([txid, order]) => toOrder(txid, order, symbols))
    .sort((left, right) => left.placedAt.localeCompare(right.placedAt));
}

/** Kraken's `misc` flags on an order: `stopped`, `touched`, `liquidated`, `partial`. */
export const orderFlags = (order: KrakenOrder): Set<string> => flags(order.misc);
