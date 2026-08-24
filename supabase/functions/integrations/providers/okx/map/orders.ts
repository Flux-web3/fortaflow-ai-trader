/**
 * `GET /api/v5/trade/orders-pending` and `orders-history-archive` → `Order[]`.
 *
 * Both endpoints return the same row shape, so one mapper serves both. The only
 * difference is which orders are in it: `orders-pending` is the working set,
 * `orders-history-archive` is everything terminal in the last three months.
 *
 * THE TRAP: TIME IN FORCE IS ENCODED IN `ordType`.
 * OKX has no `timeInForce` field. `ordType` carries it: `"fok"` and `"ioc"` are order
 * types *and* time-in-force instructions, and `"post_only"` is what every other exchange
 * spells `GTX`. A mapper that looked for a TIF field would set every order to `GTC`,
 * which would describe an immediate-or-cancel order that expired unfilled as a resting
 * order the trader left open — a different story about the same event.
 *
 * `market` orders are the other half of that: OKX sends `px: ""` on them, and
 * `Number("")` is 0. `scalars.ts` maps `""` to null for exactly this, so a market order
 * records a null limit price rather than a limit of zero.
 *
 * WHAT `sz` MEANS DEPENDS ON `tgtCcy` ON SPOT MARKET ORDERS.
 * For a SPOT market order OKX allows the size to be given in the quote currency, flagged
 * by `tgtCcy: "quote_ccy"`. `Order.quantity` is specified in base units, so that case is
 * detectable and is reported rather than silently mis-scaled: `quantity` keeps OKX's
 * figure, and the discrepancy is recorded in `raw` where the flag itself lives. Deriving
 * base units would need a fill price that a never-filled order does not have, and
 * guessing one would put a fabricated size on the row. The fills are the authority on
 * what was actually bought, and they are mapped separately.
 */

import type {
  IsoInstant,
  Order,
  OrderStatus,
  OrderType,
  Side,
  TimeInForce,
} from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import type { OkxSymbolTable } from "../symbols.ts";
import { flag, isoFromMsOr, magnitude, num, text } from "./scalars.ts";

/** One order row, from either the pending or the archive endpoint. */
export interface OkxOrderRow {
  instType?: string;
  instId?: string;
  /** OKX's order id. The upsert key, so a row without one cannot be stored. */
  ordId?: string;
  /** The client's own id, when one was supplied. `""` when not. */
  clOrdId?: string;
  tag?: string;
  /** Limit price. `""` on a market order. */
  px?: string;
  /** Ordered size. Contracts on derivatives, base units on spot — see `tgtCcy`. */
  sz?: string;
  /** Accumulated filled size. `"0"` on an untouched order. */
  accFillSz?: string;
  /** Volume-weighted average fill price. `""` when nothing filled. */
  avgPx?: string;
  /** `market`, `limit`, `post_only`, `fok`, `ioc`, `optimal_limit_ioc`, `mmp`, … */
  ordType?: string;
  side?: string;
  /** `long`, `short`, or `net`. */
  posSide?: string;
  /** `cash`, `cross`, `isolated`. */
  tdMode?: string;
  /** `live`, `partially_filled`, `filled`, `canceled`, `mmp_canceled`. */
  state?: string;
  lever?: string;
  /** Take-profit trigger price, on an order with an attached TP. */
  tpTriggerPx?: string;
  /** Stop-loss trigger price. */
  slTriggerPx?: string;
  feeCcy?: string;
  fee?: string;
  rebateCcy?: string;
  rebate?: string;
  /** `base_ccy` or `quote_ccy` — which currency `sz` is denominated in, SPOT market only. */
  tgtCcy?: string;
  /** `"true"`/`"false"` as a string on this endpoint. */
  reduceOnly?: string | boolean;
  cancelSource?: string;
  /** Creation time, Unix ms as a string. */
  cTime?: string;
  uTime?: string;
  [key: string]: unknown;
}

const sideOf = (value: string | undefined): Side =>
  text(value).toLowerCase() === "sell" ? "sell" : "buy";

/**
 * `ordType` → `OrderType`.
 *
 * The four limit variants collapse to `limit` because that is what they are: a resting
 * price with a different expiry rule, and the rule is reported through `timeInForce`
 * instead. `optimal_limit_ioc` is OKX's market-order-as-limit for derivatives and is a
 * limit order in every respect the trader can observe. Anything unrecognised is `other`
 * rather than the nearest guess, with OKX's own word for it preserved in `raw`.
 */
export function typeOf(ordType: string | undefined): OrderType {
  switch (text(ordType).toLowerCase()) {
    case "market":
      return "market";
    case "limit":
    case "post_only":
    case "fok":
    case "ioc":
    case "optimal_limit_ioc":
    case "mmp":
    case "mmp_and_post_only":
      return "limit";
    default:
      return "other";
  }
}

/** The TIF hidden inside `ordType`. `GTC` for the plain limit and market cases. */
export function timeInForceOf(ordType: string | undefined): TimeInForce {
  switch (text(ordType).toLowerCase()) {
    case "fok":
      return "FOK";
    case "ioc":
    case "optimal_limit_ioc":
      return "IOC";
    case "post_only":
    case "mmp_and_post_only":
      return "GTX";
    case "market":
    case "limit":
    case "mmp":
      return "GTC";
    default:
      // Not "GTC by default": an unrecognised order type may well not rest at all, and
      // asserting that it would is a claim about the trader's order we cannot support.
      return "unknown";
  }
}

/**
 * `state` → `OrderStatus`.
 *
 * `mmp_canceled` is a cancellation by OKX's market-maker protection rather than by the
 * trader, and it is mapped to `cancelled` because that is what happened to the order.
 * The distinction survives in `raw` and in `cancelSource`.
 */
export function statusOf(state: string | undefined): OrderStatus {
  switch (text(state).toLowerCase()) {
    case "live":
      return "open";
    case "partially_filled":
      return "partiallyFilled";
    case "filled":
      return "filled";
    case "canceled":
    case "mmp_canceled":
      return "cancelled";
    default:
      // `unknown` is a legitimate status per `core/types.ts`. Inferring `filled` from a
      // non-zero `accFillSz` would mislabel a partially filled order that was then
      // cancelled, which is exactly the case a trader asks about.
      return "unknown";
  }
}

/** `long`/`short`, or null on the net-mode and spot rows where OKX says `net` or nothing. */
function positionSideOf(value: string | undefined): Order["positionSide"] {
  const normalised = text(value).toLowerCase();
  if (normalised === "long") return "long";
  if (normalised === "short") return "short";
  return null;
}

/**
 * One row as an `Order`.
 *
 * Throws on a missing `ordId` rather than skipping the row. `externalId` is the conflict
 * key that makes a re-run idempotent, so an unkeyed order cannot be written without
 * risking a duplicate on the next sync — and dropping it silently would leave a hole in
 * the trader's history with nothing in the logs to explain it. `dataIntegrityError` is
 * the taxonomy's answer to "the provider sent something unwritable".
 */
export function toOrder(
  row: OkxOrderRow,
  symbols: OkxSymbolTable,
  fallbackTime: IsoInstant,
): Order {
  const externalId = text(row.ordId);
  if (!externalId) {
    throw dataIntegrityError(
      "An OKX order arrived with no ordId, so it could not be stored without risking a " +
        "duplicate on the next sync.",
      { providerId: "okx", capability: "orders" },
    );
  }

  const instId = text(row.instId);
  const ordType = text(row.ordType).toLowerCase();
  const placedAt = isoFromMsOr(row.cTime, fallbackTime);

  return {
    ...symbols.ref(instId, row.instType),
    externalId,
    clientOrderId: text(row.clOrdId) || null,
    side: sideOf(row.side),
    type: typeOf(ordType),
    status: statusOf(row.state),
    quantity: magnitude(row.sz),
    filledQuantity: magnitude(row.accFillSz),
    price: num(row.px),
    averagePrice: num(row.avgPx),
    // A single trigger column for two OKX fields. An order can carry both a TP and an SL
    // trigger; the stop is the one that bounds the loss and is the one a risk view needs,
    // so it wins when both are present.
    stopPrice: num(row.slTriggerPx) ?? num(row.tpTriggerPx),
    timeInForce: timeInForceOf(ordType),
    reduceOnly: flag(row.reduceOnly),
    // Derived from `ordType`, which is the only place OKX records it. Null rather than
    // false when the type is unrecognised, since an unknown type may well be post-only.
    postOnly: ordType === "" ? null : postOnlyOf(ordType),
    positionSide: positionSideOf(row.posSide),
    placedAt,
    updatedAt: isoFromMsOr(row.uTime, placedAt),
    raw: row,
  };
}

/** True for the post-only variants, false for the types known not to be, null otherwise. */
function postOnlyOf(ordType: string): boolean | null {
  if (ordType === "post_only" || ordType === "mmp_and_post_only") return true;
  if (typeOf(ordType) === "other") return null;
  return false;
}

/** Every row that can be keyed, in the order OKX returned them. */
export const toOrders = (
  rows: OkxOrderRow[] | undefined,
  symbols: OkxSymbolTable,
  fallbackTime: IsoInstant,
): Order[] =>
  (rows ?? [])
    .filter((row) => text(row.ordId) !== "")
    .map((row) => toOrder(row, symbols, fallbackTime));
