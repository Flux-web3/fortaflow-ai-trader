/**
 * Positions — the concept MT4 does not have.
 *
 * On MT5 a position is a first-class object with its own ticket, its own open time and
 * its own realised-so-far figure, and `GET .../positions` returns exactly that.
 *
 * MT4 has no such object. In MT4 an open market order *is* the position: one ticket
 * identifies both, there is no separate position id, and closing it closes the order.
 * MetaApi presents "the same identical API for both platforms", which means it answers
 * the positions endpoint for an MT4 account too — but its documentation does not state
 * how, and it does not promise the field-by-field equivalence its uniform schema
 * implies. So this module does two things: it maps a position payload the same way on
 * both platforms, and it exposes `positionsFromOpenOrders()` for the MT4 account whose
 * positions collection comes back empty while open market orders plainly exist. Which
 * of the two is used is a decision for the adapter with a live response in front of it,
 * not an assumption baked into the mapper.
 *
 * WHY THREE PROFIT FIELDS ARE NOT TWO
 * MetaApi documents `profit` as unrealised on the still-open part *excluding* swap and
 * commission, plus realised on the already-closed part *including* swap and commission.
 * So on a partially closed position `profit !== unrealizedProfit + realizedProfit`, and
 * `unrealisedPnl + realisedPnl` on the mapped row will not add up to `raw.profit`.
 * That gap is MetaApi's arithmetic and it is preserved rather than reconciled: the
 * number in the trader's terminal "Profit" column is `profit`, and it is in `raw`.
 */

import type { MarginMode, Position, PositionSide } from "../../../core/types.ts";
import type {
  MetaApiMarginMode,
  MetaApiOrder,
  MetaApiPosition,
  MetaApiSymbolSpecification,
  MetaTraderPlatform,
} from "../payloads.ts";
import { isoOr, isoOrNull, magnitude, num } from "../scalars.ts";
import { symbolRef } from "../symbols.ts";
import { isWorkingState } from "./orders.ts";

export interface PositionMapContext {
  /**
   * Passed in because the position payload is the one MetaApi object with no
   * `platform` field. Deals, orders and account information all carry it; positions do
   * not, so a mapper that tried to branch by reading the row could not.
   */
  platform: MetaTraderPlatform;
  /** From `account-information`. Absent means unreported, not netting. */
  marginMode?: MetaApiMarginMode;
  specs?: Map<string, MetaApiSymbolSpecification>;
}

export const mapPositions = (
  positions: readonly MetaApiPosition[],
  context: PositionMapContext,
): Position[] => positions.map((position) => mapPosition(position, context));

export function mapPosition(position: MetaApiPosition, context: PositionMapContext): Position {
  return {
    ...symbolRef(position.symbol ?? "", context.specs),
    externalId: position.id,
    side: position.type === "POSITION_TYPE_SELL" ? "short" : "long",
    quantity: magnitude(position.volume),
    entryPrice: num(position.openPrice),
    markPrice: num(position.currentPrice),
    /**
     * Null on every MetaTrader account, and not for want of looking. MT has no
     * per-position liquidation price: margin is pooled and the broker closes positions
     * out when account-level `marginLevel` falls through the stop-out threshold, so the
     * level at which any one position dies depends on every other position. A number
     * here would be a fabrication a trader might size a position against.
     */
    liquidationPrice: null,
    /**
     * The explicit field, not `profit`. `unrealizedProfit` is the floating result on
     * the open part and excludes swap and commission, which is what every other
     * provider in this codebase reports under this name.
     */
    unrealisedPnl: num(position.unrealizedProfit),
    /** MetaTrader genuinely tracks realised-per-position, which most venues do not. */
    realisedPnl: num(position.realizedProfit),
    /**
     * Null: leverage is an account property in MetaTrader, on `account-information`,
     * and is the same for every position. Copying it onto each row would imply a
     * per-position setting the trader could change.
     */
    leverage: null,
    marginMode: marginModeOf(context.marginMode),
    /**
     * Null: the position payload carries no margin figure. `account-information.margin`
     * is the total committed across all positions and dividing it by position count
     * would be arithmetic, not data.
     */
    margin: null,
    openedAt: isoOrNull(position.time),
    updatedAt: isoOrNull(position.updateTime),
    raw: position,
  };
}

/**
 * MetaTrader's margin modes against FortaFlow's.
 *
 * All three MT modes are cross margin in FortaFlow's vocabulary: margin is charged
 * against account equity and shared by every open position, which is what `"cross"`
 * means. MetaTrader has no isolated-margin concept at all, so `"isolated"` is
 * unreachable here and `"unknown"` is reserved for the case where nobody read
 * `account-information` — not for a mode we failed to recognise.
 *
 * What the three MT modes actually distinguish is whether two opposing positions on
 * one symbol can coexist (`RETAIL_HEDGING`) or net off (`RETAIL_NETTING`). That is a
 * different axis from cross-versus-isolated and it is preserved in `raw` on the
 * account snapshot, because it changes how a history should be read: on a netting
 * account a second buy adds to one position, on a hedging account it opens a second.
 */
function marginModeOf(mode: MetaApiMarginMode | undefined): MarginMode {
  if (!mode) return "unknown";
  return "cross";
}

/* ------------------------------------------------------------------ */
/* The MT4 fallback                                                    */
/* ------------------------------------------------------------------ */

/**
 * Positions synthesised from MT4's open market orders.
 *
 * This exists because of the single structural difference between the platforms: MT4
 * does not have positions, it has orders that are open. If MetaApi's MT4 bridge returns
 * an empty positions collection for an account that plainly has open trades — and its
 * documentation makes no promise either way — then the open market orders from
 * `GET .../orders` are the positions, and reporting "no open exposure" to a trader who
 * has three lots of gold on is the worst failure this adapter could have.
 *
 * WHAT IS LOST, AND WHY IT IS STILL WORTH HAVING
 * An order payload has no profit fields at all. So `unrealisedPnl`, `realisedPnl` and
 * every derived figure are null on a synthesised row, and `markPrice` is present only
 * because working orders carry `currentPrice`. The row says truthfully: this much of
 * this symbol is open, this direction, from this price, at this time. That is the part
 * a trader cannot get anywhere else; the floating P&L they can read off their terminal.
 *
 * Nulls rather than zeros is the load-bearing choice. A synthesised position reporting
 * `unrealisedPnl: 0` would sum into an account-level floating P&L of zero and tell the
 * trader they were flat on the day. Null propagates as "not known", which is true.
 *
 * Only market orders are converted. A resting `BUY_LIMIT` is not a position and never
 * was, and including pending orders here would double-count the moment one filled.
 */
export function positionsFromOpenOrders(
  orders: readonly MetaApiOrder[],
  context: PositionMapContext,
): Position[] {
  const positions: Position[] = [];

  for (const order of orders) {
    const side = openMarketSide(order);
    if (!side) continue;

    positions.push({
      ...symbolRef(order.symbol ?? "", context.specs),
      // In MT4 the ticket is both the order id and the position id, so `positionId`
      // when MetaApi populates it and the order's own id when it does not. Getting this
      // stable matters more than which of the two it is: it is half the key the
      // position row is upserted on, and a key that changes between syncs makes one
      // position look like two.
      externalId: order.positionId ?? order.id,
      side,
      quantity: magnitude(order.volume),
      entryPrice: num(order.openPrice),
      markPrice: num(order.currentPrice),
      liquidationPrice: null,
      unrealisedPnl: null,
      realisedPnl: null,
      leverage: null,
      marginMode: marginModeOf(context.marginMode),
      margin: null,
      openedAt: isoOrNull(order.time),
      updatedAt: isoOrNull(order.doneTime),
      raw: order,
    });
  }

  return positions;
}

/**
 * The side of an order that is an open position, or null if it is not one.
 *
 * Two conditions, both required: the type is a market buy or sell (a pending order is
 * not exposure), and the state is one that means still working. An MT4 order that has
 * been closed appears in history with `ORDER_STATE_FILLED` and must not become an open
 * position, which is why `isWorkingState` is consulted rather than the type alone.
 */
function openMarketSide(order: MetaApiOrder): PositionSide | null {
  if (!isWorkingState(order.state)) return null;
  if (order.type === "ORDER_TYPE_BUY") return "long";
  if (order.type === "ORDER_TYPE_SELL") return "short";
  return null;
}

/**
 * Whether the MT4 fallback should be used at all.
 *
 * Named and exported so the decision is one testable predicate rather than a condition
 * repeated at each call site. It is deliberately conservative: MT5 never falls back,
 * and MT4 falls back only when the positions collection is genuinely empty. An account
 * that is flat produces an empty result either way, so the cost of being wrong here is
 * one wasted read of a response already in hand.
 */
export const shouldSynthesisePositions = (
  platform: MetaTraderPlatform,
  positions: readonly MetaApiPosition[],
): boolean => platform === "mt4" && positions.length === 0;
